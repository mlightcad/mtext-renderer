# Sliced Mesh Fonts

Technical design for loading large TrueType / WOFF mesh faces as a **metrics
manifest + on-demand glyph slices**, instead of downloading and parsing the
whole font program on every open.

| Package | Role |
|---------|------|
| `@mlightcad/mtext-renderer` | Runtime load, layout, slice fetch, IndexedDB cache |
| `mlightcad/cad-data` (`tools/build_font_slices.py`) | Offline slicer that builds the catalog assets |

This doc is the counterpart to [text-render-performance.md](./text-render-performance.md):
that guide covers open-path glue and mesh instancing; this one covers **how large
CJK faces arrive** without blocking the first paint on megabytes of unused glyphs.

---

## 1. Problem

Large CJK mesh faces (SimSun, FangSong, …) are typically **3–9 MB** on the wire.
A drawing often needs only a few hundred distinct characters, but the legacy path
still:

1. Downloads the entire `.woff` / `.ttf`
2. Parses it with `opentype.js` (seconds on large faces)
3. Keeps the whole program resident even when most code points are never drawn

On a CJK drawing (城央尚品, **182** distinct glyphs) the measured cost of that
path was roughly:

| Metric | Whole-program path | Sliced path (fetched slices only) |
|--------|--------------------|-----------------------------------|
| Mesh font bytes | ~10.3 MB | ~1.4 MB |
| `opentype.js` parse | ~3.8 s | ~0.13 s |

Open time was dominated by font I/O and parse, not by triangulating the glyphs
that the drawing actually uses.

---

## 2. Goals

| Goal | Approach |
|------|----------|
| Layout without waiting on outlines | Ship every advance / bound the layout needs in a small binary manifest |
| Pay only for used glyphs | Split the face into gzipped Unicode slices; fetch and parse on demand |
| Survive warm reloads | Cache the manifest and each slice separately in IndexedDB |
| Stay compatible | Faces without a sliced catalog entry keep the whole-program path; `enableSlicedFonts` turns the feature off |
| First paint with real outlines when asked | `awaitFontsBeforeDraw` also awaits the slices (and, when needed, the default/symbol preset) that this text will use |

Non-goals:

- Replacing SHX / bigfont loading
- Changing AutoCAD layout rules (sliced and whole-program metrics must match)
- Shipping the slicer inside this repo (assets live in `cad-data`)

---

## 3. High-level design

```
fonts.json entry
  ├─ file / url          → legacy whole program (fallback)
  └─ sliced { version, id, manifest, slices, count }
        │
        ├─ manifest.bin.gz   → metrics only (MLFM v1)
        └─ s{nn}.ttf.gz      → outline subsets, fetched by index
```

**Invariant:** layout never depends on a slice. Advances, glyph `xMin`/`xMax`,
and family metrics come from the manifest. Outlines fill in later; until then
the character still advances correctly (placeholder / empty shell geometry).

```
asyncDraw
  ├─ await content/style faces (and maybe fallback preset)
  ├─ requestGlyphs(expanded text)   ← kick / await missing slices
  └─ syncDraw
        └─ getCharShape → layout from manifest
              └─ toGeometry → real outline if slice resident, else empty shell
```

When a late slice arrives after text was already drawn, the face marks
`drawnWhilePending` and the manager coalesces a `fontLoaded` dispatch so hosts
that redraw on that event rebuild the entities.

---

## 4. Catalog contract (`fonts.json`)

`DefaultFontLoader` resolves relative slice paths against the fonts base URL via
`resolveSlicedFontUrls`.

```json
{
  "file": "simsun.woff",
  "name": ["simsun", "宋体"],
  "type": "mesh",
  "sliced": {
    "version": 1,
    "id": "2026-12-01",
    "manifest": "simsun/manifest.bin.gz",
    "slices": "simsun/s{nn}.ttf.gz",
    "count": 32
  }
}
```

| Field | Meaning |
|-------|---------|
| `version` | Layout version; unknown versions fall back to `file` |
| `id` | Build id; IndexedDB keys include it so a rebuild invalidates old slices |
| `manifest` / `slices` | Paths relative to the fonts base URL; `{nn}` is a zero-padded slice index |
| `count` | Number of slices; must match the manifest’s `sliceCount` |

Clients that do not understand `sliced` ignore it and load `file` as before.

---

## 5. Manifest wire format (MLFM v1)

Defined in `fontSlices.ts`. Little-endian, gzip on the wire,
`DecompressionStream` in the browser.

```
'MLFM' | u16 version | u16 unitsPerEm
i16 ascender | i16 descender | i16 underlinePosition | i16 underlineThickness
i16 xMin | i16 yMin | i16 xMax | i16 yMax | i16 capHeight
u16 sliceCount | u32 codePointCount | u32 rangeCount | u16 nameLength
name (UTF-8)
rangeCount × (u32 first, u32 count)     consecutive code-point runs
codePointCount × u8   slice index
codePointCount × u16  advance width
codePointCount × i16  glyph xMin
codePointCount × i16  glyph xMax
```

`capHeight` is the `yMax` of Latin `A` (AutoCAD text-height scale). Code points
are stored as compressed ranges plus parallel columns so `hasChar` / advance
lookups stay O(log n) without shipping the full cmap or outlines.

---

## 6. Runtime load path

### 6.1 Choosing sliced vs whole

`FontManager.loadFont` tries the sliced path first when:

- `enableSlicedFonts === true`
- `fetch` and `DecompressionStream` exist
- the catalog entry has a supported `sliced` layout

Otherwise (or if sliced load fails) it falls through to the legacy whole
`.woff` / IndexedDB program path.

