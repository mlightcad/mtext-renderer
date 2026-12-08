import { ShxFontData, ShxFontType } from '@mlightcad/shx-parser'
import * as THREE from 'three'

import { FontCacheManager } from '../cache'
import {
  EventManager,
  getExtension,
  getFileName,
  getFileNameWithoutExtension
} from '../common'
import type { IsolateMemoryStats, MaterialMemoryStats } from '../memory/types'
import { emptyMaterialStats } from '../memory/types'
import { BaseFont } from './baseFont'
import { BaseTextShape } from './baseTextShape'
import { DefaultFontLoader } from './defaultFontLoader'
import {
  DEFAULT_FONTS_PRESETS,
  DefaultFontsPreset,
  isDefaultFontsPreset,
  SYMBOL_FONTS_PRESETS
} from './defaultFontsPresets'
import { FontData, FontType } from './font'
import { FontFactory } from './fontFactory'
import { FontInfo, FontLoader, FontLoadStatus } from './fontLoader'
import {
  decompressGzip,
  fetchBytes,
  FontSliceLayout,
  formatSlicePath,
  isSupportedSliceLayout,
  parseSlicedFontManifest,
  type SlicedFontManifest
} from './fontSlices'
import { isSlicedMeshFontData, MeshFont, SlicedMeshFontData } from './meshFont'
import { ShxFont } from './shxFont'

/**
 * Font mappings configuration.
 * Maps original font names to their replacement font names.
 * - The key is the original font name
 * - The value is the mapped font name
 */
export type FontMapping = Record<string, string>

/**
 * Optional hints for {@link FontManager.findAndReplaceFont} when the face is
 * missing. CAD pipelines often strip `.shx` / `.ttf` from style font names, so
 * callers that still know the AutoCAD text-style context (e.g. a Big Font is
 * set) should pass that here.
 */
export interface FindAndReplaceFontOptions {
  /**
   * When the text style declares a Big Font, the primary face is an SHX
   * shapes font even if the file extension was stripped from the name.
   * Applied only after {@link preferredType} and
   * {@link FontManager.inferFontTypeFromName} so an explicit `.ttf` / catalog
   * mesh face is not forced onto the SHX replacement path.
   */
  hasBigFont?: boolean
  /** Explicit type preference when already known by the caller. */
  preferredType?: FontType
}

/**
 * Event arguments for a glyph slice of a sliced mesh face becoming usable.
 */
export interface FontSliceLoadedEventArgs extends FontManagerEventArgs {
  /** Slice index within the face's manifest. */
  slice: number
  /**
   * True when text drawn before the slice arrived used placeholder glyphs
   * (advance only) and must be rebuilt to show the outlines.
   */
  drawnWhilePending: boolean
}

/**
 * Event arguments for font-related events.
 */
export interface FontManagerEventArgs {
  /** Name of font which can't be found */
  fontName: string
  /** The number of characters which use this font. This is only used when the font is not found. */
  count?: number
}

/**
 * Manages font loading, caching, and text rendering.
 * This class is responsible for:
 * - Loading fonts from URLs or cache
 * - Managing font mappings and replacements
 * - Providing text shapes for rendering
 * - Tracking unsupported characters and missed fonts
 */
export class FontManager {
  private static _instance: FontManager
  /** THREE.js file loader for loading font files */
  private loader: THREE.FileLoader
  /** Font loader which can be swapped by users */
  private fontLoader: FontLoader
  /** Mapping of original font names to their replacements */
  protected fontMapping: FontMapping = {}
  /** Map of loaded fonts, keyed by font name */
  protected loadedFontMap: Map<string, BaseFont> = new Map()
  /** List of font file names that have been loaded */
  protected fileNames: string[]
  /** Record of characters that are not supported by any loaded font */
  public unsupportedChars: Record<string, number> = {}
  /** Record of fonts that were requested but not found */
  public missedFonts: Record<string, number> = {}
  /**
   * Catalog / loaded-face type hints keyed by normalized bare font name.
   * Used when style names arrive without a `.shx` / `.ttf` extension.
   */
  private fontTypeByName = new Map<string, FontType>()
  /** Flag to enable/disable font caching */
  public enableFontCache = true
  /**
   * When true (default), missing fonts are fetched/parsed in the background
   * via {@link requestFont} instead of requiring an open-time preload.
   * Drawing continues with temporary fallbacks until {@link events.fontLoaded}
   * unless {@link awaitFontsBeforeDraw} (or a per-draw override) waits first.
   */
  public lazyFontLoading = true
  /**
   * When true, {@link MText.asyncDraw} / {@link Shape.asyncDraw} wait for fonts
   * referenced by the content and style to finish loading before building
   * geometry. Under {@link lazyFontLoading}, {@link defaultFonts} are awaited
   * only when {@link needsFallbackFor} says the text needs them, and
   * {@link symbolFonts} only when the text has `%%c`/`%%d`/`%%p` (or literal
   * substitutes); otherwise each chain is requested in the background. Redraw
   * on {@link events.fontLoaded} if late faces are needed for the final glyphs.
   *
   * Has no effect when {@link lazyFontLoading} is false (draw already awaits).
   */
  public awaitFontsBeforeDraw = false
  /**
   * Default fonts to use when a requested font is not found or lacks a glyph.
   * Insertion order is preserved; earlier entries are tried first.
   */
  public defaultFonts = new Set<string>(['simsun'])
  /**
   * GDT / SHX symbol fonts for AutoCAD control-code glyphs (`%%c`, `%%d`, `%%p`,
   * `%%nnn`, etc.). Separate from {@link defaultFonts} so text fallbacks are not
   * polluted by symbol-font code-point matches.
   */
  public symbolFonts = new Set<string>(['simplex', 'amgdt'])

  /** Event managers for font-related events */
  public readonly events = {
    /** Event triggered when a font cannot be found */
    fontNotFound: new EventManager<FontManagerEventArgs>(),
    /** Event triggered when a font is successfully loaded */
    fontLoaded: new EventManager<FontManagerEventArgs>(),
    /**
     * Event triggered when one glyph slice of a sliced mesh face is parsed.
     * Layout already used manifest metrics; this reports outline availability.
     */
    sliceLoaded: new EventManager<FontSliceLoadedEventArgs>()
  }

  /** In-flight {@link requestFont} promises keyed by normalized font name. */
  private fontRequestInFlight = new Map<string, Promise<FontLoadStatus[]>>()
  /**
   * Fonts whose latest {@link requestFont} failed to fetch or parse the face.
   * Prevents per-glyph retry storms until {@link release} clears state.
   */
  private fontRequestFailed = new Set<string>()
  /**
   * Session-sticky catalog misses (`NotFound` / empty load result).
   * Open paths draw tens of thousands of MTEXT entities; re-entering the
   * loader for the same absent face every draw dominates `requestFontsMs`.
   * Cleared when the face is registered or on {@link release}. Soft misses
   * stay recoverable via those paths — they are not retried automatically
   * mid-open (unlike the previous per-draw NotFound retry behavior).
   */
  private fontRequestAbsent = new Set<string>()
  /**
   * Names already confirmed absent from IndexedDB during this session.
   * Repeated open-time MTEXT loads must not re-enter IndexedDB for the same miss.
   * Cleared when the face is registered or {@link release} drops all fonts.
   */
  private fontCacheLookupMisses = new Set<string>()
  /**
   * Bumped by full {@link release} so in-flight loads that complete after a
   * release do not re-register fonts into a cleared manager.
   */
  private loadEpoch = 0
  /**
   * Bumped whenever the set of usable faces or the fallback mapping changes.
   * See {@link renderStateKey}.
   */
  private renderStateVersion = 0
  /**
   * Sliced faces already registered, so their slice-loaded callback is wired
   * exactly once (a face can be registered again after a release).
   */
  private readonly slicedFonts = new Set<MeshFont>()
  /** Per-face timer coalescing `fontLoaded` dispatches from slice arrivals. */
  private readonly slicedNotifyTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >()
  /**
   * When false, large faces are loaded as whole `.woff` programs even if the
   * catalog offers a sliced layout. Used for before/after measurements.
   */
  public enableSlicedFonts = true
  /** Network / cache counters for sliced faces, for diagnostics. */
  public slicedFontStats = {
    manifestRequests: 0,
    manifestBytes: 0,
    sliceRequests: 0,
    sliceBytes: 0,
    sliceCacheHits: 0,
    sliceFailures: 0
  }

  private constructor() {
    this.loader = new THREE.FileLoader()
    this.loader.setResponseType('arraybuffer')
    this.fileNames = []
    // Default font loader; users may replace this instance
    this.fontLoader = new DefaultFontLoader()
  }

  /**
   * Gets the singleton instance of the FontManager
   * @returns The FontManager instance
   */
  public static get instance(): FontManager {
    if (!FontManager._instance) {
      FontManager._instance = new FontManager()
    }
    return FontManager._instance
  }

