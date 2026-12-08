import { Font as OpenTypeFont, parse } from 'opentype.js'
import { FontData as ThreeFontData } from 'three/examples/jsm/loaders/FontLoader.js'

import { LRUCache } from '../common/lruCache'
import { estimateStringBytes } from '../memory/estimateGeometryBytes'
import { TextRenderProfiler } from '../memory/textRenderProfiler'
import {
  type FontMemoryStats,
  MESH_PARSED_FONT_OVERHEAD
} from '../memory/types'
import { BaseFont } from './baseFont'
import { FontData } from './font'
import { SlicedFontManifest } from './fontSlices'
import { computeMeshFontScaleFactor } from './meshFontScaleFactor'
import { MeshTextShape } from './meshTextShape'
import { ThreeFont } from './threeFont'

export interface GlyphCommand {
  type: string
  x?: number
  y?: number
  x1?: number
  y1?: number
  x2?: number
  y2?: number
}

interface MeshGlyph {
  ha: number
  x_min: number
  x_max: number
  o?: string | undefined
}

/**
 * Loads and inflates the glyph slice at `index` of the face.
 *
 * Resolves `undefined` when the slice cannot be fetched or parsed; the font
 * then keeps the manifest-only placeholder for those glyphs.
 */
export type SlicedGlyphSliceLoader = (
  index: number
) => Promise<ArrayBuffer | undefined>

/**
 * Data payload of a mesh font served as a metrics manifest plus Unicode
 * slices. Layout reads every metric from {@link manifest}; outlines arrive
 * lazily through {@link loadSlice}.
 */
export interface SlicedMeshFontData {
  /** Parsed metrics + code point → slice map. */
  manifest: SlicedFontManifest
  /** Loads one gunzipped TrueType slice. */
  loadSlice: SlicedGlyphSliceLoader
  /** Bytes of the gzipped manifest, for memory reporting. */
  manifestBytes?: number
}

/**
 * Type guard for {@link SlicedMeshFontData}. Used by the font factory and the
 * cache so a sliced face is never mistaken for a raw font program.
 */
export function isSlicedMeshFontData(
  data: unknown
): data is SlicedMeshFontData {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as SlicedMeshFontData).manifest instanceof SlicedFontManifest &&
    typeof (data as SlicedMeshFontData).loadSlice === 'function'
  )
}

/**
 * Windows Symbol / PDF private-use offset used by GDT TrueType fonts such as
 * AIGDT.ttf. AutoCAD types ASCII `n` but the glyph lives at U+F06E, not U+006E.
 */
const SYMBOL_FONT_ENCODING_OFFSET = 0xf000

/** Maximum number of glyph outline tokens kept resident per face. */
const GLYPH_CACHE_SIZE = 4096

/**
 * Logical glyph store of a sliced face.
 *
 * Resident = the outline token came from a parsed slice. Code points that are
 * only in the manifest keep a placeholder token (advance + bounds, empty
 * outline) so layout is complete before any slice arrives.
 */
interface SlicedState {
  manifest: SlicedFontManifest
  loadSlice: SlicedGlyphSliceLoader
  manifestBytes: number
  /** Code points of each slice, built on first use. */
  codesBySlice: Map<number, number[]>
  /** Parsed slice fonts, keyed by slice index. */
  sliceFonts: Map<number, OpenTypeFont>
  /** In-flight slice loads. */
  inFlight: Map<number, Promise<boolean>>
  /** Slices that failed to load; not retried to avoid request storms. */
  failed: Set<number>
  /** Code points whose real outline is available. */
  resident: Set<number>
  /** Slices whose placeholders were drawn before the outlines arrived. */
  drawnPending: Set<number>
  /** Decompressed slice bytes parsed so far. */
  parsedBytes: number
}

/**
 * Represents the data structure for mesh-based fonts.
 * Extends the base ThreeFontData interface with additional properties specific to mesh fonts.
 */
export interface MeshFontData extends ThreeFontData {
  /** A map of glyphs keyed by character */
  glyphs: Record<string, MeshGlyph>
  /** The full font family name */
  familyName: string
  /** The font ascender */
  ascender: number
  /** The font descender */
  descender: number
  /** Underline position in font units */
  underlinePosition: number
  /** Underline thickness in font units */
  underlineThickness: number
  /** Font bounding box */
  boundingBox: { xMin: number; xMax: number; yMin: number; yMax: number }
  /** Font resolution (usually unitsPerEm) */
  resolution: number
  /** Scale factor used to adjust the size of characters when rendering */
  scaleFactor: number
  /** Original font information table */
  original_font_information: Record<string, string>
}

