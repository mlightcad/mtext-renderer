/**
 * Binary manifest format for sliced mesh fonts.
 *
 * Large CJK faces are served as a small manifest plus gzipped Unicode slices
 * (see `tools/build_font_slices.py` in the cad-data repository). The manifest
 * carries every metric text layout needs — advance width, glyph bounds and
 * family metrics — so layout never waits for an outline slice.
 *
 * Wire format v1 (little-endian, gzip on the wire):
 *
 * ```
 * 'MLFM' | u16 version | u16 unitsPerEm
 * i16 ascender | i16 descender | i16 underlinePosition | i16 underlineThickness
 * i16 xMin | i16 yMin | i16 xMax | i16 yMax | i16 capHeight
 * u16 sliceCount | u32 codePointCount | u32 rangeCount | u16 nameLength
 * name (UTF-8, nameLength)
 * rangeCount x (u32 first, u32 count)   consecutive code point runs
 * codePointCount x u8   slice index
 * codePointCount x u16  advance width
 * codePointCount x i16  glyph xMin
 * codePointCount x i16  glyph xMax
 * ```
 */

/** Sliced layout entry of a face in `fonts.json`. */
export interface FontSliceLayout {
  /** Layout version; clients that do not know it load `file` instead. */
  version: number
  /** Build id shared by the manifest and its slices (cache key). */
  id: string
  /** Manifest path relative to the fonts base URL. */
  manifest: string
  /** Slice path template relative to the fonts base URL (`{index}`). */
  slices: string
  /** Number of slices in this build. */
  count: number
  /** Absolute manifest URL, filled in by the font loader. */
  manifestUrl?: string
  /** Absolute slice URL template, filled in by the font loader. */
  slicesUrl?: string
}

/**
 * Fills {@link FontSliceLayout.manifestUrl} / {@link FontSliceLayout.slicesUrl}
 * from the fonts base URL. Leaves the layout alone when it is not a usable
 * sliced layout, so callers can pass any catalog entry.
 */
export function resolveSlicedFontUrls(
  layout: FontSliceLayout | undefined,
  baseUrl: string
): void {
  if (!isSupportedSliceLayout(layout)) return
  layout.manifestUrl = baseUrl + layout.manifest
  layout.slicesUrl = baseUrl + layout.slices
}

/**
 * True when this client can load `layout` (known version, complete fields).
 */
export function isSupportedSliceLayout(
  layout: FontSliceLayout | undefined
): layout is FontSliceLayout {
  return (
    layout != null &&
    layout.version === SUPPORTED_SLICE_LAYOUT_VERSION &&
    typeof layout.id === 'string' &&
    typeof layout.manifest === 'string' &&
    typeof layout.slices === 'string' &&
    Number.isInteger(layout.count) &&
    layout.count > 0
  )
}

/** Layout versions this client understands. */
export const SUPPORTED_SLICE_LAYOUT_VERSION = 1

const MANIFEST_MAGIC = 0x4d464c4d // 'MLFM' little-endian

const HEADER_BYTES = 38

/**
 * Copies one int column into its own buffer. The family-name and range
 * sections make the column offset arbitrarily odd, and typed-array views
 * require 2-byte alignment.
 */
function copyColumn(
  data: ArrayBuffer,
  start: number,
  count: number
): Uint8Array {
  const copy = new Uint8Array(count * 2)
  copy.set(new Uint8Array(data, start, count * 2))
  return copy
}

