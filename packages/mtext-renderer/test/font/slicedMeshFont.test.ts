import { describe, expect, it } from 'vitest'

import {
  decompressGzip,
  formatSlicePath,
  isGzipPayload,
  parseSlicedFontManifest
} from '../../src/font/fontSlices'
import { MeshFont } from '../../src/font/meshFont'
import { MESH_GLYPH_CACHE_SIZE } from '../../src/font/meshGlyphGeometry'
import {
  buildSlicedFixture,
  gzip,
  SlicedFixture,
  writeManifest
} from '../helpers/slicedFontFixture'

const SIZE = 10

function slicedWithSlices(fixture: SlicedFixture): MeshFont {
  return fixture.createSliced(async index => fixture.slices[index])
}

describe('sliced mesh font manifest', () => {
  it('carries the same metrics as the whole font program', async () => {
    const fixture = await buildSlicedFixture()
    const sliced = slicedWithSlices(fixture)
    const { full } = fixture

    expect(sliced.data.resolution).toBe(full.data.resolution)
    expect(sliced.data.ascender).toBe(full.data.ascender)
    expect(sliced.data.descender).toBe(full.data.descender)
    expect(sliced.data.underlinePosition).toBe(full.data.underlinePosition)
    expect(sliced.data.underlineThickness).toBe(full.data.underlineThickness)
    expect(sliced.data.boundingBox).toEqual(full.data.boundingBox)
    expect(sliced.getScaleFactor()).toBeCloseTo(full.getScaleFactor(), 6)

    for (const char of [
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
    ]) {
      // Whole-program fonts load glyph tokens lazily; lay out first so the
      // reference metrics exist.
      full.getCharShape(char, SIZE)
      expect(sliced.hasChar(char)).toBe(full.hasChar(char))
      expect(sliced.getAdvanceWidth(char)).toBe(full.getAdvanceWidth(char))
    }
  })

  it('lays out a CJK string exactly like the whole font', async () => {
    const fixture = await buildSlicedFixture()
    const sliced = slicedWithSlices(fixture)
    const { full } = fixture
    const text = '中文测试A0~'

    const slicedWidths = [...text].map(
      char => sliced.getCharShape(char, SIZE)!.width
    )
    const fullWidths = [...text].map(
      char => full.getCharShape(char, SIZE)!.width
    )
    expect(slicedWidths).toEqual(fullWidths)
    expect(slicedWidths.reduce((sum, width) => sum + width, 0)).toBeGreaterThan(
      0
    )

    // Layout metrics of every glyph match the whole font. Slices resolve
    // asynchronously; await them before checking the outlines are resident.
    await sliced.requestGlyphs(text)
    for (const char of text) {
      expect(sliced.isGlyphResident(char)).toBe(true)
      expect(sliced.data.glyphs[char]?.ha).toBe(full.data.glyphs[char]?.ha)
      expect(sliced.data.glyphs[char]?.x_min).toBe(
        full.data.glyphs[char]?.x_min
      )
      expect(sliced.data.glyphs[char]?.x_max).toBe(
        full.data.glyphs[char]?.x_max
      )
    }
  })

  it('rejects payloads that are not a v1 manifest', () => {
    expect(() => parseSlicedFontManifest(new ArrayBuffer(8))).toThrow(
      /too short/
    )

    // Header claims one range (8 bytes) but the payload holds none.
    const truncated = new ArrayBuffer(38)
    const truncatedView = new DataView(truncated)
    truncatedView.setUint32(0, 0x4d464c4d, true)
    truncatedView.setUint16(4, 1, true)
    truncatedView.setUint32(32, 1, true)
    expect(() => parseSlicedFontManifest(truncated)).toThrow(/does not match/)

    const badMagic = new ArrayBuffer(38)
    new DataView(badMagic).setUint16(4, 1, true)
    expect(() => parseSlicedFontManifest(badMagic)).toThrow(/bad magic/)

    const badVersion = new ArrayBuffer(38)
    new DataView(badVersion).setUint32(0, 0x4d464c4d, true)
    new DataView(badVersion).setUint16(4, 2, true)
    expect(() => parseSlicedFontManifest(badVersion)).toThrow(
      /Unsupported sliced font manifest version/
    )
  })

  it('reads int columns that start at an odd offset', () => {
    // 38-byte header + 4-byte family name + one range (8) + one slice byte
    // puts the advance column at offset 51, which is odd.
    const parsed = parseSlicedFontManifest(
      writeManifest(
        [{ code: 0x41, slice: 0, advance: 500, xMin: -2, xMax: 480 }],
        {
          unitsPerEm: 1000,
          ascender: 800,
          descender: -200,
          underlinePosition: -100,
          underlineThickness: 50,
          boundingBox: { xMin: -10, yMin: -200, xMax: 900, yMax: 900 },
          capHeight: 700,
          sliceCount: 1,
          familyName: 'Odd4'
        }
      )
    )
    expect(parsed.familyName).toBe('Odd4')
    expect(parsed.advanceOf(0x41)).toBe(500)
    expect(parsed.sliceFor(0x41)).toBe(0)
    expect(parsed.has(0x42)).toBe(false)
  })
})

