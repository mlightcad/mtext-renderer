import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/cache', () => ({
  FontCacheManager: {
    instance: {
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      getAll: vi.fn().mockResolvedValue([]),
      find: vi.fn().mockResolvedValue(undefined),
      has: vi.fn().mockResolvedValue(false),
      getSlice: vi.fn().mockResolvedValue(undefined),
      setSlice: vi.fn().mockResolvedValue(undefined),
      deleteFontSlices: vi.fn().mockResolvedValue(undefined)
    },
    sliceKey: (fontName: string, buildId: string, index: number) =>
      `${fontName}:${buildId}:${index}`
  }
}))

vi.mock('../../src/font/fontFactory', () => ({
  FontFactory: {
    instance: {
      createFont: vi.fn()
    }
  }
}))

import { FontManager } from '../../src/font/fontManager'
import {
  DEFAULT_FONTS_PRESETS,
  SYMBOL_FONTS_PRESETS
} from '../../src/font/defaultFontsPresets'
import { FontCacheManager } from '../../src/cache'
import { FontFactory } from '../../src/font/fontFactory'
import { FontInfo, FontLoader, FontLoadStatus } from '../../src/font/fontLoader'

function createFontLoader(baseUrl: string): FontLoader {
  let currentBaseUrl = baseUrl
  return {
    load: vi.fn<FontLoader['load']>().mockResolvedValue([] as FontLoadStatus[]),
    getAvailableFonts: vi
      .fn<FontLoader['getAvailableFonts']>()
      .mockResolvedValue([] as FontInfo[]),
    get baseUrl() {
      return currentBaseUrl
    },
    set baseUrl(value: string) {
      currentBaseUrl = value
    }
  }
}

function createFakeFont(overrides: Record<string, unknown> = {}) {
  return {
    names: new Set<string>(),
    type: 'shx',
    unsupportedChars: { '?': 1 },
    hasChar: vi.fn().mockReturnValue(false),
    getCharShape: vi.fn(),
    getCodeShape: vi.fn(),
    getScaleFactor: vi.fn().mockReturnValue(1),
    getNotFoundTextShape: vi.fn(),
    dispose: vi.fn(),
    estimateMemoryUsage: vi.fn().mockReturnValue({
      names: [],
      type: 'shx',
      sourceByteLength: 0,
      parsedFontEstimatedBytes: 0,
      charGeometryCache: { entries: 0, maxEntries: 4096, estimatedBytes: 0 },
      estimatedBytes: 0
    }),
    ...overrides
  }
}