/** Parsed, validated manifest of a sliced mesh face. */
export class SlicedFontManifest {
  /** Manifest format version. */
  readonly version: number
  /** Font units per em. */
  readonly unitsPerEm: number
  /** Vertical metrics in font units. */
  readonly ascender: number
  /** Descender in font units (negative). */
  readonly descender: number
  /** Underline metrics in font units. */
  readonly underlinePosition: number
  /** Underline thickness in font units. */
  readonly underlineThickness: number
  /** Font bounding box in font units. */
  readonly boundingBox: {
    xMin: number
    xMax: number
    yMin: number
    yMax: number
  }
  /**
   * `yMax` of the glyph mapped to `A`, used for the AutoCAD text-height scale.
   * Zero when the face has no Latin `A`.
   */
  readonly capHeight: number
  /** Number of slices. */
  readonly sliceCount: number
  /** Full face name from the name table. */
  readonly familyName: string
  /** Ascending code points covered by the face. */
  readonly codePoints: Uint32Array
  /** Slice index of each entry in {@link codePoints}. */
  readonly sliceOf: Uint8Array
  /** Advance width of each entry in {@link codePoints}. */
  readonly advances: Uint16Array
  /** Glyph xMin of each entry in {@link codePoints}. */
  readonly xMins: Int16Array
  /** Glyph xMax of each entry in {@link codePoints}. */
  readonly xMaxs: Int16Array

  constructor(init: {
    version: number
    unitsPerEm: number
    ascender: number
    descender: number
    underlinePosition: number
    underlineThickness: number
    boundingBox: { xMin: number; xMax: number; yMin: number; yMax: number }
    capHeight: number
    sliceCount: number
    familyName: string
    codePoints: Uint32Array
    sliceOf: Uint8Array
    advances: Uint16Array
    xMins: Int16Array
    xMaxs: Int16Array
  }) {
    this.version = init.version
    this.unitsPerEm = init.unitsPerEm
    this.ascender = init.ascender
    this.descender = init.descender
    this.underlinePosition = init.underlinePosition
    this.underlineThickness = init.underlineThickness
    this.boundingBox = init.boundingBox
    this.capHeight = init.capHeight
    this.sliceCount = init.sliceCount
    this.familyName = init.familyName
    this.codePoints = init.codePoints
    this.sliceOf = init.sliceOf
    this.advances = init.advances
    this.xMins = init.xMins
    this.xMaxs = init.xMaxs
  }

  /**
   * Index of a code point in {@link codePoints}, or -1 when the face lacks it.
   * Binary search; called per character of every text run.
   */
  indexOf(codePoint: number): number {
    const codePoints = this.codePoints
    let low = 0
    let high = codePoints.length - 1
    while (low <= high) {
      const mid = (low + high) >>> 1
      const value = codePoints[mid]
      if (value === codePoint) return mid
      if (value < codePoint) low = mid + 1
      else high = mid - 1
    }
    return -1
  }

  /** Whether the face maps `codePoint` to a glyph. */
  has(codePoint: number): boolean {
    return this.indexOf(codePoint) >= 0
  }

  /** Slice index holding the glyph of `codePoint`, or -1 when absent. */
  sliceFor(codePoint: number): number {
    const index = this.indexOf(codePoint)
    return index < 0 ? -1 : this.sliceOf[index]
  }

  /** Advance width of `codePoint`, or `undefined` when absent. */
  advanceOf(codePoint: number): number | undefined {
    const index = this.indexOf(codePoint)
    return index < 0 ? undefined : this.advances[index]
  }

  /** Sorted code points stored in `slice`. */
  codePointsForSlice(slice: number): number[] {
    const result: number[] = []
    for (let index = 0; index < this.codePoints.length; index++) {
      if (this.sliceOf[index] === slice) {
        result.push(this.codePoints[index])
      }
    }
    return result
  }
}

/**
 * Parses a manifest payload.
 *
 * @param data - Gunzipped manifest bytes.
 * @throws When the magic, version or section lengths do not match.
 */