/**
 * Represents a mesh-based font (e.g., TTF, OTF, WOFF).
 * This class extends BaseFont to provide specific functionality for mesh fonts,
 * including character shape generation, scale factor management, and
 * **lazy glyph loading** to reduce memory consumption.
 *
 * Two backings are supported:
 * - a raw font program parsed with opentype.js (legacy `.woff` / `.ttf`), and
 * - a sliced face (see {@link SlicedMeshFontData}): metrics come from the
 *   manifest, outlines from lazily fetched slices. Layout is identical in both
 *   modes because advances live in the manifest.
 */
export class MeshFont extends BaseFont {
  /** Scale factor used to adjust the size of characters */
  protected scaleFactor?: number
  /** Three.js font instance used for rendering */
  public readonly font: ThreeFont
  /** The type of font (always 'mesh' for this class) */
  public readonly type = 'mesh'
  /** The parsed font data */
  public readonly data: MeshFontData

  /**
   * Invoked after a glyph slice is parsed. `drawnWhilePending` is true when a
   * draw already laid out placeholders from that slice, so text built from
   * it is missing outlines and must be redrawn.
   */
  public onGlyphsLoaded?: (
    font: MeshFont,
    slice: number,
    drawnWhilePending: boolean
  ) => void

  /** Internal opentype.js font instance used for on-demand glyph parsing */
  private readonly opentypeFont?: OpenTypeFont
  /** Sliced-face state; undefined for legacy whole-program fonts. */
  private readonly sliced?: SlicedState
  /** Glyph cache to limit memory usage; eviction removes entries from {@link data.glyphs}. */
  private readonly glyphCache = new LRUCache<string, MeshGlyph>(
    GLYPH_CACHE_SIZE,
    (char, token) => {
      if (this.data.glyphs[char] === token) {
        delete this.data.glyphs[char]
      }
    }
  )

  /**
   * Creates a new instance of MeshFont.
   * @param fontData - Either a MeshFontData object containing font information or an ArrayBuffer containing raw font data
   */
  constructor(fontData: FontData) {
    super(fontData)
    const data = fontData.data
    if (data instanceof ArrayBuffer) {
      const parsed = this.parseMeshFont(data)
      this.data = parsed.data
      this.opentypeFont = parsed.font
    } else if (isSlicedMeshFontData(data)) {
      this.sliced = {
        manifest: data.manifest,
        loadSlice: data.loadSlice,
        manifestBytes: data.manifestBytes ?? 0,
        codesBySlice: new Map(),
        sliceFonts: new Map(),
        inFlight: new Map(),
        failed: new Set(),
        resident: new Set(),
        drawnPending: new Set(),
        parsedBytes: 0
      }
      this.data = this.createSlicedFontData(data.manifest)
    } else {
      throw new Error(
        'Invalid font cache data. Please remove font cache database named \'mlightcad\' in IndexedDB and try again!'
      )
    }

    this.font = new ThreeFont(this.data)
  }

  /**
   * Whether this face is served as a manifest plus glyph slices.
   */
  get hasSlicedGlyphs(): boolean {
    return this.sliced != null
  }

  /**
   * Parses a mesh font from raw binary data.
   * This function converts raw font data (e.g., TTF, OTF, WOFF) into a MeshFontData object
   * that can be used by the MeshFont class.
   *
   * @param data - The raw font data as an ArrayBuffer
   * @returns An object containing the opentype font and parsed metadata
   */
  private parseMeshFont(data: ArrayBuffer) {
    const font = parse(data)
    const round = Math.round

    const scaleFactor = computeMeshFontScaleFactor(font)

    const meshData: MeshFontData = {
      glyphs: {}, // Lazy loaded later
      familyName: font.getEnglishName('fullName'),
      ascender: round(font.ascender),
      descender: round(font.descender),
      underlinePosition: font.tables.post.underlinePosition,
      underlineThickness: font.tables.post.underlineThickness,
      boundingBox: {
        xMin: font.tables.head.xMin,
        xMax: font.tables.head.xMax,
        yMin: font.tables.head.yMin,
        yMax: font.tables.head.yMax
      },
      resolution: font.unitsPerEm || 1000,
      scaleFactor: scaleFactor,
      original_font_information: font.tables.name
    }

    return { font, data: meshData }
  }