  /**
   * Base URL to load fonts
   */
  get baseUrl() {
    return this.fontLoader.baseUrl
  }
  set baseUrl(value: string) {
    this.fontLoader.baseUrl = value
  }

  /**
   * Identifies the font state that text layout depends on: which faces are
   * loaded plus the font mapping and default/symbol fallback chains. Two
   * draws with the same inputs and the same key produce the same glyphs, so
   * the MText layout cache includes it in its key.
   */
  get renderStateKey(): string {
    return `${this.renderStateVersion}|${[...this.defaultFonts].join(',')}|${[
      ...this.symbolFonts
    ].join(',')}`
  }

  /**
   * Sets the font mapping configuration
   * @param mapping - The font mapping to set
   */
  setFontMapping(mapping: FontMapping) {
    this.fontMapping = mapping
    this.renderStateVersion++
  }

  /**
   * Sets the default font fallback chain.
   *
   * Pass a {@link DefaultFontsPreset} name to apply a predefined AutoCAD-era
   * fallback stack, or pass one or more font names to define a custom chain.
   * Earlier entries are tried first when a glyph is missing.
   *
   * @param fonts - A preset name, a single font name, or an ordered list of font names
   * @example
   * ```ts
   * FontManager.instance.setDefaultFonts('r12r14')
   * FontManager.instance.setDefaultFonts(['hztxt', 'simsun', 'gdt'])
   * FontManager.instance.setDefaultFonts('simsun')
   * ```
   */
  setDefaultFonts(fonts: DefaultFontsPreset): void
  setDefaultFonts(fonts: string | readonly string[]): void
  setDefaultFonts(fonts: DefaultFontsPreset | string | readonly string[]) {
    if (typeof fonts === 'string' && isDefaultFontsPreset(fonts)) {
      this.defaultFonts = new Set(DEFAULT_FONTS_PRESETS[fonts])
      this.symbolFonts = new Set(SYMBOL_FONTS_PRESETS[fonts])
      return
    }
    const list = typeof fonts === 'string' ? [fonts] : [...fonts]
    this.defaultFonts = new Set(list)
  }

  /**
   * Sets the symbol-font fallback chain for AutoCAD control-code glyphs.
   *
   * Pass a {@link DefaultFontsPreset} name to apply a predefined symbol stack,
   * or pass one or more font names to define a custom chain.
   *
   * @param fonts - A preset name, a single font name, or an ordered list of font names
   */
  setSymbolFonts(fonts: DefaultFontsPreset): void
  setSymbolFonts(fonts: string | readonly string[]): void
  setSymbolFonts(fonts: DefaultFontsPreset | string | readonly string[]) {
    if (typeof fonts === 'string' && isDefaultFontsPreset(fonts)) {
      this.symbolFonts = new Set(SYMBOL_FONTS_PRESETS[fonts])
      return
    }
    const list = typeof fonts === 'string' ? [fonts] : [...fonts]
    this.symbolFonts = new Set(list)
  }

  /**
   * Returns the font names for a predefined default-font preset.
   * @param preset - The preset to look up
   */
  getDefaultFontsPreset(preset: DefaultFontsPreset): readonly string[] {
    return DEFAULT_FONTS_PRESETS[preset]
  }

  /**
   * Returns the symbol-font names for a predefined preset.
   * @param preset - The preset to look up
   */
  getSymbolFontsPreset(preset: DefaultFontsPreset): readonly string[] {
    return SYMBOL_FONTS_PRESETS[preset]
  }

  /**
   * Font names that should be loaded for the active default and symbol chains.
   */
  getFontsToLoad(): readonly string[] {
    return [...new Set([...this.defaultFonts, ...this.symbolFonts])]
  }