When the sliced path is not taken (feature off, unsupported environment, or
`loadSlicedFont` failed) but IndexedDB still holds a sliced manifest, that entry
and its glyph slices are deleted before the whole-program path runs. Startup
`getAllFontsFromCache` also skips sliced manifests when sliced loading is off so
a warm cache cannot re-register slice-backed faces.

### 6.2 Registering a sliced face

1. Read manifest from IndexedDB (same `id`) or download + gunzip
2. Build `MeshFont` from `SlicedMeshFontData` (manifest + `loadSlice` callback)
3. Warm the Latin / `?` slice (`requestGlyphs('?A')`) so mixed-script text and
   not-found placeholders paint without a second round trip
4. Cache the manifest under `fonts` with `sliced` metadata; individual slices
   go to the `fontSlices` store
5. Dispatch `fontLoaded`

### 6.3 Fetching a glyph slice

`MeshFont.requestGlyphs` / `FontManager.requestGlyphs` map characters → slice
indices via the manifest, dedupe in-flight requests, gunzip, parse with
`opentype.js`, and mark those code points **resident**. Failed slices are
remembered so draws do not retry every frame.

Attribution mirrors layout: prefer content/style faces that `hasChar` the
glyph; otherwise the first loaded default face that covers it.

### 6.4 Draw-time gating (`MText.asyncDraw`)

Under lazy loading:

1. Start the default/symbol **fallback** request in parallel when content/style
   faces will be awaited (overlap network)
2. Await content/style faces
3. Await the fallback preset **only** when `needsFallbackFor` says a non-ASCII
   character is not covered by those faces — Latin drawings and CJK styles that
   already name a CJK face do not block on `simsun` / `amgdt`
4. Always keep a background `requestFonts(fallback)` otherwise (lazy draws and
   warm style caches still need `%%c` / late CJK via `fontLoaded` redraw)
5. Expand `\U+XXXX` and percent control codes before fallback and slice scans
   so AutoCAD escapes are visible as real characters
6. `requestGlyphs` for the expanded text; await when `awaitFonts` is true

`Shape.asyncDraw` only schedules the preset in the background (shape entities
have no MTEXT string to scan).

---

## 7. Caching

Two IndexedDB databases keep sliced caching from locking out older clients that
still open the shared `mlightcad` font cache at version 2:

| Database | Version | Store | Key | Value |
|----------|---------|-------|-----|-------|
| `mlightcad` | 2 | `fonts` | face name | `FontData` (whole program, or manifest bytes + `sliced` layout) |
| `mlightcad-font-slices` | 1 | `fontSlices` | `${fontName}:${buildId}:${index}` | gunzipped glyph slice (`fontName` index for eviction) |

Optional `FontData.sliced` on the main store is ignored by older clients; a
corrupt parse drops the entry and refetches the whole program. Slices live in
the second database so the main DB version never needs to bump for this feature.

On build-id mismatch (or when falling back to the whole-program path) the
manager **awaits** deleting the fonts entry and its slices before continuing,
so a failed sliced load cannot resurrect a stale manifest.

PDF embedding still needs a complete TrueType: `getFontProgram` returns
`undefined` for sliced faces and callers resolve the catalog URL instead.

---

## 8. Events and host redraw

| Event | When |
|-------|------|
| `fontLoaded` | Face registered, or a coalesced “late slice filled placeholders” signal |
| `sliceLoaded` | One slice parsed; includes `drawnWhilePending` |

Hosts that already redraw on `fontLoaded` pick up late outlines without a new
API. `sliceLoaded` is available for finer-grained UI (progress, diagnostics).

Diagnostics: `FontManager.slicedFontStats` counts manifest / slice requests,
bytes, cache hits, and failures.

---

## 9. Feature flags and compatibility

| Knob | Default | Effect |
|------|---------|--------|
| `FontManager.enableSlicedFonts` | `true` | Prefer catalog `sliced` layouts when the environment supports them |
| `FontManager.enableFontCache` | `true` | Persist manifests and slices across reloads |
| `lazyFontLoading` / `awaitFontsBeforeDraw` | existing | Control whether draws wait on faces and slices |

Unsupported browsers (no `DecompressionStream`) and faces without `sliced`
entries stay on the whole-program path automatically.

---

## 10. Tests

| Suite | Coverage |
|-------|----------|
| `slicedMeshFont.test.ts` | Manifest metrics match whole font; placeholder → outline; failed slice settles; gzip round-trip |
| `slicedFontManager.test.ts` | Manifest load, on-demand slices, whole-program fallback, `enableSlicedFonts = false` |
| `fontManager.test.ts` / `render-remote-font-loading.test.ts` | `needsFallbackFor`, ASCII vs CJK / `\U+` await gating, lazy background preset |

Fixtures build a tiny two-slice face from SimSun via
`test/helpers/slicedFontFixture.ts` (CDN → `.font-cache`, not a committed binary).

---

## 11. Related file index

| Path | Role |
|------|------|
| `src/font/fontSlices.ts` | Catalog layout helpers, MLFM parser, gzip / fetch helpers |
| `src/font/meshFont.ts` | Sliced vs whole backing, residency, `requestGlyphs` |
| `src/font/fontManager.ts` | Load routing, cache, `requestGlyphs`, `needsFallbackFor`, events |
| `src/font/defaultFontLoader.ts` | Resolves absolute manifest / slice URLs |
| `src/renderer/mtext.ts` | Draw-time await / background gating, escape expansion |
| `src/cache/fontCacheManager.ts` / `schema.ts` | `fontSlices` store and slice keys |
| `test/helpers/slicedFontFixture.ts` | Local slicer mirror for unit tests |

Offline asset build: `tools/build_font_slices.py` in the `cad-data` repository.

---

*If behavior and this page disagree, trust the source and the current catalog
layout version (`SUPPORTED_SLICE_LAYOUT_VERSION`).*