describe('sliced mesh font glyph loading', () => {
  it('keeps layout on a missing slice, then fills the outline once it arrives', async () => {
    const fixture = await buildSlicedFixture()
    const { full } = fixture
    let resolveSlice: (bytes: ArrayBuffer | undefined) => void = () => undefined
    const pendingSlice = new Promise<ArrayBuffer | undefined>(resolve => {
      resolveSlice = resolve
    })
    const sliced = fixture.createSliced(index =>
      index === 1 ? pendingSlice : Promise.resolve(fixture.slices[index])
    )

    const loaded = [] as { slice: number; drawnWhilePending: boolean }[]
    sliced.onGlyphsLoaded = (_font, slice, drawnWhilePending) => {
      loaded.push({ slice, drawnWhilePending })
    }

    const pending = sliced.getCharShape('中', SIZE)!
    const reference = full.getCharShape('中', SIZE)!
    // Layout is complete before the outline: the manifest holds the advance.
    expect(pending.width).toBe(reference.width)
    expect(pending.isFound).toBe(true)
    expect(sliced.isGlyphResident('中')).toBe(false)

    const emptyGeometry = pending.toGeometry()
    expect(emptyGeometry.getAttribute('position')).toBeUndefined()
    expect(
      sliced.cache.hasGeometry('中'.codePointAt(0)!, MESH_GLYPH_CACHE_SIZE)
    ).toBe(false)

    const wait = sliced.requestGlyphs('中文')!
    resolveSlice(fixture.slices[1])
    await wait

    expect(sliced.isGlyphResident('中')).toBe(true)
    expect(sliced.isGlyphResident('文')).toBe(true)
    expect(loaded).toEqual([{ slice: 1, drawnWhilePending: true }])

    const geometry = sliced.getCharShape('中', SIZE)!.toGeometry()
    expect(geometry.getAttribute('position')!.count).toBeGreaterThan(0)
    // The outline token now comes from the slice, not the placeholder.
    expect(sliced.data.glyphs['中']?.o).not.toBe('')
  })

  it('treats a failed slice as settled instead of retrying every draw', async () => {
    const fixture = await buildSlicedFixture()
    let calls = 0
    const sliced = fixture.createSliced(async index => {
      if (index === 1) {
        calls++
        return undefined
      }
      return fixture.slices[index]
    })

    sliced.getCharShape('中', SIZE)
    await sliced.requestGlyphs('中文')
    expect(calls).toBe(1)
    expect(sliced.isGlyphResident('中')).toBe(false)

    // Further draws and requests must not re-fetch a slice that failed.
    sliced.getCharShape('中', SIZE)
    expect(sliced.requestGlyphs('中文')).toBeUndefined()
    await Promise.resolve()
    expect(calls).toBe(1)
  })

  it('requestGlyphs resolves nothing once every glyph is resident', async () => {
    const fixture = await buildSlicedFixture()
    const sliced = slicedWithSlices(fixture)

    const first = sliced.requestGlyphs('中文A~')!
    await first
    expect(sliced.requestGlyphs('中文A~')).toBeUndefined()
    // Characters the manifest does not cover cost nothing and never wait.
    expect(sliced.requestGlyphs('\u{20000}')).toBeUndefined()
  })
})

describe('gzip slice transport', () => {
  it('round-trips a gzipped slice and leaves plain payloads alone', async () => {
    const fixture = await buildSlicedFixture()
    const compressed = await gzip(fixture.slices[0])
    expect(isGzipPayload(compressed)).toBe(true)

    const inflated = await decompressGzip(compressed, 'slice')
    expect(new Uint8Array(inflated)).toEqual(new Uint8Array(fixture.slices[0]))

    const plain = await decompressGzip(fixture.slices[0], 'slice')
    expect(new Uint8Array(plain)).toEqual(new Uint8Array(fixture.slices[0]))
  })

  it('formats slice paths with both template placeholders', () => {
    expect(formatSlicePath('simsun/s{nn}.ttf.gz', 7)).toBe('simsun/s07.ttf.gz')
    expect(formatSlicePath('simsun/s{nn}.ttf.gz', 123)).toBe(
      'simsun/s123.ttf.gz'
    )
    expect(formatSlicePath('face/s{index}.ttf.gz', 7)).toBe('face/s7.ttf.gz')
  })
})