  /**
   * Builds {@link MeshFontData} from a sliced-face manifest. Mirrors
   * {@link parseMeshFont} so text layout is identical to the whole-font path.
   */
  private createSlicedFontData(manifest: SlicedFontManifest): MeshFontData {
    const scaleFactor =
      manifest.capHeight > 0 ? manifest.unitsPerEm / manifest.capHeight : 1
    return {
      glyphs: {},
      familyName: manifest.familyName,
      ascender: manifest.ascender,
      descender: manifest.descender,
      underlinePosition: manifest.underlinePosition,
      underlineThickness: manifest.underlineThickness,
      boundingBox: manifest.boundingBox,
      resolution: manifest.unitsPerEm || 1000,
      scaleFactor,
      original_font_information: {}
    }
  }

  /**
   * Resolves the opentype lookup character for a drawing character.
   * Tries Unicode first, then Symbol encoding (0xF000 + ASCII) for GDT fonts.
   */
  private opentypeLookupChar(char: string): string {
    if (!this.opentypeFont || char.length !== 1) {
      return char
    }

    const code = char.charCodeAt(0)
    const directIndex = this.opentypeFont.charToGlyphIndex(char)
    if (directIndex != null && directIndex > 0) {
      return char
    }

    if (code >= 0x20 && code <= 0x7e) {
      const symbolChar = String.fromCharCode(SYMBOL_FONT_ENCODING_OFFSET + code)
      const symbolIndex = this.opentypeFont.charToGlyphIndex(symbolChar)
      if (symbolIndex != null && symbolIndex > 0) {
        return symbolChar
      }
    }

    return char
  }

  /**
   * Whether opentype maps the character to a real glyph (not .notdef at index 0).
   *
   * opentype.js ≤1.3.4: {@link OpenTypeFont.hasChar} used `charToGlyphIndex(c) !== null`,
   * but CmapEncoding returns 0 for missing code points — see
   * https://github.com/opentypejs/opentype.js/issues/330 (fixed in 2.0.0).
   * We keep `index > 0` here so hasChar stays aligned with {@link _loadGlyphIfNeeded}.
   */
  private opentypeHasGlyph(char: string): boolean {
    if (!this.opentypeFont) return false
    const lookupChar = this.opentypeLookupChar(char)
    const index = this.opentypeFont.charToGlyphIndex(lookupChar)
    return index != null && index > 0
  }

  /**
   * Return true if this font contains glyph of the specified character. Otherwise, return false.
   * @param char - The character to check
   * @returns True if this font contains glyph of the specified character. Otherwise, return false.
   */
  hasChar(char: string): boolean {
    if (this.sliced) {
      const code = char.codePointAt(0)
      return code != null && this.sliced.manifest.has(code)
    }
    return this.opentypeHasGlyph(char)
  }

  /**
   * Return true if this font contains glyph of the specified character code. Otherwise, return false.
   * @param code - The character code to check
   * @returns True if this font contains glyph of the specified character code. Otherwise, return false.
   */
  hasCode(code: number): boolean {
    return this.hasChar(String.fromCodePoint(code))
  }

  /**
   * Advance width of a character in font units, or `undefined` when the face
   * lacks it. Sliced faces answer from the manifest, so callers can lay text
   * out before any outline is downloaded.
   */
  getAdvanceWidth(char: string): number | undefined {
    if (this.sliced) {
      const code = char.codePointAt(0)
      return code == null ? undefined : this.sliced.manifest.advanceOf(code)
    }
    return this.data.glyphs[char]?.ha
  }

  /**
   * Whether the outline of `char` is available. Sliced faces return false for
   * code points that only have manifest metrics, so the geometry cache is not
   * polluted with empty shells that would survive the slice arriving.
   */
  isGlyphResident(char: string): boolean {
    if (!this.sliced) {
      return this.data.glyphs[char] != null
    }
    const code = char.codePointAt(0)
    return code != null && this.sliced.resident.has(code)
  }