export function parseSlicedFontManifest(data: ArrayBuffer): SlicedFontManifest {
  if (data.byteLength < HEADER_BYTES) {
    throw new Error(
      `Sliced font manifest is too short (${data.byteLength} bytes)`
    )
  }
  const view = new DataView(data)
  if (view.getUint32(0, true) !== MANIFEST_MAGIC) {
    throw new Error('Sliced font manifest has a bad magic')
  }
  const version = view.getUint16(4, true)
  if (version !== SUPPORTED_SLICE_LAYOUT_VERSION) {
    throw new Error(`Unsupported sliced font manifest version ${version}`)
  }
  const unitsPerEm = view.getUint16(6, true)
  const sliceCount = view.getUint16(26, true)
  const codePointCount = view.getUint32(28, true)
  const rangeCount = view.getUint32(32, true)
  const nameLength = view.getUint16(36, true)

  const rangesStart = HEADER_BYTES + nameLength
  const slicesStart = rangesStart + rangeCount * 8
  const advancesStart = slicesStart + codePointCount
  const xMinsStart = advancesStart + codePointCount * 2
  const xMaxsStart = xMinsStart + codePointCount * 2
  const expected = xMaxsStart + codePointCount * 2
  if (data.byteLength !== expected) {
    throw new Error(
      `Sliced font manifest size ${data.byteLength} does not match its header (${expected})`
    )
  }

  const codePoints = new Uint32Array(codePointCount)
  const sliceOf = new Uint8Array(data, slicesStart, codePointCount)
  let covered = 0
  let position = 0
  for (let range = 0; range < rangeCount; range++) {
    const first = view.getUint32(rangesStart + range * 8, true)
    const count = view.getUint32(rangesStart + range * 8 + 4, true)
    if (covered + count > codePointCount) {
      throw new Error('Sliced font manifest ranges exceed its code point count')
    }
    for (let offset = 0; offset < count; offset++) {
      codePoints[position++] = first + offset
    }
    covered += count
  }
  if (covered !== codePointCount) {
    throw new Error('Sliced font manifest ranges do not cover every code point')
  }
  for (let index = 1; index < codePointCount; index++) {
    if (codePoints[index] <= codePoints[index - 1]) {
      throw new Error('Sliced font manifest code points are not ascending')
    }
  }

  return new SlicedFontManifest({
    version,
    unitsPerEm: unitsPerEm || 1000,
    ascender: view.getInt16(8, true),
    descender: view.getInt16(10, true),
    underlinePosition: view.getInt16(12, true),
    underlineThickness: view.getInt16(14, true),
    boundingBox: {
      xMin: view.getInt16(16, true),
      yMin: view.getInt16(18, true),
      xMax: view.getInt16(20, true),
      yMax: view.getInt16(22, true)
    },
    capHeight: view.getInt16(24, true),
    sliceCount,
    familyName: new TextDecoder().decode(
      new Uint8Array(data, HEADER_BYTES, nameLength)
    ),
    codePoints,
    sliceOf,
    advances: new Uint16Array(
      copyColumn(data, advancesStart, codePointCount).buffer
    ),
    xMins: new Int16Array(copyColumn(data, xMinsStart, codePointCount).buffer),
    xMaxs: new Int16Array(copyColumn(data, xMaxsStart, codePointCount).buffer)
  })
}

/**
 * Expands a slice path template (`simsun/s{index}.ttf.gz`) for one index.
 * `{nn}` pads the index to two digits.
 */
export function formatSlicePath(template: string, index: number): string {
  return template
    .replace('{nn}', String(index).padStart(2, '0'))
    .replace('{index}', String(index))
}

/** True when `data` starts with the gzip magic. */
export function isGzipPayload(data: ArrayBuffer | Uint8Array): boolean {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
}

/**
 * Decompresses a gzip payload with the platform `DecompressionStream`.
 *
 * Slices and manifests ship gzipped because CDNs do not compress `.bin` /
 * `.ttf.gz` paths on every host. Payloads that arrive already decompressed
 * (a server that re-encodes the response) pass through untouched.
 */
export async function decompressGzip(
  data: ArrayBuffer,
  label: string
): Promise<ArrayBuffer> {
  if (!isGzipPayload(data)) {
    return data
  }
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(
      `Cannot decompress ${label}: this environment has no DecompressionStream`
    )
  }
  const stream = new Blob([data])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'))
  return await new Response(stream).arrayBuffer()
}

/**
 * Downloads `url` and returns its bytes. No-op replacement is at the call site
 * when `fetch` is missing, which keeps the legacy whole-font path usable.
 */
export async function fetchBytes(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url} (${response.status})`)
  }
  return await response.arrayBuffer()
}
