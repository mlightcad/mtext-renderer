import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DefaultFontLoader } from '../../src/font/defaultFontLoader'
import { FontManager } from '../../src/font/fontManager'
import { MeshFont } from '../../src/font/meshFont'
import { buildSlicedFixture, gzip } from '../helpers/slicedFontFixture'

const BASE = 'https://fonts.test/fonts/'

type Body = ArrayBuffer | string

/** Serves the given URLs through the global `fetch`; everything else is 404. */
function stubFetch(routes: Record<string, Body>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const body = routes[String(input)]
    if (body === undefined) {
      return new Response(null, { status: 404 })
    }
    return new Response(body, { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function catalog(extra: Record<string, unknown>): Body {
  return JSON.stringify([
    { file: 'fixture.woff', name: ['fixture'], type: 'mesh', ...extra }
  ])
}

describe('FontManager sliced faces', () => {
  beforeEach(() => {
    const manager = FontManager.instance
    manager.release()
    manager.enableFontCache = false
    manager.enableSlicedFonts = true
    manager.slicedFontStats = {
      manifestRequests: 0,
      manifestBytes: 0,
      sliceRequests: 0,
      sliceBytes: 0,
      sliceCacheHits: 0,
      sliceFailures: 0
    }
    manager.setFontLoader(new DefaultFontLoader())
    manager.baseUrl = BASE
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    const manager = FontManager.instance
    manager.release()
    manager.enableSlicedFonts = true
  })

  it('loads the manifest, warms the Latin slice, and fetches glyph slices on demand', async () => {
    const fixture = await buildSlicedFixture()
    stubFetch({
      [`${BASE}fonts.json`]: catalog({
        sliced: {
          version: 1,
          id: 'testbuild',
          manifest: 'fixture/manifest.bin.gz',
          slices: 'fixture/s{nn}.ttf.gz',
          count: 2
        }
      }),
      [`${BASE}fixture/manifest.bin.gz`]: await gzip(fixture.manifest),
      [`${BASE}fixture/s00.ttf.gz`]: await gzip(fixture.slices[0]),
      [`${BASE}fixture/s01.ttf.gz`]: await gzip(fixture.slices[1])
    })

    const manager = FontManager.instance
    const sliceEvents: { slice: number; drawnWhilePending: boolean }[] = []
    manager.events.sliceLoaded.addEventListener(event => {
      sliceEvents.push({
        slice: event.slice,
        drawnWhilePending: event.drawnWhilePending
      })
    })

    const statuses = await manager.loadFontsByNames(['fixture'])
    expect(statuses[0].status).toBe('Success')
    expect(manager.isFontLoaded('fixture')).toBe(true)

    const font = manager.getFontByName('fixture') as MeshFont
    expect(font).toBeInstanceOf(MeshFont)
    expect(font.hasSlicedGlyphs).toBe(true)
    expect(font.hasChar('中')).toBe(true)
    expect(font.isGlyphResident('A')).toBe(true)
    expect(font.isGlyphResident('中')).toBe(false)

    // The manifest plus the warmed Latin slice only; ideographs wait for text.
    expect(manager.slicedFontStats.manifestRequests).toBe(1)
    expect(manager.slicedFontStats.sliceRequests).toBe(1)

    // A draw lays out the ideograph from the manifest, then the slice fills it.
    const shape = font.getCharShape('中', 10)!
    expect(shape.width).toBeGreaterThan(0)
    await manager.requestGlyphs('中文', ['fixture'])
    expect(font.isGlyphResident('中')).toBe(true)
    expect(manager.slicedFontStats.sliceRequests).toBe(2)
    expect(sliceEvents).toContainEqual({ slice: 1, drawnWhilePending: true })

    // A later event tells hosts that redraw on late fonts to rebuild text.
    let redraws = 0
    manager.events.fontLoaded.addEventListener(() => redraws++)
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(redraws).toBeGreaterThan(0)
  })

  it('falls back to the whole font program when no manifest is available', async () => {
    const fixture = await buildSlicedFixture()
    stubFetch({
      [`${BASE}fonts.json`]: catalog({
        sliced: {
          version: 1,
          id: 'testbuild',
          manifest: 'fixture/manifest.bin.gz',
          slices: 'fixture/s{nn}.ttf.gz',
          count: 2
        }
      })
    })
    // THREE.FileLoader cannot run under Node; serve the legacy program directly.
    ;(
      FontManager.instance as unknown as {
        loader: { loadAsync(url: string): Promise<ArrayBuffer> }
      }
    ).loader = { loadAsync: async () => fixture.fullBytes }

    const statuses = await FontManager.instance.loadFontsByNames(['fixture'])
    expect(statuses[0].status).toBe('Success')

    const font = FontManager.instance.getFontByName('fixture') as MeshFont
    expect(font).toBeInstanceOf(MeshFont)
    expect(font.hasSlicedGlyphs).toBe(false)
    expect(font.hasChar('中')).toBe(true)
    expect(font.getCharShape('中', 10)!.width).toBeGreaterThan(0)
  })

  it('keeps loading whole fonts when sliced loading is disabled', async () => {
    const fixture = await buildSlicedFixture()
    stubFetch({
      [`${BASE}fonts.json`]: catalog({
        sliced: {
          version: 1,
          id: 'testbuild',
          manifest: 'fixture/manifest.bin.gz',
          slices: 'fixture/s{nn}.ttf.gz',
          count: 2
        }
      })
    })
    ;(
      FontManager.instance as unknown as {
        loader: { loadAsync(url: string): Promise<ArrayBuffer> }
      }
    ).loader = { loadAsync: async () => fixture.fullBytes }
    FontManager.instance.enableSlicedFonts = false

    await FontManager.instance.loadFontsByNames(['fixture'])
    const font = FontManager.instance.getFontByName('fixture') as MeshFont
    expect(font.hasSlicedGlyphs).toBe(false)
    expect(FontManager.instance.slicedFontStats.manifestRequests).toBe(0)
  })
})