  /**
   * Loads glyph data lazily when requested.
   * Parsed glyphs are cached in an LRU cache to limit memory usage.
   * @param char - The character whose glyph should be loaded
   */
  private _loadGlyphIfNeeded(char: string) {
    const existing = this.data.glyphs[char]
    if (existing) {
      // Touch LRU so frequently used glyphs stay resident.
      this.glyphCache.get(char)
      return
    }

    if (this.sliced) {
      this._loadSlicedGlyphIfNeeded(char)
      return
    }

    if (!this.opentypeFont) return

    const cached = this.glyphCache.get(char)
    if (cached) {
      this.data.glyphs[char] = cached
      return
    }

    if (!this.opentypeHasGlyph(char)) {
      return
    }

    const load = () => {
      const lookupChar = this.opentypeLookupChar(char)
      const glyph = this.opentypeFont!.charToGlyph(lookupChar)
      if (!glyph || !glyph.path) return

      const token = MeshFont.buildGlyphToken(glyph)
      this.data.glyphs[char] = token
      this.glyphCache.set(char, token)
    }

    if (TextRenderProfiler.enabled) {
      TextRenderProfiler.timeSync('glyphLoadMs', load)
    } else {
      load()
    }
  }

  /**
   * Places a manifest-backed placeholder (or the real outline when its slice
   * is already parsed) and schedules the slice otherwise.
   */
  private _loadSlicedGlyphIfNeeded(char: string) {
    const state = this.sliced!
    const { manifest } = state
    const code = char.codePointAt(0)
    if (code == null) return
    const index = manifest.indexOf(code)
    if (index < 0) return

    const slice = manifest.sliceOf[index]
    const sliceFont = state.sliceFonts.get(slice)
    if (sliceFont) {
      const token = this._buildSlicedToken(sliceFont, code)
      if (token) {
        this.data.glyphs[char] = token
        this.glyphCache.set(char, token)
        state.resident.add(code)
        return
      }
    }

    // Placeholder: keeps advance, bounds and layout correct while the slice
    // downloads. MeshTextShape does not cache geometry for non-resident glyphs.
    const placeholder: MeshGlyph = {
      ha: manifest.advances[index],
      x_min: manifest.xMins[index],
      x_max: manifest.xMaxs[index],
      o: ''
    }
    this.data.glyphs[char] = placeholder
    this.glyphCache.set(char, placeholder)
    if (!state.failed.has(slice)) {
      state.drawnPending.add(slice)
      void this.requestSlice(slice)
    }
  }

  /**
   * Starts (or joins) the fetch of one glyph slice.
   */
  private requestSlice(slice: number): Promise<boolean> {
    const state = this.sliced!
    const existing = state.inFlight.get(slice)
    if (existing) return existing
    if (state.failed.has(slice)) return Promise.resolve(false)

    const promise = state
      .loadSlice(slice)
      .then(bytes => {
        if (!bytes) {
          state.failed.add(slice)
          return false
        }
        return this.attachSlice(slice, bytes)
      })
      .catch(() => {
        state.failed.add(slice)
        return false
      })
      .finally(() => {
        state.inFlight.delete(slice)
      })
    state.inFlight.set(slice, promise)
    return promise
  }

  /**
   * Parses a fetched slice and fills the glyph tokens of its code points.
   * @returns True when the slice yielded at least one glyph.
   */
  private attachSlice(slice: number, bytes: ArrayBuffer): boolean {
    const state = this.sliced!
    let sliceFont: OpenTypeFont
    try {
      sliceFont = parse(bytes)
      state.parsedBytes += bytes.byteLength
    } catch {
      state.failed.add(slice)
      return false
    }
    const drawnWhilePending = state.drawnPending.delete(slice)
    state.sliceFonts.set(slice, sliceFont)

    let filled = false
    for (const code of this.codesForSlice(slice)) {
      const token = this._buildSlicedToken(sliceFont, code)
      if (!token) continue
      this.data.glyphs[String.fromCodePoint(code)] = token
      this.glyphCache.set(String.fromCodePoint(code), token)
      state.resident.add(code)
      filled = true
    }
    if (filled) {
      this.onGlyphsLoaded?.(this, slice, drawnWhilePending)
    }
    return filled
  }

