import { FontCacheManager } from '../cache'
import { DefaultFontsPreset, FontLoadStatus, FontManager } from '../font'
import {
  collectIsolateMemoryStats,
  type MemoryUsageReport,
  readJsHeapStats,
  TextRenderProfiler,
  type TextRenderProfileSnapshot
} from '../memory'
import { StyleManager } from '../renderer'
import {
  ColorSettings,
  createDefaultColorSettings,
  MTextData,
  ShapeData,
  TextStyle
} from '../renderer/types'
import { MTextBaseRenderer, MTextObject } from './baseRenderer'
import { MainThreadRenderer } from './mainThreadRenderer'
import { WebWorkerRenderer, WebWorkerRendererConfig } from './webWorkerRenderer'

export type RenderMode = 'main' | 'worker'

/**
 * Unified renderer that can work in both main thread and web worker modes
 */
export class UnifiedRenderer {
  private webWorkerRenderer: WebWorkerRenderer | null = null
  private mainThreadRenderer: MainThreadRenderer
  private renderer: MTextBaseRenderer
  private defaultMode: RenderMode
  private workerConfig: WebWorkerRendererConfig
  private webWorkerConfigured = false
  /** Last lazyFontLoading value pushed to the worker pool, if any. */
  private workerLazyFontLoading: boolean | null = null
  /** Last awaitFontsBeforeDraw value pushed to the worker pool, if any. */
  private workerAwaitFontsBeforeDraw: boolean | null = null
  /** Last enableSlicedFonts value pushed to the worker pool, if any. */
  private workerEnableSlicedFonts: boolean | null = null
  /** Last font base URL pushed to the worker pool, if any. */
  private workerFontUrl: string | null = null
  /**
   * Constructor
   *
   * @param defaultMode - Default rendering mode. Default is 'main' which means rendering in main thread.
   * @param workerConfig - Configuration options for WebWorkerRenderer which is used
   *                     when render mode is 'worker'.
   */
  constructor(
    defaultMode: RenderMode = 'main',
    workerConfig: WebWorkerRendererConfig = {}
  ) {
    this.defaultMode = defaultMode
    this.workerConfig = workerConfig
    this.mainThreadRenderer = new MainThreadRenderer()
    this.renderer = this.mainThreadRenderer
    if (defaultMode === 'worker') {
      this.renderer = this.ensureWebWorkerRenderer()
    }
  }

  private ensureWebWorkerRenderer(): WebWorkerRenderer {
    if (!this.webWorkerRenderer) {
      this.webWorkerRenderer = new WebWorkerRenderer(this.workerConfig)
      this.webWorkerRenderer.styleManager = this.mainThreadRenderer.styleManager
      this.webWorkerConfigured = false
    }
    return this.webWorkerRenderer
  }

  private async activateWebWorkerRenderer(): Promise<WebWorkerRenderer> {
    const renderer = this.ensureWebWorkerRenderer()
    if (!this.webWorkerConfigured) {
      await renderer.setDefaultFonts(
        [...FontManager.instance.defaultFonts],
        [...FontManager.instance.symbolFonts]
      )
      this.webWorkerConfigured = true
    }
    const fontUrl = FontManager.instance.baseUrl
    if (fontUrl && this.workerFontUrl !== fontUrl) {
      await renderer.setFontUrl(fontUrl)
      this.workerFontUrl = fontUrl
    }
    const lazy = FontManager.instance.lazyFontLoading
    if (this.workerLazyFontLoading !== lazy) {
      await renderer.setLazyFontLoading(lazy)
      this.workerLazyFontLoading = lazy
    }
    const awaitFonts = FontManager.instance.awaitFontsBeforeDraw
    if (this.workerAwaitFontsBeforeDraw !== awaitFonts) {
      await renderer.setAwaitFontsBeforeDraw(awaitFonts)
      this.workerAwaitFontsBeforeDraw = awaitFonts
    }
    const slicedFonts = FontManager.instance.enableSlicedFonts
    if (this.workerEnableSlicedFonts !== slicedFonts) {
      await renderer.setEnableSlicedFonts(slicedFonts)
      this.workerEnableSlicedFonts = slicedFonts
    }
    return renderer
  }

  /**
   * Sets one new style manager to override the default style manager.
   *
   * Both renderers receive the override so that `syncRenderMText`
   * (which always uses `mainThreadRenderer`) and `asyncRenderMText`
   * (which may use either renderer) produce materials from the same
   * manager.
   *
   * @param value - New style manager
   */
  setStyleManager(value: StyleManager) {
    this.mainThreadRenderer.styleManager = value
    if (this.webWorkerRenderer) {
      this.webWorkerRenderer.styleManager = value
    }
  }

  /**
   * Sets the default rendering mmode
   * @param mode The default rendering mode
   */
  setDefaultMode(mode: RenderMode): void {
    if (this.defaultMode === mode) {
      return
    }
    this.defaultMode = mode
    if (mode === 'worker') {
      this.renderer = this.ensureWebWorkerRenderer()
    } else {
      this.renderer = this.mainThreadRenderer
    }
  }