describe('FontManager', () => {
  beforeEach(() => {
    const manager = FontManager.instance as any
    manager.release()
    manager.fontMapping = {}
    manager.missedFonts = {}
    manager.unsupportedChars = {}
    manager.fileNames = []
    manager.enableFontCache = true
    manager.defaultFonts = new Set(['simkai'])
    manager.symbolFonts = new Set(['amgdt'])
  })

  afterEach(() => {
    FontManager.instance.release()
    vi.clearAllMocks()
  })

  it('delegates baseUrl get and set to the configured font loader', () => {
    const loader = createFontLoader('https://old.example.com/fonts/')
    const manager = FontManager.instance

    manager.setFontLoader(loader)
    manager.baseUrl = 'https://new.example.com/fonts/'

    expect(manager.baseUrl).toBe('https://new.example.com/fonts/')
    expect(loader.baseUrl).toBe('https://new.example.com/fonts/')
  })

  it('gets available fonts through the configured font loader', async () => {
    const fonts: FontInfo[] = [
      {
        name: ['TestFont'],
        file: 'test.shx',
        type: 'shx',
        url: 'https://cdn.example.com/fonts/test.shx'
      }
    ]
    const loader = createFontLoader('https://cdn.example.com/fonts/')
    vi.mocked(loader.getAvailableFonts).mockResolvedValue(fonts)
    vi.mocked(FontCacheManager.instance.getAll).mockResolvedValue([])
    const manager = FontManager.instance

    manager.setFontLoader(loader)
    const result = await manager.getAvailableFonts()

    expect(loader.getAvailableFonts).toHaveBeenCalledOnce()
    expect(result).toEqual([
      {
        name: ['TestFont'],
        file: 'test.shx',
        type: 'shx',
        url: 'https://cdn.example.com/fonts/test.shx',
        source: 'remote'
      }
    ])
  })

  it('merges cache-only fonts into the available font list', async () => {
    const loader = createFontLoader('https://cdn.example.com/fonts/')
    vi.mocked(loader.getAvailableFonts).mockResolvedValue([
      {
        name: ['Romans'],
        file: 'romans.shx',
        type: 'shx',
        url: 'https://cdn.example.com/fonts/romans.shx'
      }
    ])
    vi.mocked(FontCacheManager.instance.getAll).mockResolvedValue([
      {
        name: 'customfont',
        alias: ['customfont', 'MyCustom'],
        type: 'shx',
        data: new ArrayBuffer(4)
      },
      {
        name: 'romans',
        alias: ['Romans'],
        type: 'shx',
        data: new ArrayBuffer(4)
      }
    ])
    FontManager.instance.setFontLoader(loader)

    const result = await FontManager.instance.getAvailableFonts()

    expect(result).toEqual([
      {
        name: ['customfont', 'MyCustom'],
        file: 'customfont.shx',
        type: 'shx',
        url: '',
        source: 'cache'
      },
      {
        name: ['Romans'],
        file: 'romans.shx',
        type: 'shx',
        url: 'https://cdn.example.com/fonts/romans.shx',
        source: 'remote'
      }
    ])
  })

  it('loads fonts by names through the configured font loader', async () => {
    const loader = createFontLoader('https://cdn.example.com/fonts/')
    vi.mocked(loader.load).mockResolvedValue([
      {
        fontName: 'simkai',
        url: 'https://cdn.example.com/fonts/simkai.shx',
        status: 'Success'
      }
    ])
    const manager = FontManager.instance
    manager.setFontLoader(loader)

    const result = await manager.loadDefaultFont()

    expect(loader.load).toHaveBeenCalledWith(['simkai', 'amgdt'])
    expect(result).toEqual([
      {
        fontName: 'simkai',
        url: 'https://cdn.example.com/fonts/simkai.shx',
        status: 'Success'
      }
    ])
  })

  it('finds mapped replacement fonts when the requested font is missing', () => {
    const manager = FontManager.instance as any
    manager.loadedFontMap.set('replacement', createFakeFont())
    FontManager.instance.setFontMapping({ Missing: 'replacement' })
    const listener = vi.fn()
    FontManager.instance.events.fontNotFound.addEventListener(listener)

    expect(FontManager.instance.findAndReplaceFont('Missing')).toBe(
      'replacement'
    )
    expect(FontManager.instance.missedFonts).toEqual({ Missing: 1 })
    expect(listener).toHaveBeenCalledWith({ fontName: 'Missing', count: 1 })

    expect(FontManager.instance.findAndReplaceFont('Unknown')).toBe('simkai')
    expect(FontManager.instance.missedFonts.Unknown).toBe(1)
    expect(listener).toHaveBeenCalledWith({ fontName: 'Unknown', count: 1 })

    FontManager.instance.events.fontNotFound.removeEventListener(listener)
  })

  it('replaces a missing .shx face with SHX defaults before mesh', () => {
    const manager = FontManager.instance as any
    const simsun = createFakeFont({ type: 'mesh' })
    const hztxt = createFakeFont({
      type: 'shx',
      data: { header: { fontType: 'bigfont' } }
    })
    manager.defaultFonts = new Set(['simsun', 'hztxt'])
    manager.loadedFontMap.set('simsun', simsun)
    manager.loadedFontMap.set('hztxt', hztxt)

    // Same drawing pattern as hz5 / txt8.shx: SHX style face missing from CDN.
    expect(FontManager.instance.findAndReplaceFont('txt8.shx')).toBe('hztxt')
    // data-model strips the extension; Big Font on the style is the SHX hint.
    expect(
      FontManager.instance.findAndReplaceFont('txt8', { hasBigFont: true })
    ).toBe('hztxt')
    // Bare Chinese style names stay on mesh for Latin metrics.
    expect(FontManager.instance.findAndReplaceFont('标准')).toBe('simsun')
    // Explicit mesh request stays on mesh.
    expect(FontManager.instance.findAndReplaceFont('arial.ttf')).toBe('simsun')
    // Extension / catalog inference wins over a style Big Font flag.
    expect(
      FontManager.instance.findAndReplaceFont('arial.ttf', {
        hasBigFont: true
      })
    ).toBe('simsun')
    // Bare TrueType family names (e.g. `\fYouYuan|b0|i0|c134|p49;`) must stay
    // on mesh even when the text style carries a Big Font — otherwise the
    // hasBigFont SHX hint picks hztxt and the run looks like a different face.
    expect(
      FontManager.instance.findAndReplaceFont('YouYuan', {
        preferredType: 'mesh',
        hasBigFont: true
      })
    ).toBe('simsun')
    // Without the mesh preference, hasBigFont still forces SHX (legacy style
    // primary faces such as extension-stripped `txt8`).
    expect(
      FontManager.instance.findAndReplaceFont('YouYuan', {
        hasBigFont: true
      })
    ).toBe('hztxt')
  })

  it('finds fonts by name, strips common font extensions, and records misses', () => {
    const manager = FontManager.instance as any
    const listener = vi.fn()
    const font = createFakeFont()
    manager.loadedFontMap.set('arial', font)
    FontManager.instance.events.fontNotFound.addEventListener(listener)

    expect(FontManager.instance.getFontByName('arial.shx')).toBe(font)
    expect(FontManager.instance.getFontByName('missing.ttf')).toBeUndefined()

    expect(FontManager.instance.missedFonts).toEqual({ missing: 1 })
    expect(listener).toHaveBeenCalledWith({ fontName: 'missing', count: 1 })
    FontManager.instance.events.fontNotFound.removeEventListener(listener)
  })

  it('replaceMissedFonts drops already-loaded faces and clearMissedFonts empties the map', () => {
    const manager = FontManager.instance as any
    manager.loadedFontMap.set('arial', createFakeFont())
    FontManager.instance.missedFonts = { arial: 2, missing: 3 }

    FontManager.instance.replaceMissedFonts({ arial: 2, missing: 3, other: 1 })
    expect(FontManager.instance.missedFonts).toEqual({ missing: 3, other: 1 })

    FontManager.instance.clearMissedFonts()
    expect(FontManager.instance.missedFonts).toEqual({})
  })

  it('applyRemoteFontLoaded clears missedFonts case-insensitively', () => {
    FontManager.instance.missedFonts = { HZTXT: 1, Other: 2 }
    FontManager.instance.applyRemoteFontLoaded('hztxt')
    expect(FontManager.instance.missedFonts).toEqual({ Other: 2 })
  })

  it('does not fall back when the requested font lacks a glyph', () => {
    const manager = FontManager.instance as any
    const primary = createFakeFont({
      hasChar: vi.fn().mockReturnValue(false),
      getCharShape: vi.fn()
    })
    const fallback = createFakeFont({
      hasChar: vi.fn((char: string) => char === '中'),
      getCharShape: vi.fn().mockReturnValue({ width: 1 })
    })
    manager.defaultFonts = new Set(['fallback'])
    manager.loadedFontMap.set('primary', primary)
    manager.loadedFontMap.set('fallback', fallback)

    expect(
      FontManager.instance.getCharShape('中', 'primary', 12)
    ).toBeUndefined()
    expect(primary.getCharShape).toHaveBeenCalledWith('中', 12)
    expect(fallback.getCharShape).not.toHaveBeenCalled()
  })

  it('falls back through defaultFonts via getCharShapeFromDefaults', () => {
    const shape = { width: 1 }
    const manager = FontManager.instance as any
    const fallback = createFakeFont({
      hasChar: vi.fn((char: string) => char === '中'),
      getCharShape: vi.fn().mockReturnValue(shape)
    })
    manager.defaultFonts = new Set(['fallback'])
    manager.loadedFontMap.set('fallback', fallback)

    expect(FontManager.instance.getCharShapeFromDefaults('中', 12)).toBe(shape)
    expect(fallback.getCharShape).toHaveBeenCalledWith('中', 12)
  })

  it('prefers same-type defaultFonts before crossing to the other type', () => {
    const meshShape = { width: 1 }
    const shxShape = { width: 2 }
    const manager = FontManager.instance as any
    const simsun = createFakeFont({
      type: 'mesh',
      getCharShape: vi.fn().mockReturnValue(meshShape)
    })
    const hztxt = createFakeFont({
      type: 'shx',
      getCharShape: vi.fn().mockReturnValue(shxShape)
    })
    // modern-style order: mesh first in the list
    manager.defaultFonts = new Set(['simsun', 'hztxt'])
    manager.loadedFontMap.set('simsun', simsun)
    manager.loadedFontMap.set('hztxt', hztxt)

    expect(
      FontManager.instance.getCharShapeFromDefaults('中', 12, 'shx')
    ).toBe(shxShape)
    expect(hztxt.getCharShape).toHaveBeenCalledWith('中', 12)
    expect(simsun.getCharShape).not.toHaveBeenCalled()

    simsun.getCharShape.mockClear()
    hztxt.getCharShape.mockClear()

    expect(
      FontManager.instance.getCharShapeFromDefaults('中', 12, 'mesh')
    ).toBe(meshShape)
    expect(simsun.getCharShape).toHaveBeenCalledWith('中', 12)
    expect(hztxt.getCharShape).not.toHaveBeenCalled()
  })

  it('crosses font type when preferred-type defaults lack the glyph', () => {
    const meshShape = { width: 1 }
    const manager = FontManager.instance as any
    const simsun = createFakeFont({
      type: 'mesh',
      getCharShape: vi.fn().mockReturnValue(meshShape)
    })
    const hztxt = createFakeFont({
      type: 'shx',
      getCharShape: vi.fn().mockReturnValue(undefined)
    })
    manager.defaultFonts = new Set(['simsun', 'hztxt'])
    manager.loadedFontMap.set('simsun', simsun)
    manager.loadedFontMap.set('hztxt', hztxt)

    expect(
      FontManager.instance.getCharShapeFromDefaults('中', 12, 'shx')
    ).toBe(meshShape)
    expect(hztxt.getCharShape).toHaveBeenCalledWith('中', 12)
    expect(simsun.getCharShape).toHaveBeenCalledWith('中', 12)
  })

  it('skips default fonts that hasChar but cannot build a shape', () => {
    const shape = { width: 1 }
    const manager = FontManager.instance as any
    const falsePositive = createFakeFont({
      hasChar: vi.fn().mockReturnValue(true),
      getCharShape: vi.fn().mockReturnValue(undefined)
    })
    const fallback = createFakeFont({
      hasChar: vi.fn().mockReturnValue(false),
      getCharShape: vi.fn().mockReturnValue(shape)
    })
    manager.defaultFonts = new Set(['falsepositive', 'fallback'])
    manager.loadedFontMap.set('falsepositive', falsePositive)
    manager.loadedFontMap.set('fallback', fallback)

    expect(FontManager.instance.getCharShapeFromDefaults('中', 12)).toBe(shape)
    expect(falsePositive.getCharShape).toHaveBeenCalledWith('中', 12)
    expect(fallback.getCharShape).toHaveBeenCalledWith('中', 12)
  })

  it('prefers symbolFonts for AutoCAD control-code glyphs', () => {
    const meshShape = { width: 99 }
    const symbolShape = { width: 2.85 }
    const manager = FontManager.instance as any
    const mesh = createFakeFont({
      hasChar: vi.fn((char: string) => char === '°'),
      getCharShape: vi.fn().mockReturnValue(meshShape)
    })
    const symbol = createFakeFont({
      hasCode: vi.fn((code: number) => code === 0xb0),
      getCodeShape: vi.fn().mockReturnValue(symbolShape)
    })
    manager.defaultFonts = new Set(['simsun'])
    manager.symbolFonts = new Set(['amgdt'])
    manager.loadedFontMap.set('simsun', mesh)
    manager.loadedFontMap.set('amgdt', symbol)

    expect(FontManager.instance.getCharShapeFromDefaults('°', 10)).toBe(
      meshShape
    )
    expect(FontManager.instance.getCodeShapeFromSymbolFonts(0xb0, 10)).toBe(
      symbolShape
    )
    expect(mesh.getCharShape).toHaveBeenCalled()
    expect(symbol.getCodeShape).toHaveBeenCalledWith(0xb0, 10)
  })

  it('finds fonts by character without using getCharShape on a missing font name', () => {
    const manager = FontManager.instance as any
    const font = createFakeFont({
      hasChar: vi.fn((char: string) => char === 'A'),
      getCharShape: vi.fn().mockReturnValue({ width: 1 })
    })
    manager.loadedFontMap.set('fallback', font)

    expect(FontManager.instance.getFontByChar('A')).toBe(font)
    expect(
      FontManager.instance.getCharShape('A', 'missing', 12)
    ).toBeUndefined()
  })

  it('returns font metadata helpers from loaded fonts', () => {
    const notFoundShape = { width: 2 }
    const manager = FontManager.instance as any
    manager.loadedFontMap.set(
      'arial',
      createFakeFont({
        type: 'mesh',
        getScaleFactor: vi.fn().mockReturnValue(0.75),
        getNotFoundTextShape: vi.fn().mockReturnValue(notFoundShape)
      })
    )

    expect(FontManager.instance.isFontLoaded('Arial')).toBe(true)
    expect(FontManager.instance.getFontScaleFactor('arial')).toBe(0.75)
    expect(FontManager.instance.getFontType('arial')).toBe('mesh')
    expect(FontManager.instance.getNotFoundTextShape(12)).toBe(notFoundShape)
    expect(FontManager.instance.getUnsupportedChar()).toEqual({ '?': 1 })
  })

  it('releases all fonts or a single requested font', () => {
    const manager = FontManager.instance as any
    const arial = createFakeFont()
    const romans = createFakeFont()
    manager.loadedFontMap.set('arial', arial)
    manager.loadedFontMap.set('romans', romans)

    expect(FontManager.instance.release('arial')).toBe(true)
    expect(arial.dispose).toHaveBeenCalledOnce()
    expect(FontManager.instance.isFontLoaded('arial')).toBe(false)
    expect(FontManager.instance.release('missing')).toBe(false)
    expect(FontManager.instance.release()).toBe(true)
    expect(romans.dispose).toHaveBeenCalledOnce()
    expect(manager.loadedFontMap.size).toBe(0)
  })

  it('loads font files, creates fonts, caches them, and reports statuses', async () => {
    const manager = FontManager.instance as any
    const buffer = new ArrayBuffer(8)
    const font = createFakeFont()
    manager.loader = {
      loadAsync: vi.fn().mockResolvedValue(buffer)
    }
    vi.mocked(FontFactory.instance.createFont).mockReturnValue(font as any)

    const statuses = await FontManager.instance.loadFonts({
      name: ['RomanS', 'RomansAlt'],
      file: 'romans.shx',
      type: 'shx',
      url: 'https://cdn.example.com/fonts/romans.shx'
    })

    expect(manager.loader.loadAsync).toHaveBeenCalledWith(
      'https://cdn.example.com/fonts/romans.shx'
    )
    expect(FontFactory.instance.createFont).toHaveBeenCalledWith({
      name: 'romans',
      alias: ['RomanS', 'RomansAlt'],
      type: 'shx',
      encoding: undefined,
      data: buffer
    })
    expect(FontCacheManager.instance.set).toHaveBeenCalledWith('romans', {
      name: 'romans',
      alias: ['RomanS', 'RomansAlt'],
      type: 'shx',
      encoding: undefined,
      data: buffer
    })
    expect(font.names).toEqual(new Set(['RomanS', 'RomansAlt']))
    expect(FontManager.instance.isFontLoaded('romans')).toBe(true)
    expect(statuses).toEqual([
      {
        fontName: 'romans',
        url: 'https://cdn.example.com/fonts/romans.shx',
        status: 'Success'
      }
    ])
  })

  it('sets default and symbol fonts from a preset', () => {
    const manager = FontManager.instance

    manager.setDefaultFonts('r12r14')
    expect([...manager.defaultFonts]).toEqual([...DEFAULT_FONTS_PRESETS.r12r14])
    expect([...manager.symbolFonts]).toEqual([...SYMBOL_FONTS_PRESETS.r12r14])

    manager.setDefaultFonts('modern')
    expect([...manager.defaultFonts]).toEqual([...DEFAULT_FONTS_PRESETS.modern])
    expect([...manager.symbolFonts]).toEqual([...SYMBOL_FONTS_PRESETS.modern])
  })

  it('sets custom default fonts without changing symbol fonts', () => {
    const manager = FontManager.instance

    manager.setDefaultFonts('modern')
    manager.setDefaultFonts(['hztxt', 'simsun'])
    expect([...manager.defaultFonts]).toEqual(['hztxt', 'simsun'])
    expect([...manager.symbolFonts]).toEqual([...SYMBOL_FONTS_PRESETS.modern])

    manager.setDefaultFonts('simkai')
    expect([...manager.defaultFonts]).toEqual(['simkai'])

    manager.setSymbolFonts(['amgdt', 'gdt'])
    expect([...manager.symbolFonts]).toEqual(['amgdt', 'gdt'])
  })

  it('returns preset font names via getDefaultFontsPreset and getSymbolFontsPreset', () => {
    expect(FontManager.instance.getDefaultFontsPreset('cjk')).toEqual(
      DEFAULT_FONTS_PRESETS.cjk
    )
    expect(FontManager.instance.getSymbolFontsPreset('cjk')).toEqual(
      SYMBOL_FONTS_PRESETS.cjk
    )
    expect(FontManager.instance.getDefaultFontsPreset('chinese')).toEqual([
      'simsun',
      'gbcbig',
      'hztxt'
    ])
    expect(FontManager.instance.getDefaultFontsPreset('korean')).toEqual([
      'malgun',
      'whgtxt',
      'whgdtxt'
    ])
    expect(FontManager.instance.getDefaultFontsPreset('japanese')).toEqual([
      'msgothic',
      'extfont2',
      'extfont'
    ])
  })

  it('loads default and symbol fonts configured by preset', async () => {
    const loader = createFontLoader('https://cdn.example.com/fonts/')
    vi.mocked(loader.load).mockResolvedValue([])
    const manager = FontManager.instance
    manager.setFontLoader(loader)
    manager.setDefaultFonts('modern')

    await manager.loadDefaultFont()

    expect(loader.load).toHaveBeenCalledWith([
      'simsun',
      'hztxt',
      'simplex',
      'amgdt'
    ])
  })

  it('resolves fonts by alias names after loading', async () => {
    const manager = FontManager.instance as any
    const buffer = new ArrayBuffer(8)
    const shape = { width: 1 }
    const font = createFakeFont({
      names: new Set([
        'simfang',
        'FangSong_GB2312',
        '仿宋',
        '仿宋_GB2312',
        '华文仿宋'
      ]),
      type: 'mesh',
      hasChar: vi.fn().mockReturnValue(true),
      getCharShape: vi.fn().mockReturnValue(shape),
      getScaleFactor: vi.fn().mockReturnValue(0.8)
    })
    manager.loader = {
      loadAsync: vi.fn().mockResolvedValue(buffer)
    }
    vi.mocked(FontFactory.instance.createFont).mockReturnValue(font as any)

    await FontManager.instance.loadFonts({
      name: ['simfang', 'FangSong_GB2312', '仿宋', '仿宋_GB2312', '华文仿宋'],
      file: 'simfang.woff',
      type: 'mesh',
      url: 'https://cdn.example.com/fonts/simfang.woff'
    })

    expect(FontManager.instance.isFontLoaded('simfang')).toBe(true)
    expect(FontManager.instance.isFontLoaded('仿宋_GB2312')).toBe(true)
    expect(FontManager.instance.isFontLoaded('仿宋_gb2312')).toBe(true)
    expect(FontManager.instance.getFontByName('仿宋_GB2312')).toBe(font)
    expect(FontManager.instance.getFontByName('仿宋_gb2312')).toBe(font)
    expect(FontManager.instance.getFontScaleFactor('仿宋_GB2312')).toBe(0.8)
    expect(FontManager.instance.getFontType('华文仿宋')).toBe('mesh')
    expect(FontManager.instance.isFontLoaded('simfang.woff')).toBe(true)
    expect(FontManager.instance.getFontScaleFactor('simfang.woff')).toBe(0.8)
    expect(FontManager.instance.findAndReplaceFont('仿宋_gb2312')).toBe(
      '仿宋_gb2312'
    )
    expect(FontManager.instance.findAndReplaceFont('simfang.woff')).toBe(
      'simfang'
    )
    expect(FontManager.instance.getCharShape('仿', '仿宋_GB2312', 12)).toBe(
      shape
    )
  })

  it('releases a font and all of its alias entries', () => {
    const manager = FontManager.instance as any
    const font = createFakeFont({
      names: new Set(['simfang', '仿宋_GB2312'])
    })
    manager.loadedFontMap.set('simfang', font)
    manager.loadedFontMap.set('仿宋_gb2312', font)

    expect(FontManager.instance.release('仿宋_GB2312')).toBe(true)
    expect(FontManager.instance.isFontLoaded('simfang')).toBe(false)
    expect(FontManager.instance.isFontLoaded('仿宋_GB2312')).toBe(false)
    expect(manager.loadedFontMap.size).toBe(0)
  })

  it('adds cached fonts to the available font library after cacheFont succeeds', async () => {
    const cacheStore = new Map<
      string,
      {
        name: string
        alias?: string[]
        type: 'shx' | 'mesh'
        encoding?: string
        data: ArrayBuffer
      }
    >()
    vi.mocked(FontCacheManager.instance.set).mockImplementation(
      async (name, fontData) => {
        cacheStore.set(name, fontData)
      }
    )
    vi.mocked(FontCacheManager.instance.getAll).mockImplementation(async () => [
      ...cacheStore.values()
    ])

    const loader = createFontLoader('https://cdn.example.com/fonts/')
    vi.mocked(loader.getAvailableFonts).mockResolvedValue([
      {
        name: ['Romans'],
        file: 'romans.shx',
        type: 'shx',
        url: 'https://cdn.example.com/fonts/romans.shx'
      }
    ])
    FontManager.instance.setFontLoader(loader)

    const buffer = new ArrayBuffer(8)
    const font = createFakeFont({
      names: new Set(['customfont', 'CustomFont', 'MyCustom'])
    })
    vi.mocked(FontFactory.instance.createFont).mockReturnValue(font as any)

    const status = await FontManager.instance.cacheFont(
      buffer,
      'CustomFont.shx',
      ['MyCustom']
    )
    expect(status.status).toBe('Success')

    const available = await FontManager.instance.getAvailableFonts()

    expect(available).toEqual([
      {
        name: ['customfont', 'CustomFont', 'MyCustom'],
        file: 'customfont.shx',
        type: 'shx',
        url: '',
        encoding: undefined,
        source: 'cache'
      },
      {
        name: ['Romans'],
        file: 'romans.shx',
        type: 'shx',
        url: 'https://cdn.example.com/fonts/romans.shx',
        source: 'remote'
      }
    ])
  })

  it('caches uploaded SHX fonts and registers them for rendering', async () => {
    const manager = FontManager.instance as any
    const buffer = new ArrayBuffer(8)
    const font = createFakeFont({ names: new Set(['custom', 'CustomFont']) })
    vi.mocked(FontFactory.instance.createFont).mockReturnValue(font as any)

    const status = await FontManager.instance.cacheFont(
      buffer,
      'CustomFont.shx',
      ['MyCustom']
    )

    expect(FontFactory.instance.createFont).toHaveBeenCalledWith({
      name: 'customfont',
      alias: ['customfont', 'CustomFont', 'MyCustom'],
      type: 'shx',
      encoding: undefined,
      data: buffer
    })
    expect(FontCacheManager.instance.set).toHaveBeenCalledWith('customfont', {
      name: 'customfont',
      alias: ['customfont', 'CustomFont', 'MyCustom'],
      type: 'shx',
      encoding: undefined,
      data: buffer
    })
    expect(FontManager.instance.isFontLoaded('customfont')).toBe(true)
    expect(FontManager.instance.isFontLoaded('MyCustom')).toBe(true)
    expect(status).toEqual({
      fontName: 'customfont',
      url: '',
      status: 'Success'
    })
    expect(manager.fileNames).toEqual([])
  })

  it('caches uploaded TTF and WOFF fonts as mesh fonts', async () => {
    const buffer = new ArrayBuffer(8)
    const ttfFont = createFakeFont({
      names: new Set(['simkai']),
      type: 'mesh'
    })
    const woffFont = createFakeFont({
      names: new Set(['simfang']),
      type: 'mesh'
    })
    vi.mocked(FontFactory.instance.createFont)
      .mockReturnValueOnce(ttfFont as any)
      .mockReturnValueOnce(woffFont as any)

    const ttfStatus = await FontManager.instance.cacheFont(
      buffer,
      'simkai.ttf',
      ['楷体']
    )
    const woffStatus = await FontManager.instance.cacheFont(
      buffer,
      'simfang.woff'
    )

    expect(FontFactory.instance.createFont).toHaveBeenNthCalledWith(1, {
      name: 'simkai',
      alias: ['simkai', '楷体'],
      type: 'mesh',
      encoding: undefined,
      data: buffer
    })
    expect(FontFactory.instance.createFont).toHaveBeenNthCalledWith(2, {
      name: 'simfang',
      alias: ['simfang'],
      type: 'mesh',
      encoding: undefined,
      data: buffer
    })
    expect(FontManager.instance.isFontLoaded('simkai')).toBe(true)
    expect(FontManager.instance.isFontLoaded('楷体')).toBe(true)
    expect(FontManager.instance.isFontLoaded('simfang')).toBe(true)
    expect(ttfStatus.status).toBe('Success')
    expect(woffStatus.status).toBe('Success')
  })

  it('rejects unsupported uploaded font extensions', async () => {
    const status = await FontManager.instance.cacheFont(
      new ArrayBuffer(8),
      'custom.woff2'
    )

    expect(FontFactory.instance.createFont).not.toHaveBeenCalled()
    expect(status).toEqual({
      fontName: 'custom',
      url: '',
      status: 'FailedToLoad'
    })
  })

  it('loads fonts on demand from IndexedDB cache by name or alias', async () => {
    const manager = FontManager.instance as any
    const font = createFakeFont({ names: new Set(['customfont', 'MyCustom']) })
    const cachedFontData = {
      name: 'customfont',
      alias: ['customfont', 'MyCustom'],
      type: 'shx' as const,
      encoding: undefined,
      data: new ArrayBuffer(4)
    }
    vi.mocked(FontCacheManager.instance.find).mockResolvedValue(cachedFontData)
    vi.mocked(FontFactory.instance.createFont).mockReturnValue(font as any)

    const loaded = await FontManager.instance.loadFontFromCache('MyCustom.shx')

    expect(FontCacheManager.instance.find).toHaveBeenCalledWith('MyCustom.shx')
    expect(FontFactory.instance.createFont).toHaveBeenCalledWith(cachedFontData)
    expect(FontManager.instance.isFontLoaded('customfont')).toBe(true)
    expect(FontManager.instance.isFontLoaded('MyCustom')).toBe(true)
    expect(loaded).toBe(true)
  })

  it('skips IndexedDB lookup when font caching is disabled', async () => {
    FontManager.instance.enableFontCache = false

    const loaded = await FontManager.instance.loadFontFromCache('customfont')

    expect(FontCacheManager.instance.find).not.toHaveBeenCalled()
    expect(loaded).toBe(false)
  })

  it('does not repeat IndexedDB lookups for a confirmed cache miss', async () => {
    vi.mocked(FontCacheManager.instance.find).mockResolvedValue(undefined)

    expect(await FontManager.instance.loadFontFromCache('missing')).toBe(false)
    expect(await FontManager.instance.loadFontFromCache('missing.shx')).toBe(
      false
    )

    expect(FontCacheManager.instance.find).toHaveBeenCalledTimes(1)

    FontManager.instance.release()
    expect(await FontManager.instance.loadFontFromCache('missing')).toBe(false)
    expect(FontCacheManager.instance.find).toHaveBeenCalledTimes(2)
  })

  it('loads fonts from cache without requesting the font URL', async () => {
    const manager = FontManager.instance as any
    const font = createFakeFont({ names: new Set(['Romans']) })
    const cachedFontData = {
      name: 'romans',
      alias: ['Romans'],
      type: 'shx' as const,
      encoding: undefined,
      data: new ArrayBuffer(4)
    }
    manager.loader = {
      loadAsync: vi.fn()
    }
    vi.mocked(FontCacheManager.instance.get).mockResolvedValue(cachedFontData)
    vi.mocked(FontFactory.instance.createFont).mockReturnValue(font as any)

    const statuses = await FontManager.instance.loadFonts({
      name: ['Romans'],
      file: 'romans.shx',
      type: 'shx',
      url: 'https://cdn.example.com/fonts/romans.shx'
    })

    expect(manager.loader.loadAsync).not.toHaveBeenCalled()
    expect(FontFactory.instance.createFont).toHaveBeenCalledWith(cachedFontData)
    expect(FontManager.instance.isFontLoaded('romans')).toBe(true)
    expect(FontManager.instance.isFontLoaded('Romans')).toBe(true)
    expect(FontManager.instance.getFontByName('Romans')).toBe(font)
    expect(statuses[0].status).toBe('Success')
  })

  it('registers new catalog aliases when the primary face is already loaded', async () => {
    const manager = FontManager.instance as any
    const font = createFakeFont({ names: new Set(['noto-sans-kr']) })
    manager.loadedFontMap.set('noto-sans-kr', font)
    manager.loader = {
      loadAsync: vi.fn()
    }
    vi.mocked(FontCacheManager.instance.get).mockResolvedValue({
      name: 'noto-sans-kr',
      alias: ['noto-sans-kr'],
      type: 'mesh' as const,
      encoding: undefined,
      data: new ArrayBuffer(4)
    })

    const statuses = await FontManager.instance.loadFonts({
      name: ['noto-sans-kr', 'malgun', 'malgungothic', 'Malgun Gothic'],
      file: 'noto-sans-kr.woff',
      type: 'mesh',
      url: 'https://cdn.example.com/fonts/noto-sans-kr.woff'
    })

    expect(manager.loader.loadAsync).not.toHaveBeenCalled()
    expect(FontFactory.instance.createFont).not.toHaveBeenCalled()
    expect(FontManager.instance.isFontLoaded('noto-sans-kr')).toBe(true)
    expect(FontManager.instance.isFontLoaded('malgun')).toBe(true)
    expect(FontManager.instance.isFontLoaded('Malgun Gothic')).toBe(true)
    expect(FontManager.instance.getFontByName('malgun')).toBe(font)
    expect(FontCacheManager.instance.set).toHaveBeenCalledWith(
      'noto-sans-kr',
      expect.objectContaining({
        alias: expect.arrayContaining([
          'noto-sans-kr',
          'malgun',
          'malgungothic',
          'Malgun Gothic'
        ])
      })
    )
    expect(statuses[0].status).toBe('Success')
  })

  it('applies current catalog aliases when IndexedDB has a stale alias list', async () => {
    const manager = FontManager.instance as any
    const font = createFakeFont({ names: new Set(['noto-sans-kr']) })
    const cachedFontData = {
      name: 'noto-sans-kr',
      // Older cache entry before malgun aliases were added to fonts.json
      alias: ['noto-sans-kr'],
      type: 'mesh' as const,
      encoding: undefined,
      data: new ArrayBuffer(4)
    }
    manager.loader = {
      loadAsync: vi.fn()
    }
    vi.mocked(FontCacheManager.instance.get).mockResolvedValue(cachedFontData)
    vi.mocked(FontFactory.instance.createFont).mockReturnValue(font as any)

    const statuses = await FontManager.instance.loadFonts({
      name: ['noto-sans-kr', 'malgun', 'malgungothic'],
      file: 'noto-sans-kr.woff',
      type: 'mesh',
      url: 'https://cdn.example.com/fonts/noto-sans-kr.woff'
    })

    expect(manager.loader.loadAsync).not.toHaveBeenCalled()
    expect(FontManager.instance.isFontLoaded('noto-sans-kr')).toBe(true)
    expect(FontManager.instance.isFontLoaded('malgun')).toBe(true)
    expect(FontManager.instance.getFontByName('malgun')).toBe(font)
    expect(FontCacheManager.instance.set).toHaveBeenCalledWith(
      'noto-sans-kr',
      expect.objectContaining({
        alias: expect.arrayContaining([
          'noto-sans-kr',
          'malgun',
          'malgungothic'
        ])
      })
    )
    expect(statuses[0].status).toBe('Success')
  })

  it('clears failed-request state for catalog aliases after primary load', async () => {
    const manager = FontManager.instance as any
    const font = createFakeFont({ names: new Set(['noto-sans-kr']) })
    manager.loadedFontMap.set('noto-sans-kr', font)
    manager.fontRequestFailed.add('malgun')
    manager.missedFonts = { malgun: 1 }

    await FontManager.instance.loadFonts({
      name: ['noto-sans-kr', 'malgun'],
      file: 'noto-sans-kr.woff',
      type: 'mesh',
      url: 'https://cdn.example.com/fonts/noto-sans-kr.woff'
    })

    expect(manager.fontRequestFailed.has('malgun')).toBe(false)
    expect(manager.missedFonts.malgun).toBeUndefined()
    expect(FontManager.instance.isFontLoaded('malgun')).toBe(true)
  })

  it('drops a corrupt IndexedDB font entry and loads from the network', async () => {
    const manager = FontManager.instance as any
    const buffer = new ArrayBuffer(8)
    const font = createFakeFont({ names: new Set(['ghost']) })
    manager.loader = {
      loadAsync: vi.fn().mockResolvedValue(buffer)
    }
    vi.mocked(FontCacheManager.instance.get).mockResolvedValue({
      name: 'ghost',
      alias: ['ghost'],
      type: 'shx' as const,
      encoding: undefined,
      data: new ArrayBuffer(4)
    })
    vi.mocked(FontFactory.instance.createFont)
      .mockImplementationOnce(() => {
        throw new Error('corrupt cache')
      })
      .mockReturnValueOnce(font as any)

    const statuses = await FontManager.instance.loadFonts({
      name: ['ghost'],
      file: 'ghost.shx',
      type: 'shx',
      url: 'https://cdn.example.com/fonts/ghost.shx'
    })

    expect(FontCacheManager.instance.delete).toHaveBeenCalledWith('ghost')
    expect(manager.loader.loadAsync).toHaveBeenCalledWith(
      'https://cdn.example.com/fonts/ghost.shx'
    )
    expect(FontManager.instance.isFontLoaded('ghost')).toBe(true)
    expect(statuses[0].status).toBe('Success')
  })

  it('drops a sliced IndexedDB entry when falling back to the whole program', async () => {
    const manager = FontManager.instance as any
    manager.enableSlicedFonts = false
    const buffer = new ArrayBuffer(8)
    const font = createFakeFont({ names: new Set(['simsun']), type: 'mesh' })
    manager.loader = {
      loadAsync: vi.fn().mockResolvedValue(buffer)
    }
    vi.mocked(FontCacheManager.instance.get).mockResolvedValue({
      name: 'simsun',
      alias: ['simsun', '宋体'],
      type: 'mesh' as const,
      data: new ArrayBuffer(16),
      sliced: {
        version: 1,
        id: 'stale-build',
        manifest: 'simsun/manifest.bin.gz',
        slices: 'simsun/s{nn}.ttf.gz',
        count: 2
      }
    })
    vi.mocked(FontFactory.instance.createFont).mockReturnValue(font as any)

    const statuses = await FontManager.instance.loadFonts({
      name: ['simsun', '宋体'],
      file: 'simsun.woff',
      type: 'mesh',
      url: 'https://cdn.example.com/fonts/simsun.woff',
      sliced: {
        version: 1,
        id: 'new-build',
        manifest: 'simsun/manifest.bin.gz',
        slices: 'simsun/s{nn}.ttf.gz',
        count: 2
      }
    })

    expect(FontCacheManager.instance.delete).toHaveBeenCalledWith('simsun')
    expect(FontFactory.instance.createFont).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'simsun',
        data: buffer
      })
    )
    const created = vi.mocked(FontFactory.instance.createFont).mock.calls[0][0]
    expect(created.sliced).toBeUndefined()
    expect(manager.loader.loadAsync).toHaveBeenCalledWith(
      'https://cdn.example.com/fonts/simsun.woff'
    )
    expect(FontManager.instance.isFontLoaded('simsun')).toBe(true)
    expect(statuses[0].status).toBe('Success')
  })

  it('estimates memory once per font instance when aliases share the same object', () => {
    const manager = FontManager.instance as any
    const font = createFakeFont({
      names: new Set(['simfang', '仿宋_gb2312']),
      estimateMemoryUsage: vi.fn().mockReturnValue({
        names: ['simfang', '仿宋_gb2312'],
        type: 'mesh',
        sourceByteLength: 1000,
        parsedFontEstimatedBytes: 2500,
        charGeometryCache: { entries: 0, maxEntries: 4096, estimatedBytes: 0 },
        estimatedBytes: 2500
      })
    })
    manager.loadedFontMap.set('simfang', font)
    manager.loadedFontMap.set('仿宋_gb2312', font)

    const stats = FontManager.instance.estimateMemoryUsage({ id: 'main' })

    expect(font.estimateMemoryUsage).toHaveBeenCalledOnce()
    expect(stats.fonts).toHaveLength(1)
    expect(stats.totalEstimatedBytes).toBe(2500)
    expect(stats.materials.estimatedBytes).toBe(0)
  })

  it('reads mesh font programs from IndexedDB via getCachedMeshFontProgram', async () => {
    const buffer = new ArrayBuffer(24)
    vi.mocked(FontCacheManager.instance.find).mockResolvedValue({
      name: 'simkai',
      alias: ['simkai', '楷体'],
      type: 'mesh',
      encoding: undefined,
      data: buffer
    })

    const program =
      await FontManager.instance.getCachedMeshFontProgram('楷体')

    expect(FontCacheManager.instance.find).toHaveBeenCalledWith('楷体')
    expect(program).toBe(buffer)
  })

  it('persists mesh font programs to IndexedDB without loading for rendering', async () => {
    const buffer = new ArrayBuffer(16)

    await FontManager.instance.persistMeshFontProgram(
      buffer,
      'arial.ttf',
      ['Arial']
    )

    expect(FontCacheManager.instance.set).toHaveBeenCalledWith('arial', {
      name: 'arial',
      alias: ['arial', 'Arial'],
      type: 'mesh',
      data: buffer
    })
    expect(FontManager.instance.isFontLoaded('arial')).toBe(false)
  })

  it('clears cache-miss bookkeeping after persistMeshFontProgram', async () => {
    const buffer = new ArrayBuffer(16)
    const cachedFontData = {
      name: 'arial',
      alias: ['arial', 'Arial'],
      type: 'mesh' as const,
      encoding: undefined,
      data: buffer
    }
    const font = createFakeFont({
      names: new Set(['arial', 'Arial']),
      type: 'mesh'
    })

    vi.mocked(FontCacheManager.instance.find).mockResolvedValueOnce(undefined)
    expect(await FontManager.instance.loadFontFromCache('Arial')).toBe(false)
    expect(FontCacheManager.instance.find).toHaveBeenCalledTimes(1)

    await FontManager.instance.persistMeshFontProgram(buffer, 'arial.ttf', [
      'Arial'
    ])

    vi.mocked(FontCacheManager.instance.find).mockResolvedValue(cachedFontData)
    vi.mocked(FontFactory.instance.createFont).mockReturnValue(font as any)

    expect(await FontManager.instance.loadFontFromCache('Arial')).toBe(true)
    expect(FontCacheManager.instance.find).toHaveBeenCalledTimes(2)
    expect(FontManager.instance.isFontLoaded('arial')).toBe(true)
  })

  it('skips IndexedDB mesh program lookup when font caching is disabled', async () => {
    FontManager.instance.enableFontCache = false

    const program =
      await FontManager.instance.getCachedMeshFontProgram('simsun')

    expect(FontCacheManager.instance.find).not.toHaveBeenCalled()
    expect(program).toBeUndefined()
  })
})