  /** Code points stored in `slice`, memoized per face. */
  private codesForSlice(slice: number): number[] {
    const state = this.sliced!
    let codes = state.codesBySlice.get(slice)
    if (!codes) {
      codes = state.manifest.codePointsForSlice(slice)
      state.codesBySlice.set(slice, codes)
    }
    return codes
  }

  /** Builds a glyph token from a parsed slice, or `undefined` when empty. */
  private _buildSlicedToken(
    sliceFont: OpenTypeFont,
    code: number
  ): MeshGlyph | undefined {
    const glyph = sliceFont.charToGlyph(String.fromCodePoint(code))
    if (!glyph || !glyph.path) return undefined
    const token = MeshFont.buildGlyphToken(glyph)
    // Metrics come from the manifest, never from the subset: subsets may drop
    // per-glyph bounds without changing the outline, and layout must match the
    // whole-font path exactly.
    const index = this.sliced!.manifest.indexOf(code)
    if (index >= 0) {
      token.ha = this.sliced!.manifest.advances[index]
      token.x_min = this.sliced!.manifest.xMins[index]
      token.x_max = this.sliced!.manifest.xMaxs[index]
    }
    return token
  }

  /**
   * Converts an opentype glyph into the token stored in {@link data.glyphs}.
   */
  private static buildGlyphToken(glyph: {
    advanceWidth?: number | null
    xMin?: number | null
    xMax?: number | null
    path: { commands: GlyphCommand[] }
  }): MeshGlyph {
    const round = Math.round
    const token: MeshGlyph = {
      ha: round(glyph.advanceWidth ?? 0),
      x_min: round(glyph.xMin ?? 0),
      x_max: round(glyph.xMax ?? 0),
      o: ''
    }

    glyph.path.commands.forEach((command: GlyphCommand) => {
      let t = command.type.toLowerCase()
      if (t === 'c') t = 'b'
      token.o += t + ' '
      if (command.x !== undefined && command.y !== undefined)
        token.o += round(command.x) + ' ' + round(command.y) + ' '
      if (command.x1 !== undefined && command.y1 !== undefined)
        token.o += round(command.x1) + ' ' + round(command.y1) + ' '
      if (command.x2 !== undefined && command.y2 !== undefined)
        token.o += round(command.x2) + ' ' + round(command.y2) + ' '
    })
    return token
  }

  /**
   * Requests the slices that hold the glyphs of `chars`.
   *
   * Layout never depends on this: advances come from the manifest. Await the
   * result before building geometry when the final outlines matter for the
   * first paint (drawing open), or ignore it to warm slices in the background.
   *
   * @param chars - Characters that may be drawn with this face.
   * @returns A promise settling once every needed slice is parsed or failed,
   *   or `undefined` when nothing is missing. Open paths call this per MTEXT,
   *   so the common all-resident case must not allocate a promise.
   */
  requestGlyphs(chars: Iterable<string>): Promise<void> | undefined {
    const state = this.sliced
    if (!state) return undefined
    let waits: Promise<boolean>[] | undefined
    let requested: Set<number> | undefined
    for (const char of chars) {
      const code = char.codePointAt(0)
      if (code == null || state.resident.has(code)) continue
      const index = state.manifest.indexOf(code)
      if (index < 0) continue
      const slice = state.manifest.sliceOf[index]
      if (state.sliceFonts.has(slice) || state.failed.has(slice)) continue
      requested ??= new Set()
      if (requested.has(slice)) continue
      requested.add(slice)
      waits ??= []
      waits.push(this.requestSlice(slice))
    }
    return waits ? Promise.all(waits).then(() => undefined) : undefined
  }

  /**
   * Parses a slice that the caller already has (cache warm-up, tests) and
   * fills its glyphs. No-op for legacy whole-program fonts.
   *
   * @param slice - Slice index from the manifest
   * @param bytes - Gunzipped TrueType slice
   * @returns True when the slice yielded at least one glyph
   */
  addGlyphSlice(slice: number, bytes: ArrayBuffer): boolean {
    if (!this.sliced || this.sliced.sliceFonts.has(slice)) return false
    return this.attachSlice(slice, bytes)
  }