  /**
   * Set URL to load fonts
   * @param value - URL to load fonts
   */
  async setFontUrl(value: string) {
    // Always update the main-thread catalog so FontManager.instance.baseUrl
    // (used by syncRenderMText and later worker activation) stays aligned.
    await this.mainThreadRenderer.setFontUrl(value)
    if (this.webWorkerRenderer) {
      await this.webWorkerRenderer.setFontUrl(value)
      this.workerFontUrl = value
    }
  }

  /**
   * Get the default rendering mode
   */
  getDefaultMode(): RenderMode {
    return this.defaultMode
  }

  /**
   * Render MText using the current mode asynchronously.
   * @param colorSettings - Optional color context (ByLayer, ByBlock colors).
   * @param mode - Rendering mode used. If undefined, the default rendering mode is used.
   */
  async asyncRenderMText(
    mtextContent: MTextData,
    textStyle: TextStyle,
    colorSettings: ColorSettings = createDefaultColorSettings(),
    mode?: RenderMode
  ): Promise<MTextObject> {
    const effectiveMode = mode ?? this.defaultMode
    if (effectiveMode === 'worker') {
      const renderer = await this.activateWebWorkerRenderer()
      return renderer.asyncRenderMText(mtextContent, textStyle, colorSettings)
    }
    return this.mainThreadRenderer.asyncRenderMText(
      mtextContent,
      textStyle,
      colorSettings
    )
  }

  /**
   * Render MText using the current mode synchronously. Main thread render is always used
   * for this function because web worker renderer doesn't support rendering synchronously.
   * @param colorSettings - Optional color context (ByLayer, ByBlock colors).
   */
  syncRenderMText(
    mtextContent: MTextData,
    textStyle: TextStyle,
    colorSettings: ColorSettings = createDefaultColorSettings()
  ): MTextObject {
    return this.mainThreadRenderer.syncRenderMText(
      mtextContent,
      textStyle,
      colorSettings
    )
  }

  async asyncRenderShape(
    shapeContent: ShapeData,
    textStyle: TextStyle,
    colorSettings: ColorSettings = createDefaultColorSettings(),
    _mode?: RenderMode
  ): Promise<MTextObject> {
    return this.mainThreadRenderer.asyncRenderShape(
      shapeContent,
      textStyle,
      colorSettings
    )
  }

  syncRenderShape(
    shapeContent: ShapeData,
    textStyle: TextStyle,
    colorSettings: ColorSettings = createDefaultColorSettings()
  ): MTextObject {
    return this.mainThreadRenderer.syncRenderShape(
      shapeContent,
      textStyle,
      colorSettings
    )
  }

  /**
   * Sets the default font fallback chain on the active renderer and workers.
   */
  async setDefaultFonts(
    fonts: DefaultFontsPreset | string | readonly string[]
  ): Promise<void> {
    FontManager.instance.setDefaultFonts(fonts)
    if (this.webWorkerRenderer) {
      await this.webWorkerRenderer.setDefaultFonts(
        [...FontManager.instance.defaultFonts],
        [...FontManager.instance.symbolFonts]
      )
      this.webWorkerConfigured = true
    }
  }

  /**
   * Mirrors {@link FontManager.lazyFontLoading} onto the main thread and any
   * existing worker pool.
   */
  async setLazyFontLoading(enabled: boolean): Promise<void> {
    FontManager.instance.lazyFontLoading = enabled
    if (this.webWorkerRenderer) {
      await this.webWorkerRenderer.setLazyFontLoading(enabled)
      this.workerLazyFontLoading = enabled
    }
  }

  /**
   * Mirrors {@link FontManager.awaitFontsBeforeDraw} onto the main thread and
   * any existing worker pool.
   */
  async setAwaitFontsBeforeDraw(enabled: boolean): Promise<void> {
    FontManager.instance.awaitFontsBeforeDraw = enabled
    if (this.webWorkerRenderer) {
      await this.webWorkerRenderer.setAwaitFontsBeforeDraw(enabled)
      this.workerAwaitFontsBeforeDraw = enabled
    }
  }

  /**
   * Mirrors {@link FontManager.enableSlicedFonts} onto the main thread and any
   * existing worker pool.
   */
  async setEnableSlicedFonts(enabled: boolean): Promise<void> {
    FontManager.instance.enableSlicedFonts = enabled
    if (this.webWorkerRenderer) {
      await this.webWorkerRenderer.setEnableSlicedFonts(enabled)
      this.workerEnableSlicedFonts = enabled
    }
  }

  /**
   * Replaces session-scoped missed-font bookkeeping on the main thread and workers.
   * When a worker pool is active, {@link WebWorkerRenderer.replaceMissedFonts}
   * owns the final main-thread map (intersection of worker-filtered results).
   */
  async replaceMissedFonts(fonts: Record<string, number>): Promise<void> {
    if (this.webWorkerRenderer) {
      await this.webWorkerRenderer.replaceMissedFonts(fonts)
      return
    }
    FontManager.instance.replaceMissedFonts(fonts)
  }

  /** Clears session-scoped missed-font bookkeeping on the main thread and workers. */
  async clearMissedFonts(): Promise<void> {
    await this.replaceMissedFonts({})
  }