describe('FontManager.needsFallbackFor', () => {
  afterEach(() => {
    FontManager.instance.release()
    vi.clearAllMocks()
  })

  it('returns false for ASCII-only text without consulting fonts', () => {
    const manager = FontManager.instance as any
    const font = createFakeFont()
    manager.loadedFontMap.set('txt', font)

    expect(manager.needsFallbackFor('Hello 123', ['txt'])).toBe(false)
    expect(font.hasChar).not.toHaveBeenCalled()
  })

  it('returns false when the named faces cover every non-ASCII character', () => {
    const manager = FontManager.instance as any
    manager.loadedFontMap.set(
      'gbcbig',
      createFakeFont({ hasChar: vi.fn().mockReturnValue(true) })
    )

    expect(manager.needsFallbackFor('图层 A', ['txt', 'gbcbig'])).toBe(false)
  })

  it('returns true when a non-ASCII character is not covered', () => {
    const manager = FontManager.instance as any
    manager.loadedFontMap.set(
      'txt',
      createFakeFont({ hasChar: vi.fn((char: string) => char === 'é') })
    )

    expect(manager.needsFallbackFor('café', ['txt'])).toBe(false)
    expect(manager.needsFallbackFor('café 图', ['txt'])).toBe(true)
  })

  it('returns true when the named face is not loaded', () => {
    const manager = FontManager.instance as any
    expect(manager.needsFallbackFor('图', ['missing'])).toBe(true)
  })

  it('ignores characters skipped by skipChar (symbol literals)', () => {
    const manager = FontManager.instance as any
    manager.loadedFontMap.set(
      'txt',
      createFakeFont({ hasChar: vi.fn().mockReturnValue(false) })
    )

    expect(
      manager.needsFallbackFor('∅°±', ['txt'], {
        skipChar: (char: string) => '∅°±'.includes(char)
      })
    ).toBe(false)
    expect(manager.needsFallbackFor('∅图', ['txt'], {
      skipChar: (char: string) => char === '∅'
    })).toBe(true)
  })
})