  /**
   * Generates shapes for a text string
   * @param text - The text to generate shapes for
   * @param size - The size of the text
   * @returns Array of shapes representing the text
   */
  generateShapes(text: string, size: number) {
    for (const char of text) {
      this._loadGlyphIfNeeded(char)
    }
    return TextRenderProfiler.timeSync('shapeBuildMs', () =>
      this.font.generateShapes(text, size)
    )
  }

  /**
   * Generates line-segment geometry for a text string (glyph contours only).
   * @param text - The text to generate strokes for
   * @param size - The size of the text
   * @returns Indexed line-pair BufferGeometry suitable for LineSegments
   */
  generateStrokeGeometry(text: string, size: number) {
    for (const char of text) {
      this._loadGlyphIfNeeded(char)
    }
    return TextRenderProfiler.timeSync('strokeSampleMs', () =>
      this.font.generateStrokeGeometry(text, size)
    )
  }

  /**
   * Gets the shape data for a specific character at a given size.
   * @param char - The character to get the shape for
   * @param size - The desired size of the character
   * @returns The shape data for the character, or undefined if not found
   */
  getCharShape(char: string, size: number) {
    this._loadGlyphIfNeeded(char)
    const glyph = this.data.glyphs[char]
    if (!glyph) {
      this.addUnsupportedChar(char)
      return undefined
    }
    return new MeshTextShape(char, size, this)
  }

  /**
   * Gets the shape data for a specific character unicode at a given size.
   * @param code - The character unicode to get the shape for
   * @param size - The desired size of the character
   * @returns The shape data for the character unicode, or undefined if not found
   */
  public getCodeShape(code: number, size: number) {
    return this.getCharShape(String.fromCodePoint(code), size)
  }

  /**
   * Gets the scale factor for this font.
   * This is used to adjust the size of characters when rendering.
   * @returns The scale factor as a number
   */
  getScaleFactor() {
    if (this.scaleFactor == null) {
      this.scaleFactor = this.data.scaleFactor
      return this.scaleFactor
    }
    return this.scaleFactor
  }

  /**
   * Gets the shape to display when a character is not found in the font.
   * Uses "?" as a replacement character.
   * @param size - The desired size of the not found shape
   * @returns The shape data for the not found indicator, or undefined if "?"
   * cannot be loaded from this font
   */
  getNotFoundTextShape(size: number) {
    // Must go through getCharShape so '?' is loaded into data.glyphs before
    // MeshTextShape reads advance width. Constructing MeshTextShape('?')
    // directly left width at 0 (glyph not cached yet) while toGeometry() still
    // drew '?' — the next character then overlapped the placeholder.
    return this.getCharShape('?', size)
  }

  /**
   * Estimates memory used by this mesh font (parsed opentype + glyphs + geometry cache).
   */
  estimateMemoryUsage(): FontMemoryStats {
    const charGeometryCache = this.cache.getStats()
    let outlineStringBytes = 0
    const glyphKeys = Object.keys(this.data.glyphs)
    for (const key of glyphKeys) {
      outlineStringBytes += estimateStringBytes(this.data.glyphs[key]?.o)
    }
    // A sliced face never holds the source program; its parsed cost is the
    // manifest plus the slices fetched so far.
    const parsedFontEstimatedBytes = this.sliced
      ? this.sliced.manifestBytes + this.sliced.parsedBytes
      : Math.round(this.sourceByteLength * MESH_PARSED_FONT_OVERHEAD)
    const estimatedBytes =
      parsedFontEstimatedBytes +
      outlineStringBytes +
      charGeometryCache.estimatedBytes

    return {
      names: Array.from(this.names),
      type: 'mesh',
      sourceByteLength: this.sliced
        ? this.sliced.manifestBytes + this.sliced.parsedBytes
        : this.sourceByteLength,
      parsedFontEstimatedBytes,
      charGeometryCache,
      meshGlyphs: {
        glyphCount: glyphKeys.length,
        outlineStringBytes
      },
      estimatedBytes
    }
  }

  /**
   * Clears glyph and geometry caches. Does not unload the opentype parse until GC.
   */
  dispose(): void {
    this.glyphCache.clear()
    this.data.glyphs = {}
    this.sliced?.sliceFonts.clear()
    this.sliced?.resident.clear()
    super.dispose()
  }
}