  /**
   * Enables or disables {@link TextRenderProfiler} on the main thread and worker pool.
   * When enabling, counters are reset for a fresh open-file session.
   */
  async setTextRenderProfilerEnabled(enabled: boolean): Promise<void> {
    const alreadyOn = TextRenderProfiler.enabled
    TextRenderProfiler.setEnabled(enabled)
    // Avoid wiping counters if OPENPROF already enabled profiling and draw
    // has started (async worker ack used to reset mid-open).
    if (enabled && !alreadyOn) {
      TextRenderProfiler.reset()
    }
    if (this.webWorkerRenderer) {
      await this.webWorkerRenderer.setTextRenderProfilerEnabled(enabled)
    }
  }

  /** Resets main-thread text profiler counters (worker deltas merge into main). */
  resetTextRenderProfiler(): void {
    TextRenderProfiler.reset()
  }

  /** Snapshot of merged main + worker text-render timings. */
  getTextRenderProfile(): TextRenderProfileSnapshot {
    return TextRenderProfiler.snapshot()
  }

  /**
   * Returns font names for a predefined default-font preset.
   */
  getDefaultFontsPreset(preset: DefaultFontsPreset): readonly string[] {
    return FontManager.instance.getDefaultFontsPreset(preset)
  }

  /**
   * Returns symbol-font names for a predefined preset.
   */
  getSymbolFontsPreset(preset: DefaultFontsPreset): readonly string[] {
    return FontManager.instance.getSymbolFontsPreset(preset)
  }

  /**
   * Load fonts using the current mode.
   *
   * In worker mode, `options.scope` defaults to `one` (warm a single isolate).
   * Pass `{ scope: 'all' }` only when every worker must have the faces;
   * `loaded` then lists only faces confirmed in every isolate.
   */
  async loadFonts(
    fonts: readonly string[],
    options?: { scope?: 'one' | 'all' }
  ): Promise<{ loaded: string[] }> {
    return this.renderer.loadFonts(fonts, options)
  }

  /**
   * Get available fonts using the current mode
   */
  async getAvailableFonts(): Promise<{ fonts: Array<{ name: string[] }> }> {
    return this.renderer.getAvailableFonts()
  }

  /**
   * Estimates memory used by mtext-renderer across the main thread and workers.
   *
   * @remarks
   * `totalEstimatedBytes` covers **live** isolate memory only (fonts still loaded
   * in memory, caches, materials). IndexedDB font blobs are reported separately
   * under {@link MemoryUsageReport.indexedDbFontCache} and are **not** included
   * in the total — they remain after {@link FontManager.release}. Disposed /
   * released font caches are excluded. Application-held scene graphs are not
   * included. Collecting IndexedDB stats temporarily loads cached blobs into
   * the JS heap.
   */
  async estimateMemoryUsage(): Promise<MemoryUsageReport> {
    const mainThread = collectIsolateMemoryStats(FontManager.instance, {
      id: 'main',
      styleManager: this.mainThreadRenderer.styleManager
    })

    const workers = this.webWorkerRenderer
      ? await this.webWorkerRenderer.estimateMemoryUsage()
      : []

    let indexedDbFontCache: MemoryUsageReport['indexedDbFontCache'] = {
      fontCount: 0,
      sliceCount: 0,
      totalBytes: 0,
      fonts: []
    }
    try {
      indexedDbFontCache = await FontCacheManager.instance.getStorageStats()
    } catch {
      // IndexedDB may be unavailable (Node tests, private mode, etc.)
    }

    const totalEstimatedBytes =
      mainThread.totalEstimatedBytes +
      workers.reduce((sum, worker) => sum + worker.totalEstimatedBytes, 0)

    return {
      collectedAt: Date.now(),
      totalEstimatedBytes,
      mainThread,
      workers,
      indexedDbFontCache,
      jsHeap: readJsHeapStats()
    }
  }

  /**
   * Parse and cache a user-uploaded font file in IndexedDB.
   * Always runs on the main-thread {@link FontManager} so the cache is shared
   * with the web worker renderer.
   */
  async cacheFont(
    data: ArrayBuffer | File,
    fileName?: string,
    aliases?: string[],
    encoding?: string
  ): Promise<FontLoadStatus> {
    return FontManager.instance.cacheFont(data, fileName, aliases, encoding)
  }

  /**
   * Terminate web workers and release their memory.
   *
   * The unified renderer keeps working on the main thread. Workers are
   * recreated lazily the next time worker rendering is requested.
   * Safe to call when no workers were created.
   */
  terminateWorkers(): void {
    this.webWorkerRenderer?.terminate()
    this.webWorkerRenderer = null
    this.webWorkerConfigured = false
    this.workerLazyFontLoading = null
    this.workerAwaitFontsBeforeDraw = null
    this.workerEnableSlicedFonts = null
    this.workerFontUrl = null
    this.renderer = this.mainThreadRenderer
  }

  /**
   * Clean up resources
   */
  destroy(): void {
    this.terminateWorkers()
    this.mainThreadRenderer.destroy()
  }
}