  /**
   * Whether `text` needs a face from {@link defaultFonts} that is not in
   * `fontNames` to draw every character.
   *
   * Lets a draw wait on the default preset only when it will really be used:
   * text fully covered by its own content/style faces (a Latin drawing, or a
   * CJK style naming a CJK face) never blocks on the CJK chain. ASCII is
   * assumed to be covered, so only characters above U+007F are scanned.
   * Callers should pass `skipChar` for glyphs resolved via
   * {@link symbolFonts} (e.g. `∅` / `°` / `±`) so those do not force a
   * default-preset await.
   *
   * @param text - Text content to scan (escapes already expanded)
   * @param fontNames - Content and style face names already loaded/awaited
   * @param options.skipChar - Return true to ignore a character for this check
   * @returns True when at least one non-ASCII character is not covered
   */
  needsFallbackFor(
    text: string,
    fontNames: readonly string[],
    options?: { skipChar?: (char: string) => boolean }
  ): boolean {
    const skipChar = options?.skipChar
    let hasWide = false
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) > 0x7f) {
        hasWide = true
        break
      }
    }
    if (!hasWide) {
      return false
    }
    const named: BaseFont[] = []
    for (const name of fontNames) {
      const font = this.loadedFontMap.get(this.normalizeFontName(name))
      if (font && !named.includes(font)) {
        named.push(font)
      }
    }
    for (const char of text) {
      if (char.charCodeAt(0) <= 0x7f) {
        continue
      }
      if (skipChar?.(char)) {
        continue
      }
      let covered = false
      for (const font of named) {
        if (font.hasChar(char)) {
          covered = true
          break
        }
      }
      if (!covered) {
        return true
      }
    }
    return false
  }

  /**
   * Sets the font loader
   * @param fontLoader - The font loader to set
   */
  setFontLoader(fontLoader: FontLoader) {
    this.fontLoader = fontLoader
  }

  /**
   * Retrieves information about all available fonts in the system.
   * Merges remote font metadata with fonts stored in IndexedDB (cache-only
   * entries are included; remote entries win when names collide).
   * @returns Promise that resolves to an array of FontInfo objects
   * @throws {Error} If font metadata cannot be loaded from the CDN
   */
  async getAvailableFonts(): Promise<FontInfo[]> {
    const remoteFonts = await this.fontLoader.getAvailableFonts()
    if (!this.enableFontCache) {
      const fonts = remoteFonts.map(font => ({
        ...font,
        source: 'remote' as const
      }))
      this.rememberFontTypesFromInfos(fonts)
      return fonts
    }

    const fontMap = new Map<string, FontInfo>()
    for (const font of remoteFonts) {
      const key = getFileNameWithoutExtension(font.file).toLowerCase()
      fontMap.set(key, { ...font, source: 'remote' })
    }

    const cachedFonts = await FontCacheManager.instance.getAll()
    for (const cached of cachedFonts) {
      const key = cached.name.toLowerCase()
      if (fontMap.has(key)) {
        continue
      }
      fontMap.set(key, this.cachedFontDataToFontInfo(cached))
    }

    const fonts = [...fontMap.values()].sort((a, b) =>
      a.name[0].localeCompare(b.name[0], undefined, { sensitivity: 'base' })
    )
    this.rememberFontTypesFromInfos(fonts)
    return fonts
  }

  private rememberFontTypesFromInfos(fonts: readonly FontInfo[]) {
    for (const font of fonts) {
      const type: FontType =
        font.type === 'shx' || font.file.toLowerCase().endsWith('.shx')
          ? 'shx'
          : 'mesh'
      this.rememberFontType(getFileNameWithoutExtension(font.file), type)
      for (const alias of font.name ?? []) {
        this.rememberFontType(alias, type)
      }
    }
  }

  /**
   * Return true if all default fonts were loaded.
   * @returns True if every font in `defaultFonts` is loaded. False otherwise.
   */
  isDefaultFontLoaded() {
    for (const fontName of this.getFontsToLoad()) {
      if (this.loadedFontMap.get(fontName.toLowerCase()) == null) {
        return false
      }
    }
    return this.defaultFonts.size > 0 || this.symbolFonts.size > 0
  }

  /**
   * Loads all default and symbol fonts
   * @returns Promise that resolves to the font load statuses
   */
  async loadDefaultFont() {
    return await this.loadFontsByNames(this.getFontsToLoad())
  }

  /**
   * Loads the specified fonts from font names
   * @param names - Font names to load.
   * @returns Promise that resolves to an array of font load statuses
   */
  async loadFontsByNames(
    names: string | readonly string[]
  ): Promise<FontLoadStatus[]> {
    const list = typeof names === 'string' ? [names] : [...names]
    return await this.fontLoader.load(list)
  }

  /**
   * Schedules a non-blocking load for a font that is not yet in memory.
   *
   * Concurrent callers for the same name share one in-flight promise.
   * Already-loaded fonts resolve immediately. Safe to call from sync draw
   * paths — do not await from the hot glyph loop.
   */
  requestFont(fontName: string): Promise<FontLoadStatus[]> {
    const key = this.normalizeFontName(fontName)
    if (!key) {
      return Promise.resolve([])
    }
    if (this.isFontLoaded(key)) {
      this.fontRequestFailed.delete(key)
      this.fontRequestAbsent.delete(key)
      return Promise.resolve([])
    }
    if (this.fontRequestFailed.has(key)) {
      return Promise.resolve([
        {
          fontName: key,
          url: '',
          status: 'FailedToLoad'
        }
      ])
    }
    if (this.fontRequestAbsent.has(key)) {
      return Promise.resolve([
        {
          fontName: key,
          url: '',
          status: 'NotFound'
        }
      ])
    }
    const existing = this.fontRequestInFlight.get(key)
    if (existing) {
      return existing
    }
    // Capture epoch so a mid-flight release() does not poison retry state.
    const epoch = this.loadEpoch
    const pending = this.loadFontsByNames(key)
      .then(statuses => {
        if (epoch !== this.loadEpoch) {
          return statuses
        }
        if (this.isFontLoaded(key)) {
          this.fontRequestFailed.delete(key)
          this.fontRequestAbsent.delete(key)
        } else {
          // Sticky-fail after fetch/parse failure. Catalog misses are also
          // sticky for this session so open-time draws do not re-await the
          // same absent face tens of thousands of times.
          const hardFail = statuses.some(s => s.status === 'FailedToLoad')
          if (hardFail) {
            this.fontRequestFailed.add(key)
          } else {
            this.fontRequestAbsent.add(key)
          }
        }
        return statuses
      })
      .catch(() => {
        // CDN/metadata failures must not become unhandled rejections from
        // fire-and-forget `void requestFont(...)` call sites.
        if (epoch === this.loadEpoch) {
          this.fontRequestFailed.add(key)
        }
        return [
          {
            fontName: key,
            url: '',
            status: 'FailedToLoad' as const
          }
        ]
      })
      .finally(() => {
        if (this.fontRequestInFlight.get(key) === pending) {
          this.fontRequestInFlight.delete(key)
        }
      })
    this.fontRequestInFlight.set(key, pending)
    return pending
  }

  /**
   * Requests each font name via {@link requestFont} (deduped per name).
   * Callers may ignore the returned promise for fire-and-forget loads, or
   * await it when they need fonts before drawing.
   *
   * When every name is already loaded, failed, or session-absent (or the
   * list is empty), returns a resolved promise without scheduling
   * `Promise.all` — open-time paths call this per entity.
   */
  requestFonts(fontNames: readonly string[]): Promise<FontLoadStatus[]> {
    if (fontNames.length === 0) {
      return Promise.resolve([])
    }
    let needsLoad = false
    for (const name of fontNames) {
      if (this.needsFontLoad(name)) {
        needsLoad = true
        break
      }
    }
    if (!needsLoad) {
      return Promise.resolve([])
    }
    return Promise.all(fontNames.map(name => this.requestFont(name))).then(
      results => results.flat()
    )
  }

  /**
   * True when a face still needs an awaitable load attempt (not loaded and
   * not session-settled as failed/absent). Used by open-time `asyncDraw` to
   * skip `await requestFonts` once the manager has finished trying.
   */
  needsFontLoad(fontName: string): boolean {
    const key = this.normalizeFontName(fontName)
    if (!key) {
      return false
    }
    if (this.isFontLoaded(key)) {
      return false
    }
    if (this.fontRequestFailed.has(key) || this.fontRequestAbsent.has(key)) {
      return false
    }
    return true
  }

  private normalizeFontName(fontName: string): string {
    if (fontName == null) {
      return ''
    }
    let name = String(fontName)
    const dotIndex = name.lastIndexOf('.')
    if (
      dotIndex > 0 &&
      (dotIndex === name.length - 4 || dotIndex === name.length - 5)
    ) {
      name = name.substring(0, dotIndex)
    }
    return name.toLowerCase()
  }

  /**
   * Returns raw mesh font program bytes from IndexedDB when available.
   *
   * Used by PDF text-mode embedding so a face already cached for rendering
   * does not need a second network fetch. No-op when {@link enableFontCache}
   * is false.
   */
  async getCachedMeshFontProgram(
    fontName: string
  ): Promise<ArrayBuffer | undefined> {
    if (!this.enableFontCache || !fontName) {
      return undefined
    }
    const fontData = await FontCacheManager.instance.find(fontName)
    if (!fontData || fontData.type !== 'mesh') {
      return undefined
    }
    // A sliced face stores its metrics manifest here, not a font program.
    // PDF embedding needs a complete TrueType, so report absence and let the
    // caller resolve the face from its catalog URL.
    if (fontData.sliced) {
      return undefined
    }
    const data = fontData.data
    if (data instanceof ArrayBuffer && data.byteLength > 0) {
      return data
    }
    return undefined
  }

  /**
   * Persists a mesh font program in IndexedDB without loading it for rendering.
   *
   * Used after a PDF resolver network fetch so later exports hit the cache.
   * No-op when {@link enableFontCache} is false.
   */
  async persistMeshFontProgram(
    data: ArrayBuffer,
    fileName: string,
    aliases?: readonly string[]
  ): Promise<void> {
    if (
      !this.enableFontCache ||
      !(data instanceof ArrayBuffer) ||
      data.byteLength <= 0 ||
      !fileName
    ) {
      return
    }
    const fontType = this.resolveUploadedFontType(fileName)
    if (fontType !== 'mesh') {
      return
    }
    const fontName = getFileNameWithoutExtension(fileName).toLowerCase()
    if (!fontName) {
      return
    }
    const aliasList = this.buildUploadedFontAliases(
      fontName,
      fileName,
      aliases ? [...aliases] : undefined
    )
    await FontCacheManager.instance.set(fontName, {
      name: fontName,
      alias: aliasList,
      type: 'mesh',
      data
    })
    // IndexedDB now has this face; drop sticky cache-miss / request-fail
    // bookkeeping so later loadFontFromCache / network retries can succeed.
    for (const name of aliasList) {
      const key = name.toLowerCase()
      if (key) {
        this.fontCacheLookupMisses.delete(key)
      }
    }
    this.clearRequestStateForNames(aliasList)
  }

  /**
   * Parses a user-uploaded font file, registers it for rendering, and stores
   * it in IndexedDB when {@link enableFontCache} is true.
   *
   * Supported formats: `.shx`, `.ttf`, `.otf`, `.woff`.
   *
   * @param data - Font file contents or a browser `File` selected by the user
   * @param fileName - Font file name (e.g. `custom.shx`, `simkai.ttf`). Required when `data` is an `ArrayBuffer`
   * @param aliases - Optional alias names for the font (e.g. AutoCAD style names)
   * @param encoding - Optional character encoding for SHX bigfonts
   * @returns Promise that resolves to the font load status
   */
  async cacheFont(
    data: ArrayBuffer | File,
    fileName?: string,
    aliases?: string[],
    encoding?: string
  ): Promise<FontLoadStatus> {
    let buffer: ArrayBuffer
    let resolvedFileName: string

    if (typeof File !== 'undefined' && data instanceof File) {
      buffer = await data.arrayBuffer()
      resolvedFileName = fileName ?? data.name
    } else {
      buffer = data as ArrayBuffer
      resolvedFileName = fileName ?? ''
    }

    if (!resolvedFileName) {
      throw new Error('fileName is required when caching an ArrayBuffer')
    }

    const fontName = getFileNameWithoutExtension(resolvedFileName).toLowerCase()
    if (!fontName) {
      return {
        fontName: '',
        url: '',
        status: 'FailedToLoad'
      }
    }

    const fontType = this.resolveUploadedFontType(resolvedFileName)
    if (!fontType) {
      return {
        fontName,
        url: '',
        status: 'FailedToLoad'
      }
    }

    if (this.isFontLoaded(fontName)) {
      return {
        fontName,
        url: '',
        status: 'Success'
      }
    }

    const aliasList = this.buildUploadedFontAliases(
      fontName,
      resolvedFileName,
      aliases
    )
    const fontData: FontData = {
      name: fontName,
      alias: aliasList,
      type: fontType,
      encoding,
      data: buffer
    }

    try {
      const font = FontFactory.instance.createFont(fontData)
      aliasList.forEach(name => font.names.add(name))
      this.registerFontInMap(fontName, font)

      if (this.enableFontCache) {
        await FontCacheManager.instance.set(fontName, fontData)
      }

      this.events.fontLoaded.dispatch({ fontName })
      return {
        fontName,
        url: '',
        status: 'Success'
      }
    } catch {
      return {
        fontName,
        url: '',
        status: 'FailedToLoad'
      }
    }
  }

  /**
   * Loads a font from IndexedDB by primary name or alias.
   * No-op when {@link enableFontCache} is false.
   *
   * @param fontName - Font name or alias (with or without file extension)
   * @returns True if the font was found in cache and registered for rendering
   */
  async loadFontFromCache(fontName: string): Promise<boolean> {
    if (!this.enableFontCache || !fontName) {
      return false
    }

    const normalized = getFileNameWithoutExtension(fontName).toLowerCase()
    if (this.isFontLoaded(normalized)) {
      return true
    }
    if (normalized && this.fontCacheLookupMisses.has(normalized)) {
      return false
    }

    const fontData = await FontCacheManager.instance.find(fontName)
    if (!fontData) {
      if (normalized) {
        this.fontCacheLookupMisses.add(normalized)
      }
      return false
    }
    this.fontCacheLookupMisses.delete(normalized)

    try {
      if (fontData.sliced && !this.enableSlicedFonts) {
        await this.dropCachedSlicedFont(fontData.name)
        this.fontCacheLookupMisses.add(normalized)
        return false
      }
      const font = this.createFontFromData(fontData)
      fontData.alias?.forEach(name => font.names.add(name))
      this.registerFontInMap(fontData.name, font)
      await this.warmSlicedFont(font)
      this.events.fontLoaded.dispatch({ fontName: fontData.name })
      return true
    } catch {
      return false
    }
  }

  /**
   * Loads the specified fonts from URLs
   * @param urls - URLs of font files to load.
   * @returns Promise that resolves to an array of font load statuses
   */
  async loadFonts(fonts: FontInfo | FontInfo[]) {
    fonts = Array.isArray(fonts) ? fonts : [fonts]
    const promises: Promise<void>[] = []
    for (let i = 0; i < fonts.length; i++) {
      promises.push(this.loadFont(fonts[i]))
    }

    const status: FontLoadStatus[] = []
    await Promise.allSettled(promises).then(results => {
      results.forEach((result, index) => {
        const url = fonts[index].url
        const fontName = getFileNameWithoutExtension(
          fonts[index].file || url
        ).toLowerCase()
        const catalogNames = fonts[index].name ?? []
        // loadFont may fulfill after a release/epoch abort without registering.
        // Catalog aliases (e.g. `malgun` → `noto-sans-kr.woff`) must also count.
        const isSuccess =
          result.status === 'fulfilled' &&
          (this.isFontLoaded(fontName) ||
            catalogNames.some(name => this.isFontLoaded(name)))
        status.push({
          fontName: fontName,
          url: url,
          status: isSuccess ? 'Success' : 'FailedToLoad'
        })
        if (isSuccess) {
          this.fileNames.push(fontName)
        }
      })
    })
    return status
  }

  /**
   * Tries to find the specified font. If not found, uses a replacement font and returns its name.
   *
   * When the requested face is not loaded, the original name is recorded in
   * {@link missedFonts} and {@link events.fontNotFound} is dispatched (once per
   * miss cycle) so hosts can surface missing-font UI. Lazy loading still
   * schedules {@link requestFont} for the face that will be fetched.
   *
   * @param fontName - The font name to find
   * @param options - Optional type hints when the file extension was stripped
   * @returns The original font name if found, or the replacement font name if not found
   */
  findAndReplaceFont(fontName: string, options?: FindAndReplaceFontOptions) {
    const requested = fontName == null ? '' : String(fontName)
    const missName = this.stripFontFileExtension(requested)
    let font = this.loadedFontMap.get(requested.toLowerCase())
    if (font == null && missName && missName !== requested) {
      font = this.loadedFontMap.get(missName.toLowerCase())
    }
    if (font == null) {
      const mappedFontName =
        this.fontMapping[requested] ??
        (missName && missName !== requested
          ? this.fontMapping[missName]
          : undefined)
      if (mappedFontName) {
        font = this.loadedFontMap.get(mappedFontName.toLowerCase())
        if (!font && this.lazyFontLoading) {
          void this.requestFont(mappedFontName)
        }
        // Drawing still asked for the original face — report it even when a
        // mapping supplies a replacement (do not also request the original).
        this.recordMissedFonts(missName, false)
        // Prefer the mapped face even while it is still loading (legacy behavior).
        return mappedFontName
      }
    }
    if (font) {
      // Return the stripped/normalized key that matches loadedFontMap, not the
      // raw `malgun.ttf` request string — callers pass this into isFontLoaded /
      // getFontScaleFactor which historically did not strip extensions.
      return missName || requested
    }
    // Not loaded and no mapping — record miss (schedules lazy load once).
    this.recordMissedFonts(missName, true)
    // Prefer explicit caller hints, then name/catalog inference (so `.ttf`
    // stays mesh even when the style also has a Big Font), then Big Font as
    // a last-resort SHX hint for extension-stripped shapes faces (e.g. `txt8`).
    const preferredType =
      options?.preferredType ??
      this.inferFontTypeFromName(requested) ??
      (options?.hasBigFont ? 'shx' : undefined)
    const replacement = this.pickReplacementDefaultFont(preferredType)
    if (replacement) {
      return replacement
    }
    const firstDefault = [...this.defaultFonts][0] ?? ''
    if (firstDefault && this.lazyFontLoading) {
      void this.requestFont(firstDefault)
    }
    return firstDefault
  }

  /**
   * Infers {@link FontType} from a style / file name when the face is not loaded.
   * Order: file extension → catalog / loaded-face type cache → unknown.
   */
  inferFontTypeFromName(fontName: string): FontType | undefined {
    const lower = fontName.trim().toLowerCase()
    if (!lower) {
      return undefined
    }
    if (lower.endsWith('.shx')) {
      return 'shx'
    }
    if (
      lower.endsWith('.ttf') ||
      lower.endsWith('.otf') ||
      lower.endsWith('.woff') ||
      lower.endsWith('.woff2')
    ) {
      return 'mesh'
    }
    const bare = this.stripFontFileExtension(lower).toLowerCase()
    return this.fontTypeByName.get(bare)
  }

  /** Records a bare-name → {@link FontType} hint for extension-stripped lookups. */
  private rememberFontType(fontName: string, type: FontType) {
    const key = this.stripFontFileExtension(fontName).toLowerCase()
    if (key) {
      this.fontTypeByName.set(key, type)
    }
  }

  /**
   * Picks a loaded {@link defaultFonts} face to replace a missing style font.
   *
   * - Known SHX request: SHX non-BIGFONT → SHX BIGFONT → mesh
   * - Known mesh request: mesh → SHX non-BIGFONT → SHX BIGFONT
   * - Unknown (e.g. "标准"): non-BIGFONT first (avoids fullwidth Latin cells),
   *   then any loaded default — same as the historical modern-preset behavior
   */
  private pickReplacementDefaultFont(
    preferredType?: FontType
  ): string | undefined {
    if (preferredType === 'shx') {
      return (
        this.pickLoadedDefaultFont({ type: 'shx', skipBigfont: true }) ??
        this.pickLoadedDefaultFont({ type: 'shx', skipBigfont: false }) ??
        this.pickLoadedDefaultFont({ type: 'mesh' })
      )
    }
    if (preferredType === 'mesh') {
      return (
        this.pickLoadedDefaultFont({ type: 'mesh' }) ??
        this.pickLoadedDefaultFont({ type: 'shx', skipBigfont: true }) ??
        this.pickLoadedDefaultFont({ type: 'shx', skipBigfont: false })
      )
    }
    // Prefer non-BIGFONT defaults as the primary face. BIGFONT SHX files (hztxt,
    // gbcbig, …) map ASCII to GBK fullwidth cells (0xA3xx), which makes Latin
    // runs much wider than AutoCAD and triggers false MTEXT wrapping when the
    // style font is missing (e.g. Chinese styles named "标准").
    return (
      this.pickLoadedDefaultFont({ skipBigfont: true }) ??
      this.pickLoadedDefaultFont({ skipBigfont: false })
    )
  }

  /**
   * Returns the first loaded font from {@link defaultFonts} matching filters.
   *
   * @param options.type - When set, only faces of this {@link FontType}
   * @param options.skipBigfont - When true, ignores SHX BIGFONT faces so
   *   ASCII/Latin text is not forced through fullwidth CJK glyph cells.
   */
  private pickLoadedDefaultFont(
    options: {
      type?: FontType
      skipBigfont?: boolean
    } = {}
  ): string | undefined {
    const { type, skipBigfont = false } = options
    for (const defaultFontName of this.defaultFonts) {
      const loaded = this.loadedFontMap.get(defaultFontName.toLowerCase())
      if (!loaded) {
        continue
      }
      if (type && loaded.type !== type) {
        continue
      }
      if (
        skipBigfont &&
        loaded.type === 'shx' &&
        (loaded.data as ShxFontData).header?.fontType === ShxFontType.BIGFONT
      ) {
        continue
      }
      return defaultFontName
    }
    return undefined
  }

  /**
   * Gets font by font name. Return undefined if not found.
   * @param fontName - The font name to find
   * @param recordMissedFonts - Record the font name to property `missedFonts` in this class
   * if the specified font name not found.
   * @returns The font with the specified font name, or undefined if not found
   */
  public getFontByName(
    fontName: string,
    recordMissedFonts: boolean = true
  ): BaseFont | undefined {
    if (fontName == null) {
      fontName = '' // take null/undefined as empty
    }

    // Check if font name contain file extension
    const dotIndex = fontName.lastIndexOf('.')
    if (
      dotIndex > 0 &&
      (dotIndex === fontName.length - 4 || dotIndex === fontName.length - 5)
    ) {
      // Remove extension of font file name
      fontName = fontName.substring(0, dotIndex)
    }
    const currentFont = this.loadedFontMap.get(fontName.toLowerCase())
    if (!currentFont) {
      if (recordMissedFonts) {
        this.recordMissedFonts(fontName)
      }
      return undefined
    }
    return currentFont
  }

  /**
   * Gets the first font which contains the specified character.
   * @param char - The character to get the shape for
   * @returns The text shape for the character, or undefined if not found
   */
  public getFontByChar(char: string): BaseFont | undefined {
    // Try all fonts until we find one that can render the character
    for (const [, font] of this.loadedFontMap) {
      if (font.hasChar(char)) {
        return font
      }
    }
    return undefined
  }

  /**
   * Gets the text shape for a specific character in the named font only.
   * Does not fall back to bigFont, default fonts, or other loaded fonts.
   * @param char - The character to get the shape for
   * @param fontName - The name of the font to use
   * @param size - The size of the character
   * @returns The text shape for the character, or undefined if not found
   */
  public getCharShape(
    char: string,
    fontName: string,
    size: number
  ): BaseTextShape | undefined {
    const currentFont = this.getFontByName(fontName)
    return currentFont?.getCharShape(char, size)
  }

  /**
   * Resolves a named SHX shape glyph from the specified font.
   */
  public getShapeByName(
    name: string,
    fontName: string,
    size: number
  ): BaseTextShape | undefined {
    const currentFont = this.getFontByName(fontName)
    return currentFont?.getShapeByName(name, size)
  }

  /**
   * Resolves an SHX shape glyph by numeric character code from the specified font.
   */
  public getShapeByCode(
    code: number,
    fontName: string,
    size: number
  ): BaseTextShape | undefined {
    const currentFont = this.getFontByName(fontName)
    return currentFont?.getCodeShape(code, size)
  }

  /**
   * Gets the text shape from the first loaded default font that contains the character.
   * Used after primary and optional bigFont lookups per AutoCAD text-style semantics.
   *
   * When `preferredType` is set, same-type defaults are tried first (preserving
   * {@link defaultFonts} order within each pass), then the other type. This keeps
   * SHX runs on SHX faces and mesh runs on mesh faces before crossing types.
   */
  public getCharShapeFromDefaults(
    char: string,
    size: number,
    preferredType?: FontType
  ): BaseTextShape | undefined {
    const tryDefaults = (typeFilter?: FontType): BaseTextShape | undefined => {
      for (const fontName of this.defaultFonts) {
        const font = this.loadedFontMap.get(fontName.toLowerCase())
        if (!font) {
          continue
        }
        if (typeFilter && font.type !== typeFilter) {
          continue
        }
        const shape = font.getCharShape(char, size)
        if (shape) {
          return shape
        }
      }
      return undefined
    }

    if (!preferredType) {
      return tryDefaults()
    }

    const otherType: FontType = preferredType === 'shx' ? 'mesh' : 'shx'
    return tryDefaults(preferredType) ?? tryDefaults(otherType)
  }

  /**
   * Looks up `char` in every loaded SHX BIGFONT face (and BIGFONT names listed
   * in {@link defaultFonts}), using each face's own scale factor.
   *
   * AutoCAD text styles bind one Big Font file, but when that face's code page
   * cannot represent a glyph (e.g. simplified Chinese on Japanese `bigfont.shx`)
   * viewers still find the character in another available Big Font such as
   * `gbcbig.shx`. A hand-maintained simplified→Japanese character map cannot
   * cover the repertoire; searching loaded BIGFONT faces does.
   *
   * @param char - Character to resolve.
   * @param layoutSize - MTEXT layout height (cap-height), before per-font scale.
   * @param excludeFontName - Optional style Big Font already tried.
   * @returns Shape plus the font that supplied it, or `undefined`.
   */
  public getCharShapeFromLoadedBigfonts(
    char: string,
    layoutSize: number,
    excludeFontName?: string
  ): { shape: BaseTextShape; fontName: string } | undefined {
    const exclude = excludeFontName?.trim().toLowerCase()
    const tried = new Set<string>()

    const tryFont = (
      font: BaseFont,
      fontName: string
    ): { shape: BaseTextShape; fontName: string } | undefined => {
      const key = fontName.toLowerCase()
      if (tried.has(key) || (exclude && key === exclude)) {
        return undefined
      }
      tried.add(key)
      if (font.type !== 'shx') {
        return undefined
      }
      if ((font.data as ShxFontData).header?.fontType !== ShxFontType.BIGFONT) {
        return undefined
      }
      if (!font.hasChar(char)) {
        return undefined
      }
      const size = layoutSize * (font.getScaleFactor() || 1)
      const shape = font.getCharShape(char, size)
      if (!shape) {
        return undefined
      }
      return { shape, fontName }
    }

    // Prefer configured default faces (e.g. gbcbig) over arbitrary load order.
    for (const fontName of this.defaultFonts) {
      const font = this.loadedFontMap.get(fontName.toLowerCase())
      if (!font) {
        if (this.lazyFontLoading) {
          void this.requestFont(fontName)
        }
        continue
      }
      const hit = tryFont(font, fontName)
      if (hit) {
        return hit
      }
    }

    for (const [name, font] of this.loadedFontMap) {
      const hit = tryFont(font, name)
      if (hit) {
        return hit
      }
    }

    return undefined
  }

  /**
   * Horizontal BIGFONT cell width at `layoutSize` for the named face, or
   * `undefined` when the face is missing / not a BIGFONT.
   */
  public getBigfontCellWidth(
    fontName: string,
    layoutSize: number
  ): number | undefined {
    const font = this.getFontByName(fontName, false)
    if (
      !font ||
      font.type !== 'shx' ||
      !(font instanceof ShxFont) ||
      (font.data as ShxFontData).header?.fontType !== ShxFontType.BIGFONT
    ) {
      return undefined
    }
    const size = layoutSize * (font.getScaleFactor() || 1)
    return font.getFontMetrics(size).cellWidth
  }

  /**
   * Gets the text shape from configured GDT / symbol fonts (e.g. `amgdt.shx`)
   * by font-internal character code.
   *
   * AutoCAD `%%` symbols resolve against SHX code points (e.g. 126, 129, 132),
   * not Unicode text semantics. Use {@link BaseFont.getCodeShape} so BIGFONT and
   * Unicode SHX fonts are queried consistently.
   */
  public getCodeShapeFromSymbolFonts(
    code: number,
    size: number
  ): BaseTextShape | undefined {
    for (const fontName of this.symbolFonts) {
      const font = this.loadedFontMap.get(fontName.toLowerCase())
      if (!font) {
        if (this.lazyFontLoading) {
          void this.requestFont(fontName)
        }
        continue
      }
      const shape = font.getCodeShape(code, size)
      if (shape) {
        return shape
      }
    }
    return undefined
  }

  /**
   * Gets the scale factor for a specific font
   * @param fontName - The name of the font
   * @returns The scale factor for the font, or 1 if the font is not found
   */
  getFontScaleFactor(fontName: string) {
    const font = this.getFontByName(fontName, false)
    return font ? font.getScaleFactor() : 1
  }

  /**
   * Gets type of the specific font
   * @param fontName - The name of the font
   * @returns The type of the font. If the specified font can't be found, `undefined` is returned
   */
  getFontType(fontName: string): FontType | undefined {
    return this.getFontByName(fontName, false)?.type
  }

  /**
   * Gets the type of the SHX font. Such as BIGFONT, SHAPES, UNIFONT.
   * @param fontName - The name of the font
   * @returns The type of the SHX font, or undefined if the specified font is not a SHX font
   */
  getShxFontType(fontName: string): ShxFontType | undefined {
    const font = this.getFontByName(fontName, false)
    return font?.type === 'shx'
      ? (font.data as ShxFontData).header.fontType
      : undefined
  }

  /**
   * Gets the shape to display when a character is not found
   * @param size - The size of the shape
   * @returns The shape for the not found indicator, or undefined if not available
   */
  getNotFoundTextShape(size: number) {
    for (const [, font] of this.loadedFontMap) {
      const s = font.getNotFoundTextShape(size)
      if (s) return s
    }
    return
  }

  /**
   * Checks if a font is already loaded in the system
   * @param fontName - The name of the font to check
   * @returns True if the font is loaded, false otherwise
   */
  isFontLoaded(fontName: string): boolean {
    const key = this.normalizeFontName(fontName)
    return !!key && this.loadedFontMap.has(key)
  }

  /**
   * Applies a missed-font report from another isolate (e.g. a web worker).
   * Updates {@link missedFonts} and dispatches {@link events.fontNotFound} on
   * first sighting. Does not call {@link requestFont} — the remote isolate owns loading.
   */
  applyRemoteFontNotFound(fontName: string, count: number = 1): void {
    if (!fontName) {
      return
    }
    const prev = this.missedFonts[fontName] ?? 0
    this.missedFonts[fontName] = Math.max(prev, count)
    if (prev === 0) {
      this.events.fontNotFound.dispatch({
        fontName,
        count: this.missedFonts[fontName]
      })
    }
  }

  /**
   * Clears a missed-font entry after a remote isolate reports the font loaded.
   * Call before dispatching {@link events.fontLoaded} on the main thread.
   */
  applyRemoteFontLoaded(fontName: string): void {
    if (!fontName) {
      return
    }
    this.clearMissedFontEntry(fontName)
    const key = fontName.toLowerCase()
    this.fontRequestFailed.delete(key)
    this.fontRequestAbsent.delete(key)
  }

  /**
   * Replaces session-scoped missed-font bookkeeping without dispatching events.
   * Entries for faces that are already loaded are dropped.
   */
  replaceMissedFonts(fonts: Record<string, number>): void {
    const next: Record<string, number> = {}
    for (const [name, count] of Object.entries(fonts ?? {})) {
      if (!name || this.isFontLoaded(name)) {
        continue
      }
      next[name] = count
    }
    this.missedFonts = next
  }

  /**
   * Clears {@link missedFonts}. Does not unload faces or cancel in-flight loads.
   */
  clearMissedFonts(): void {
    this.missedFonts = {}
  }

  /**
   * Strips a trailing `.ttf` / `.otf` / `.woff` / `.shx` extension when present.
   * Matches the normalization used by {@link getFontByName}.
   */
  private stripFontFileExtension(fontName: string): string {
    if (!fontName) {
      return fontName
    }
    const dotIndex = fontName.lastIndexOf('.')
    if (
      dotIndex > 0 &&
      (dotIndex === fontName.length - 4 || dotIndex === fontName.length - 5)
    ) {
      return fontName.substring(0, dotIndex)
    }
    return fontName
  }

  /**
   * Removes {@link missedFonts} entries whose name matches `fontName`
   * case-insensitively (CAD style names and loaded face names often differ in case).
   */
  private clearMissedFontEntry(fontName: string): void {
    const key = fontName.toLowerCase()
    for (const name of Object.keys(this.missedFonts)) {
      if (name.toLowerCase() === key) {
        delete this.missedFonts[name]
      }
    }
  }

  /**
   * Records a font that was requested but not found
   * @param fontName - The name of the font that was not found
   * @param scheduleLoad - When true (default), also {@link requestFont} on first miss if lazy loading is on
   */
  private recordMissedFonts(fontName: string, scheduleLoad: boolean = true) {
    if (fontName) {
      if (!this.missedFonts[fontName]) {
        this.missedFonts[fontName] = 0
      }
      this.missedFonts[fontName]++
      // Dispatch / schedule once per miss cycle so glyph loops do not spam.
      if (this.missedFonts[fontName] === 1) {
        this.events.fontNotFound.dispatch({
          fontName: fontName,
          count: this.missedFonts[fontName]
        })
        if (scheduleLoad && this.lazyFontLoading) {
          void this.requestFont(fontName)
        }
      }
    }
  }

  /**
   * Adds catalog / `fonts.json` names onto a font instance.
   */
  private applyCatalogNames(font: BaseFont, names: readonly string[]) {
    names.forEach(name => {
      if (name) {
        font.names.add(name)
      }
    })
  }

  /**
   * Ensures an already-loaded primary face is also addressable under the
   * current catalog names. Needed when IndexedDB still has an older alias
   * list (e.g. `noto-sans-kr` cached before `malgun` was added) or when the
   * binary was loaded under the file basename first.
   */
  private ensureCatalogAliases(
    primaryName: string,
    names: readonly string[]
  ): void {
    const font =
      this.loadedFontMap.get(primaryName.toLowerCase()) ??
      names
        .map(name => this.loadedFontMap.get(name.toLowerCase()))
        .find((entry): entry is BaseFont => entry != null)
    if (!font) {
      return
    }
    this.applyCatalogNames(font, names)
    this.registerFontInMap(primaryName, font)
  }

  /**
   * Merges catalog / primary names into an existing IndexedDB alias list so
   * cold starts after `getAllFontsFromCache` pick up newly added style names.
   */
  private async persistCatalogAliases(
    fontName: string,
    catalogNames: readonly string[]
  ): Promise<void> {
    if (!this.enableFontCache) {
      return
    }
    const data = await FontCacheManager.instance.get(fontName)
    if (!data) {
      return
    }
    const mergedAlias = [
      ...new Set([...(data.alias ?? []), ...catalogNames, fontName])
    ]
    const previous = data.alias ?? []
    if (
      mergedAlias.length === previous.length &&
      mergedAlias.every(name => previous.includes(name))
    ) {
      return
    }
    await FontCacheManager.instance.set(fontName, {
      ...data,
      alias: mergedAlias
    })
  }

  /**
   * Clears miss / failed-request bookkeeping for a primary name and aliases
   * so a later alias request is not permanently blocked after the binary
   * loaded under a different key.
   */
  private clearRequestStateForNames(names: readonly string[]) {
    for (const name of names) {
      if (!name) {
        continue
      }
      this.clearMissedFontEntry(name)
      const key = name.toLowerCase()
      this.fontRequestFailed.delete(key)
      this.fontRequestAbsent.delete(key)
    }
  }

  /**
   * Loads a single font
   * @param fontInfo - The matadata of the font to be loaded
   */
  private async loadFont(fontInfo: FontInfo) {
    const fileName = getFileName(fontInfo.file)
    if (!fileName) {
      throw new Error(`Invalid font file name: ${fontInfo.file}`)
    }

    const fontData = this.fontInfoToFontData(fontInfo)
    const fontName = fontData.name
    const catalogNames = fontInfo.name ?? []

    // Primary file may already be in memory without the latest catalog
    // aliases — still register them so style names like `malgun` resolve.
    if (this.isFontLoaded(fontData.name)) {
      this.ensureCatalogAliases(fontName, catalogNames)
      this.clearRequestStateForNames([fontName, ...catalogNames])
      // Do not await IndexedDB on the already-loaded hot path — thousands of
      // open-time MTEXT awaits previously serialized on persistCatalogAliases.
      void this.persistCatalogAliases(fontName, catalogNames).catch(() => {
        // Alias persistence is best-effort. A failed write must not surface as
        // an unhandled rejection on the already-loaded path.
      })
      return
    }

    const epoch = this.loadEpoch
    // Sliced faces carry no font program in IndexedDB and must not be parsed
    // as one; try the manifest + slices path before the legacy whole font.
    if (
      this.canLoadSlicedFont(fontInfo) &&
      (await this.loadSlicedFont(
        fontInfo,
        fontData,
        fontName,
        catalogNames,
        epoch
      ))
    ) {
      return
    }

    let cached = this.enableFontCache
      ? await FontCacheManager.instance.get(fontName)
      : undefined
    if (epoch !== this.loadEpoch) {
      return
    }
    // Legacy whole-program path cannot use a sliced manifest. Drop it whenever
    // we are not taking the sliced route (feature off, unsupported env, or
    // loadSlicedFont failed) so a stale build cannot register as a face.
    if (cached?.sliced) {
      await this.dropCachedSlicedFont(fontName)
      cached = undefined
    }
    let loadedFromCache = false
    if (cached) {
      // Yield so open-time entity convert can keep draining between parses.
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      if (epoch !== this.loadEpoch) {
        return
      }
      if (this.isFontLoaded(fontName)) {
        this.ensureCatalogAliases(fontName, catalogNames)
        this.clearRequestStateForNames([fontName, ...catalogNames])
        await this.persistCatalogAliases(fontName, catalogNames)
        return
      }
      try {
        const font = this.createFontFromData(cached)
        if (font) {
          // Prefer current fonts.json names over stale IndexedDB alias lists.
          this.applyCatalogNames(font, catalogNames)
          this.registerFontInMap(fontName, font)
          await this.warmSlicedFont(font)
          await this.persistCatalogAliases(fontName, catalogNames)
          loadedFromCache = true
        }
      } catch {
        // Corrupt / schema-stale IndexedDB entry — drop it and fetch again.
        try {
          await FontCacheManager.instance.delete(fontName)
        } catch {
          // Ignore cache deletion errors; network fetch is the recovery path.
        }
      }
    }
    if (!loadedFromCache && !this.isFontLoaded(fontName)) {
      const buffer = (await this.loader.loadAsync(fontInfo.url)) as ArrayBuffer
      if (epoch !== this.loadEpoch) {
        return
      }
      fontData.data = buffer
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      if (epoch !== this.loadEpoch) {
        return
      }
      if (this.isFontLoaded(fontName)) {
        this.ensureCatalogAliases(fontName, catalogNames)
        this.clearRequestStateForNames([fontName, ...catalogNames])
        await this.persistCatalogAliases(fontName, catalogNames)
        return
      }
      const font = FontFactory.instance.createFont(fontData)
      if (font) {
        this.applyCatalogNames(font, catalogNames)
        this.registerFontInMap(fontName, font)
        if (this.enableFontCache) {
          await FontCacheManager.instance.set(fontName, fontData)
        }
      }
    }

    if (epoch !== this.loadEpoch || !this.isFontLoaded(fontName)) {
      return
    }
    this.clearRequestStateForNames([fontName, ...catalogNames])
    this.events.fontLoaded.dispatch({
      fontName: fontName
    })
  }

  /**
   * Requests the glyph slices needed to draw `text` with sliced mesh faces.
   *
   * Each character is attributed to the named faces (style / inline fonts)
   * that contain it, else to the first loaded default face that does —
   * mirroring how layout resolves glyphs. Layout itself never waits: sliced
   * faces lay out from manifest metrics. Await the result before building
   * geometry when the first paint must show real outlines.
   *
   * @param text - Raw text (formatting codes are harmless; their ASCII lives
   *   in the first, preloaded slice).
   * @param fontNames - Style and inline font names used by the text.
   * @returns A promise for the missing slices, or `undefined` when nothing is
   *   missing (no allocation on the hot open path).
   */
  requestGlyphs(
    text: string,
    fontNames: readonly string[]
  ): Promise<void> | undefined {
    if (!text || this.slicedFonts.size === 0) return undefined
    let named: BaseFont[] | undefined
    let defaults: BaseFont[] | undefined
    let perFont: Map<MeshFont, string[]> | undefined

    const need = (font: BaseFont, char: string) => {
      if (
        font instanceof MeshFont &&
        font.hasSlicedGlyphs &&
        !font.isGlyphResident(char)
      ) {
        perFont ??= new Map()
        const chars = perFont.get(font)
        if (chars) chars.push(char)
        else perFont.set(font, [char])
      }
    }

    for (const char of text) {
      if (char <= ' ') continue
      if (!named) {
        named = []
        for (const name of fontNames) {
          const font = this.loadedFontMap.get(this.normalizeFontName(name))
          if (font && !named.includes(font)) named.push(font)
        }
      }
      let covered = false
      for (const font of named) {
        if (font.hasChar(char)) {
          covered = true
          need(font, char)
        }
      }
      if (covered) continue
      if (!defaults) {
        defaults = []
        for (const name of this.defaultFonts) {
          const font = this.loadedFontMap.get(name.toLowerCase())
          if (font && !defaults.includes(font)) defaults.push(font)
        }
      }
      for (const font of defaults) {
        if (font.hasChar(char)) {
          need(font, char)
          break
        }
      }
    }

    if (!perFont) return undefined
    let waits: Promise<void>[] | undefined
    for (const [font, chars] of perFont) {
      const wait = font.requestGlyphs(chars)
      if (wait) (waits ??= []).push(wait)
    }
    return waits ? Promise.all(waits).then(() => undefined) : undefined
  }

  /**
   * Creates a font from catalog / IndexedDB data, routing sliced faces (whose
   * `data` is a manifest, not a font program) to the sliced constructor.
   */
  private createFontFromData(fontData: FontData): BaseFont {
    if (fontData.sliced && !isSlicedMeshFontData(fontData.data)) {
      if (!(fontData.data instanceof ArrayBuffer)) {
        throw new Error(`Sliced face '${fontData.name}' has no manifest`)
      }
      return this.createSlicedFont(fontData, fontData.sliced, fontData.data)
    }
    return FontFactory.instance.createFont(fontData)
  }

  /**
   * Builds a {@link MeshFont} backed by a manifest and lazily fetched slices.
   */
  private createSlicedFont(
    fontData: FontData,
    layout: FontSliceLayout,
    manifestBytes: ArrayBuffer
  ): MeshFont {
    const manifest: SlicedFontManifest = parseSlicedFontManifest(manifestBytes)
    if (manifest.sliceCount !== layout.count) {
      throw new Error(
        `Sliced face '${fontData.name}' manifest lists ${manifest.sliceCount} slices, catalog ${layout.count}`
      )
    }
    const fontName = fontData.name
    const payload: SlicedMeshFontData = {
      manifest,
      manifestBytes: manifestBytes.byteLength,
      loadSlice: index => this.loadFontSlice(fontName, layout, index)
    }
    return FontFactory.instance.createFont({
      ...fontData,
      data: payload
    }) as MeshFont
  }

  /**
   * Removes a sliced face's IndexedDB manifest and glyph slices. Used when
   * falling back to the whole-program path or when the catalog build id
   * changed, so a later failure cannot resurrect the stale entry.
   */
  private async dropCachedSlicedFont(fontName: string): Promise<void> {
    try {
      await FontCacheManager.instance.delete(fontName)
    } catch {
      // Ignore cache deletion errors; network fetch is the recovery path.
    }
  }

  /**
   * Warms the Latin / `?` slice for a sliced face loaded from cache so the
   * first paint matches the network path (which awaits `requestGlyphs('?A')`).
   */
  private async warmSlicedFont(font: BaseFont): Promise<void> {
    if (!(font instanceof MeshFont) || !font.hasSlicedGlyphs) {
      return
    }
    const warm = font.requestGlyphs('?A')
    if (warm) {
      await warm
    }
  }

  /**
   * True when `fontInfo` offers a sliced layout this client can load here.
   */
  private canLoadSlicedFont(fontInfo: FontInfo): boolean {
    return (
      this.enableSlicedFonts &&
      typeof fetch === 'function' &&
      typeof DecompressionStream !== 'undefined' &&
      this.resolveSliceLayout(fontInfo) != null
    )
  }

  /**
   * Returns the catalog layout with absolute manifest / slice URLs. Loaders
   * other than {@link DefaultFontLoader} may leave them unresolved; derive
   * them from the face URL, which ends with the catalog file name.
   */
  private resolveSliceLayout(fontInfo: FontInfo): FontSliceLayout | undefined {
    const layout = fontInfo.sliced
    if (!isSupportedSliceLayout(layout)) return undefined
    if (layout.manifestUrl && layout.slicesUrl) {
      return { ...layout }
    }
    const url = fontInfo.url ?? ''
    if (!fontInfo.file || !url.endsWith(fontInfo.file)) return undefined
    const base = url.slice(0, url.length - fontInfo.file.length)
    return {
      ...layout,
      manifestUrl: base + layout.manifest,
      slicesUrl: base + layout.slices
    }
  }

  /**
   * Loads a face from its manifest. Returns true when the load is settled
   * (registered, already present, or superseded by a release); false lets
   * the caller fall back to the whole `.woff` program.
   */
  private async loadSlicedFont(
    fontInfo: FontInfo,
    fontData: FontData,
    fontName: string,
    catalogNames: readonly string[],
    epoch: number
  ): Promise<boolean> {
    const layout = this.resolveSliceLayout(fontInfo)
    if (!layout) return false
    try {
      let manifestBytes: ArrayBuffer | undefined
      let fromCache = false
      if (this.enableFontCache) {
        try {
          const cached = await FontCacheManager.instance.get(fontName)
          if (
            cached?.sliced?.id === layout.id &&
            cached.data instanceof ArrayBuffer
          ) {
            manifestBytes = cached.data
            fromCache = true
          } else if (cached) {
            // Rebuilt face or a legacy whole-font entry: drop the fonts-store
            // record and its slices so a failed network fetch cannot fall
            // through and re-register a stale sliced manifest.
            await this.dropCachedSlicedFont(fontName)
          }
        } catch {
          // IndexedDB unavailable: download instead.
        }
      }
      if (epoch !== this.loadEpoch) return true

      if (!manifestBytes) {
        const raw = await fetchBytes(layout.manifestUrl!)
        this.slicedFontStats.manifestRequests++
        this.slicedFontStats.manifestBytes += raw.byteLength
        manifestBytes = await decompressGzip(raw, layout.manifestUrl!)
        if (epoch !== this.loadEpoch) return true
      }

      if (this.isFontLoaded(fontName)) {
        this.ensureCatalogAliases(fontName, catalogNames)
        this.clearRequestStateForNames([fontName, ...catalogNames])
        return true
      }

      const slicedData: FontData = {
        ...fontData,
        data: manifestBytes,
        sliced: layout
      }
      const font = this.createSlicedFont(slicedData, layout, manifestBytes)
      // '?' (the not-found shape) and Latin share the first slice; parse it
      // before announcing the face so mixed-script text paints at once.
      const warm = font.requestGlyphs('?A')
      if (warm) await warm
      if (epoch !== this.loadEpoch) return true
      if (this.isFontLoaded(fontName)) {
        this.ensureCatalogAliases(fontName, catalogNames)
        this.clearRequestStateForNames([fontName, ...catalogNames])
        return true
      }

      this.applyCatalogNames(font, catalogNames)
      this.registerFontInMap(fontName, font)
      if (this.enableFontCache && !fromCache) {
        try {
          // Keeps the resolved slice URLs so cache-only loads can fetch more.
          await FontCacheManager.instance.set(fontName, slicedData)
        } catch {
          // Cache writes are best-effort.
        }
      }
    } catch {
      return false
    }

    if (epoch !== this.loadEpoch || !this.isFontLoaded(fontName)) {
      return true
    }
    this.clearRequestStateForNames([fontName, ...catalogNames])
    this.events.fontLoaded.dispatch({ fontName })
    return true
  }

  /**
   * Returns one gunzipped glyph slice, from IndexedDB when cached.
   */
  private async loadFontSlice(
    fontName: string,
    layout: FontSliceLayout,
    index: number
  ): Promise<ArrayBuffer | undefined> {
    const key = FontCacheManager.sliceKey(fontName, layout.id, index)
    if (this.enableFontCache) {
      try {
        const hit = await FontCacheManager.instance.getSlice(key)
        if (hit) {
          this.slicedFontStats.sliceCacheHits++
          return hit
        }
      } catch {
        // Fall through to the network.
      }
    }
    const url = formatSlicePath(layout.slicesUrl ?? layout.slices, index)
    let data: ArrayBuffer
    try {
      const raw = await fetchBytes(url)
      this.slicedFontStats.sliceRequests++
      this.slicedFontStats.sliceBytes += raw.byteLength
      data = await decompressGzip(raw, url)
    } catch {
      this.slicedFontStats.sliceFailures++
      return undefined
    }
    if (this.enableFontCache) {
      void FontCacheManager.instance
        .setSlice({ key, fontName, buildId: layout.id, index, data })
        .catch(() => undefined)
    }
    return data
  }

  /**
   * Routes slice arrivals of a registered sliced face to events. Text drawn
   * with placeholders is invalidated and announced through `fontLoaded`
   * (coalesced per face) so hosts that redraw on late fonts pick it up.
   */
  private wireSlicedFont(fontName: string, font: MeshFont) {
    if (this.slicedFonts.has(font)) return
    this.slicedFonts.add(font)
    const epoch = this.loadEpoch
    font.onGlyphsLoaded = (_font, slice, drawnWhilePending) => {
      if (epoch !== this.loadEpoch) return
      if (drawnWhilePending) {
        this.renderStateVersion++
      }
      this.events.sliceLoaded.dispatch({ fontName, slice, drawnWhilePending })
      if (drawnWhilePending && !this.slicedNotifyTimers.has(fontName)) {
        this.slicedNotifyTimers.set(
          fontName,
          setTimeout(() => {
            this.slicedNotifyTimers.delete(fontName)
            if (epoch === this.loadEpoch) {
              this.events.fontLoaded.dispatch({ fontName })
            }
          }, 0)
        )
      }
    }
  }

  private clearSlicedNotifications() {
    for (const timer of this.slicedNotifyTimers.values()) {
      clearTimeout(timer)
    }
    this.slicedNotifyTimers.clear()
    this.slicedFonts.clear()
  }

  private fontInfoToFontData(fontInfo: FontInfo) {
    const fontName = getFileNameWithoutExtension(fontInfo.file).toLowerCase()
    const type = ['ttf', 'otf', 'woff'].includes(fontInfo.type)
      ? 'mesh'
      : fontInfo.type
    return {
      name: fontName,
      alias: fontInfo.name,
      type: type,
      encoding: fontInfo.encoding
    } as FontData
  }

  /**
   * Loads all fonts from the cache
   */
  async getAllFontsFromCache() {
    if (this.loadedFontMap.size !== 0) {
      return
    }
    const fontFileDatas = await FontCacheManager.instance.getAll()
    for (const fontFileData of fontFileDatas) {
      const { name } = fontFileData
      if (this.fileNames && !this.fileNames.includes(name)) {
        continue
      }
      // Skip sliced manifests when sliced loading is off; loadFont will fetch
      // the whole program on demand instead of registering a slice-backed face.
      if (fontFileData.sliced && !this.enableSlicedFonts) {
        continue
      }
      try {
        const font = this.createFontFromData(fontFileData)
        this.registerFontInMap(name, font)
        await this.warmSlicedFont(font)
      } catch {
        // Corrupt / schema-stale entry — drop and let a later load refetch.
        try {
          await FontCacheManager.instance.delete(name)
        } catch {
          // Best-effort.
        }
      }
    }
  }

  private cachedFontDataToFontInfo(data: FontData): FontInfo {
    const file = `${data.name}.${data.type === 'shx' ? 'shx' : 'ttf'}`
    const names =
      data.alias && data.alias.length > 0 ? [...data.alias] : [data.name]
    return {
      name: names,
      file,
      type: data.type,
      url: '',
      encoding: data.encoding,
      source: 'cache'
    }
  }

  private resolveUploadedFontType(fileName: string): FontType | undefined {
    const ext = getExtension(fileName).toLowerCase()
    if (ext === 'shx') {
      return 'shx'
    }
    if (['ttf', 'otf', 'woff'].includes(ext)) {
      return 'mesh'
    }
    return undefined
  }

  private buildUploadedFontAliases(
    fontName: string,
    fileName: string,
    aliases?: string[]
  ): string[] {
    const names = new Set<string>()
    names.add(fontName)
    names.add(getFileNameWithoutExtension(fileName))
    aliases?.forEach(alias => {
      if (alias) {
        names.add(alias)
      }
    })
    return [...names]
  }

  /**
   * Registers a loaded font under its primary name and all aliases.
   */
  private registerFontInMap(primaryName: string, font: BaseFont) {
    let changed = false
    const register = (name: string) => {
      const key = name.toLowerCase()
      if (!key) {
        return
      }
      if (this.loadedFontMap.get(key) !== font) {
        changed = true
      }
      this.loadedFontMap.set(key, font)
      this.fontCacheLookupMisses.delete(key)
      this.rememberFontType(key, font.type)
    }
    register(primaryName)
    font.names.forEach(name => register(name))
    if (font instanceof MeshFont && font.hasSlicedGlyphs) {
      this.wireSlicedFont(primaryName, font)
    }
    // One bump per registration, and only when the usable face set changes —
    // alias fan-out must not thrash the MText layout cache key.
    if (changed) {
      this.renderStateVersion++
    }
  }

  /**
   * Gets a record of all unsupported characters across all loaded fonts
   * @returns A record mapping unsupported characters to their occurrence count
   */
  public getUnsupportedChar() {
    for (const [, font] of this.loadedFontMap) {
      Object.assign(this.unsupportedChars, font.unsupportedChars)
    }
    return this.unsupportedChars
  }

  /**
   * Releases loaded fonts from memory.
   *
   * - If no argument is provided, all loaded fonts are released and the font map is cleared.
   * - If a font name is provided, only that specific font is released from the font map.
   *
   * Disposes per-font caches before dropping references so released resources are
   * not retained and are excluded from {@link estimateMemoryUsage}.
   *
   * This is useful for freeing up memory, especially when working with large font files (e.g., Chinese mesh fonts).
   * Notes: Based on testing, one Chinese mesh font file may take 40M memory.
   *
   * @param fontToRelease - (Optional) The name of the font to release. If omitted, all fonts are released.
   * @returns `true` if the operation succeeded (all fonts released or the specified font was found and deleted), `false` if the specified font was not found.
   */
  release(fontToRelease?: string) {
    if (fontToRelease == null) {
      const uniqueFonts = new Set(this.loadedFontMap.values())
      for (const font of uniqueFonts) {
        font.dispose?.()
      }
      this.loadedFontMap.clear()
      this.fontTypeByName.clear()
      this.fontRequestInFlight.clear()
      this.fontRequestFailed.clear()
      this.fontRequestAbsent.clear()
      this.fontCacheLookupMisses.clear()
      this.missedFonts = {}
      this.clearSlicedNotifications()
      this.loadEpoch++
      this.renderStateVersion++
      return true
    }
    const font = this.loadedFontMap.get(fontToRelease.toLowerCase())
    if (!font) {
      return false
    }
    font.dispose?.()
    if (font instanceof MeshFont) {
      this.slicedFonts.delete(font)
    }
    this.renderStateVersion++
    for (const [key, value] of this.loadedFontMap) {
      if (value === font) {
        this.loadedFontMap.delete(key)
        this.fontTypeByName.delete(key)
      }
    }
    return true
  }

  /**
   * Estimates memory used by loaded fonts in this isolate.
   *
   * Font aliases that point at the same instance are counted once.
   * Does not include IndexedDB blobs or other isolates (workers).
   *
   * @param options - Optional isolate id, material stats, and in-flight request count.
   */
  estimateMemoryUsage(options?: {
    id?: string
    materials?: MaterialMemoryStats
    inFlightRequests?: number
  }): IsolateMemoryStats {
    const uniqueFonts = new Set<BaseFont>()
    for (const font of this.loadedFontMap.values()) {
      uniqueFonts.add(font)
    }

    const fonts = Array.from(uniqueFonts).map(font =>
      font.estimateMemoryUsage()
    )
    const materials = options?.materials ?? emptyMaterialStats()
    const fontsBytes = fonts.reduce((sum, font) => sum + font.estimatedBytes, 0)

    return {
      id: options?.id ?? 'main',
      inFlightRequests: options?.inFlightRequests,
      fonts,
      materials,
      totalEstimatedBytes: fontsBytes + materials.estimatedBytes
    }
  }
}
