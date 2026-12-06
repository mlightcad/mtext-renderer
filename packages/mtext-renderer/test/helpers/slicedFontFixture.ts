import { Font as OpenTypeFont, parse } from 'opentype.js'

import { FontData } from '../../src/font/font'
import { parseSlicedFontManifest } from '../../src/font/fontSlices'
import { MeshFont, SlicedMeshFontData } from '../../src/font/meshFont'
import { loadBenchmarkFontBuffer } from '../perf/helpers/loadBenchmarkFont'

/** Real face used to build sliced fixtures (SimSun, 256 upem); CDN-cached. */
const FIXTURE_FONT_FILE = 'simsun.woff'

/** Characters of the fixture, in slice order: Latin first, ideographs second. */
export const FIXTURE_CHARS = [
  '?',
  'A',
  'B',
  '0',
  '~',
  '中',
  '文',
  '测',
  '试',
  '页'
]

/** Number of fixture characters in slice 0 (the rest are in slice 1). */
export const FIXTURE_ASCII_SLICE_SIZE = 5

/** Manifest layout version the parser expects. */
const MANIFEST_VERSION = 1

export interface SlicedFixture {
  /** Whole-program font, the layout reference. */
  full: MeshFont
  /** Raw font program bytes of {@link full}. */
  fullBytes: ArrayBuffer
  /** Gunzipped manifest, as the slicer writes it. */
  manifest: ArrayBuffer
  /** Gunzipped slices by index. */
  slices: ArrayBuffer[]
  /** Culture-invariant metrics shared by both backings. */
  metrics: {
    unitsPerEm: number
    ascender: number
    descender: number
    underlinePosition: number
    underlineThickness: number
    boundingBox: { xMin: number; xMax: number; yMin: number; yMax: number }
    capHeight: number
  }
  /** Opens a sliced font whose slices come from `loadSlice`. */
  createSliced(
    loadSlice: (index: number) => Promise<ArrayBuffer | undefined>
  ): MeshFont
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

/**
 * Serializes a manifest in the v1 format described in `fontSlices.ts`.
 * Mirrors the slicer so fixtures do not need the Python toolchain.
 */
export function writeManifest(
  entries: {
    code: number
    slice: number
    advance: number
    xMin: number
    xMax: number
  }[],
  header: {
    unitsPerEm: number
    ascender: number
    descender: number
    underlinePosition: number
    underlineThickness: number
    boundingBox: { xMin: number; xMax: number; yMin: number; yMax: number }
    capHeight: number
    sliceCount: number
    familyName: string
  }
): ArrayBuffer {
  const sorted = [...entries].sort((a, b) => a.code - b.code)
  const ranges: [number, number][] = []
  for (const entry of sorted) {
    const last = ranges[ranges.length - 1]
    if (last && last[0] + last[1] === entry.code) {
      last[1]++
    } else {
      ranges.push([entry.code, 1])
    }
  }

  const name = new TextEncoder().encode(header.familyName)
  const count = sorted.length
  const size = 38 + name.byteLength + ranges.length * 8 + count * 7
  const buffer = new ArrayBuffer(size)
  const view = new DataView(buffer)
  view.setUint32(0, 0x4d464c4d, true)
  view.setUint16(4, MANIFEST_VERSION, true)
  view.setUint16(6, header.unitsPerEm, true)
  view.setInt16(8, header.ascender, true)
  view.setInt16(10, header.descender, true)
  view.setInt16(12, header.underlinePosition, true)
  view.setInt16(14, header.underlineThickness, true)
  view.setInt16(16, header.boundingBox.xMin, true)
  view.setInt16(18, header.boundingBox.yMin, true)
  view.setInt16(20, header.boundingBox.xMax, true)
  view.setInt16(22, header.boundingBox.yMax, true)
  view.setInt16(24, header.capHeight, true)
  view.setUint16(26, header.sliceCount, true)
  view.setUint32(28, count, true)
  view.setUint32(32, ranges.length, true)
  view.setUint16(36, name.byteLength, true)
  new Uint8Array(buffer, 38, name.byteLength).set(name)

  let offset = 38 + name.byteLength
  for (const [first, length] of ranges) {
    view.setUint32(offset, first, true)
    view.setUint32(offset + 4, length, true)
    offset += 8
  }
  for (const entry of sorted) {
    new Uint8Array(buffer, offset++, 1)[0] = entry.slice
  }
  for (const entry of sorted) {
    view.setUint16(offset, entry.advance, true)
    offset += 2
  }
  for (const entry of sorted) {
    view.setInt16(offset, entry.xMin, true)
    offset += 2
  }
  for (const entry of sorted) {
    view.setInt16(offset, entry.xMax, true)
    offset += 2
  }
  return buffer
}

/** Builds a TrueType program holding only `glyphs` (plus `.notdef`). */
function buildSliceProgram(
  source: OpenTypeFont,
  glyphs: ReturnType<OpenTypeFont['charToGlyph']>[]
): ArrayBuffer {
  const font = new OpenTypeFont({
    familyName: 'SlicedFixture',
    styleName: 'Regular',
    unitsPerEm: source.unitsPerEm,
    ascender: source.ascender,
    descender: source.descender,
    // Index 0 is the required .notdef glyph.
    glyphs: [source.glyphs.glyphs[0], ...glyphs]
  } as never)
  return toArrayBuffer(new Uint8Array(font.toArrayBuffer()))
}

/**
 * Builds a whole-program font and its sliced twin from SimSun: same outlines,
 * a hand-written manifest and two gzipped slices. Downloads into `.font-cache`
 * on first use so CI does not need a committed binary.
 */
export async function buildSlicedFixture(): Promise<SlicedFixture> {
  const fullBytes = await loadBenchmarkFontBuffer(FIXTURE_FONT_FILE)
  const source = parse(fullBytes)

  const glyphs = FIXTURE_CHARS.map(char => source.charToGlyph(char))
  const metrics = {
    unitsPerEm: source.unitsPerEm,
    ascender: Math.round(source.ascender),
    descender: Math.round(source.descender),
    underlinePosition: source.tables.post.underlinePosition,
    underlineThickness: source.tables.post.underlineThickness,
    boundingBox: {
      xMin: source.tables.head.xMin,
      xMax: source.tables.head.xMax,
      yMin: source.tables.head.yMin,
      yMax: source.tables.head.yMax
    },
    capHeight: Math.round(source.charToGlyph('A').yMax ?? 0)
  }

  const entries = FIXTURE_CHARS.map((char, index) => {
    const glyph = glyphs[index]
    return {
      code: char.codePointAt(0)!,
      slice: index < FIXTURE_ASCII_SLICE_SIZE ? 0 : 1,
      advance: Math.round(glyph.advanceWidth ?? 0),
      xMin: Math.round(glyph.xMin ?? 0),
      xMax: Math.round(glyph.xMax ?? 0)
    }
  })

  const manifest = writeManifest(entries, {
    ...metrics,
    sliceCount: 2,
    familyName: source.getEnglishName('fullName')
  })

  const slices = [
    buildSliceProgram(source, glyphs.slice(0, FIXTURE_ASCII_SLICE_SIZE)),
    buildSliceProgram(source, glyphs.slice(FIXTURE_ASCII_SLICE_SIZE))
  ]

  const full = new MeshFont({
    name: 'fixture',
    alias: ['fixture'],
    type: 'mesh',
    data: fullBytes
  })

  return {
    full,
    fullBytes,
    manifest,
    slices,
    metrics,
    createSliced(loadSlice) {
      const payload: SlicedMeshFontData = {
        manifest: parseSlicedFontManifest(manifest),
        manifestBytes: manifest.byteLength,
        loadSlice
      }
      const fontData: FontData = {
        name: 'fixture',
        alias: ['fixture'],
        type: 'mesh',
        data: payload
      }
      return new MeshFont(fontData)
    }
  }
}

/** Gzips bytes the way the slicer ships them. */
export async function gzip(bytes: ArrayBuffer): Promise<ArrayBuffer> {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream('gzip'))
  return await new Response(stream).arrayBuffer()
}
