import {
  getFonts,
  MTextColor,
  MTextContext,
  MTextLineAlignment,
  MTextParagraphAlignment,
  MTextParser
} from '@mlightcad/mtext-parser'
import { ShxFontType } from '@mlightcad/shx-parser'
import * as THREE from 'three'

import { FontManager } from '../font'
import { TextRenderProfiler } from '../memory/textRenderProfiler'
import { buildCharBoxesFromObject } from './charBoxUtils'
import { serializeMTextColor } from './colorUtils'
import {
  DEFAULT_LINE_SPACE_FACTOR,
  DEFAULT_LINE_SPACE_STYLE
} from './constants'
import { resolveMTextWrapWidth } from './mtextDataUtils'
import {
  MTextLayoutCache,
  type MTextLayoutMaterialResolver
} from './mtextLayoutCache'
import {
  detectMTextParagraphValuesScalable,
  MTextFormatOptions,
  MTextProcessor
} from './mtextProcessor'
import { expandPercentControlCodes } from './percentControlCodes'
import { getLiteralPercentSymbolData } from './shxSymbolControlCodes'
import { StyleManager } from './styleManager'
import {
  CharBox,
  CharBoxType,
  ColorSettings,
  createDefaultColorSettings,
  LineLayout,
  MESH_GLYPH_PLACEMENTS_USERDATA,
  type MeshGlyphPlacement,
  MTEXT_BACKGROUND_RENDER_ORDER,
  MTEXT_BACKGROUND_USERDATA,
  MTextAttachmentPoint,
  MTextData,
  MTextFlowDirection,
  MTextLayout,
  MTextLineSpacingStyle,
  Point2d,
  ShapeData,
  TextStyle
} from './types'
import { expandUnicodeEscapes } from './unicodeEscapes'

const _anchorPlacementMatrix = /*@__PURE__*/ new THREE.Matrix4()
const _anchorPlacementTranslation = /*@__PURE__*/ new THREE.Matrix4()
const _anchorPlacementBox = /*@__PURE__*/ new THREE.Box3()
const tempPoint = /*@__PURE__*/ new THREE.Vector3()
const tempPoint2 = /*@__PURE__*/ new THREE.Vector3()
const tempPoint3 = /*@__PURE__*/ new THREE.Vector3()
const AxisX = /*@__PURE__*/ new THREE.Vector3(1, 0, 0)

/**
 * Options for {@link MText.asyncDraw} / {@link Shape.asyncDraw}.
 */
export interface MTextDrawOptions {
  /**
   * Wait for fonts referenced by the content/style to finish loading before
   * building geometry. Default/symbol fallback chains are requested in the
   * background under lazy loading (not awaited) so open-time draws are not
   * blocked on unused preset faces.
   *
   * Defaults to `true` when {@link FontManager.lazyFontLoading} is false, or
   * when {@link FontManager.awaitFontsBeforeDraw} is true. Otherwise fonts are
   * scheduled in the background and the first draw may use fallbacks.
   */
  awaitFonts?: boolean
}

/**
 * Axis-aligned rectangle (plus baseline) describing the **logical MText frame**
 * used to compute attachment-point offsets in {@link MText.loadMText}.
 *
 * @remarks
 * Values are expressed in the same local space as the object returned from layout:
 * X typically spans the declared column width (or measured glyph width when width is
 * non-finite), and Y spans the visible frame height. The frame height prefers the
 * world-space geometry bounding box when it is non-empty so that inter-line leading
 * from line layout does not inflate vertical padding above the first line; otherwise
 * it falls back to the processor’s `totalHeight`.
 *
 * For {@link MTextFlowDirection.BOTTOM_TO_TOP}, the Y interval is built downward from
 * the geometry minimum so vertical anchoring matches inverted flow.
 */
interface AnchorMetrics {
  /** Left edge of the anchoring frame (drawing units). */
  minX: number
  /** Right edge of the anchoring frame (drawing units). */
  maxX: number
  /** Bottom edge of the anchoring frame (drawing units). */
  minY: number
  /** Top edge of the anchoring frame (drawing units). */
  maxY: number
  /**
   * Y coordinate of the **first text line’s bottom** in line-layout space when at
   * least one {@link LineLayout} entry exists; otherwise equals `minY`. Used by
   * baseline attachment points ({@link MTextAttachmentPoint.BaselineLeft}, etc.).
   */
  baselineY: number
}

/**
 * World-oriented 2D extents of laid-out text **after** the anchor translation from
 * {@link MText.calculateAnchorPoint} has been applied, stored on the root group as
 * `userData.logicalBounds` for consumers that need a stable box without per-glyph union.
 *
 * @remarks
 * Coordinates are still in the group’s local space immediately after anchoring; the
 * owning {@link THREE.Object3D} may then be rotated/translated by insertion point and
 * rotation from `MTextData`. These bounds align with the same min/max X/Y used when
 * expanding {@link MText.box} via {@link MText.updateBoxFromObject}.
 */
interface LogicalBounds {
  /** Minimum X of the logically anchored text span. */
  minX: number
  /** Maximum X of the logically anchored text span. */
  maxX: number
  /** Minimum Y of the logically anchored text span. */
  minY: number
  /** Maximum Y of the logically anchored text span. */
  maxY: number
}

/**
 * Represents an AutoCAD MText object in Three.js.
 * This class extends THREE.Object3D to provide MText rendering capabilities,
 * including text layout, alignment, and transformation.
 */
export class MText extends THREE.Object3D {
  /** The text style configuration for this MText object */
  private _style: TextStyle
  /** The flag to indicate whether fonts specified in style are loaded */
  private _fontsInStyleLoaded: boolean
  /** The style manager instance for handling text styles */
  private _styleManager: StyleManager
  /** The font manager instance for handling font operations */
  private _fontManager: FontManager
  /** Color settings used to decided font color */
  private _colorSettings: ColorSettings
  /** The bounding box of the entire MText object */
  private _box: THREE.Box3
  /** Lazily built layout data (line geometry + char boxes). */
  private _layoutData: MTextLayout | undefined
  /**
   * Cached result of {@link MText.getFonts} for {@link _mtextData.text}.
   * Avoids re-parsing control codes on every {@link asyncDraw}.
   */
  private _contentFontNames: string[] | undefined
  /**
   * Memo for {@link needsDefaultFallbackFonts}. `undefined` until first scan;
   * sticky thereafter so open paths do not rescan tens of thousands of times.
   */
  private _needsDefaultFallbackFonts: boolean | undefined
  /**
   * Memo for {@link needsSymbolFallbackFonts}. `undefined` until first scan.
   */
  private _needsSymbolFallbackFonts: boolean | undefined

  /** Raw mtext data to draw on demand */
  private _mtextData: MTextData

  /**
   * Extracts all unique font names used in an MText string.
   * This function searches for font commands in the format \f{fontname}| or \f{fontname}; and returns a set of unique font names.
   * Font names are converted to lowercase to ensure case-insensitive uniqueness.
   *
   * @param mtext - The MText string to analyze for font names
   * @param removeExtension - Whether to remove font file extensions (e.g., .ttf, .shx) from font names. Defaults to false.
   * @returns A Set containing all unique font names found in the MText string, converted to lowercase.
   * SHX pairs such as `\Ftssdeng,hztxt|c134;` contribute both the primary face and the big font.
   * @example
   * ```ts
   * const mtext = "\\fArial.ttf|Hello\\fTimes New Roman.otf|World";
   * const fonts = getFonts(mtext, true);
   * // Returns: Set(2) { "arial", "times new roman" }
   * ```
   */
  static getFonts(mtext: string, removeExtension: boolean = false) {
    const fonts = new Set<string>()
    // Strip extensions after splitting. The parser removes only the suffix of
    // the whole `\f` name, so `\Ftssdeng.shx,hztxt.shx` would otherwise keep
    // `.shx` on the primary face.
    for (const name of getFonts(mtext, false)) {
      for (const part of name.split(',')) {
        let trimmed = part.trim()
        if (!trimmed) continue
        if (removeExtension) {
          trimmed = trimmed.replace(/\.(ttf|otf|woff|shx)$/i, '')
        }
        fonts.add(trimmed)
      }
    }
    return fonts
  }

  /**
   * Creates a new instance of MText.
   * @param text - The MText data containing text content and properties
   * @param style - The text style configuration
   * @param styleManager - The style manager instance
   * @param fontManager - The font manager instance
   * @param colorSettings - Color settings used to decided font color
   */
  constructor(
    text: MTextData,
    style: TextStyle,
    styleManager: StyleManager,
    fontManager: FontManager,
    colorSettings: ColorSettings = createDefaultColorSettings()
  ) {
    super()
    this._style = style
    this._styleManager = styleManager
    this._fontManager = fontManager
    this._colorSettings = {
      byLayerColor: colorSettings.byLayerColor,
      byBlockColor: colorSettings.byBlockColor,
      layer: colorSettings.layer,
      color: colorSettings.color.copy()
    }
    this._box = new THREE.Box3()
    this._layoutData = undefined

    this._mtextData = text

    this._fontsInStyleLoaded = false
  }

  /**
   * Gets the font manager instance associated with this MText object.
   * @returns The FontManager instance
   */
  get fontManager() {
    return this._fontManager
  }

  /**
   * Remove the current object from its parent and release geometry and material resource used
   * by the current object.
   */
  dispose() {
    this.disposeThreeObject(this)
  }

  /**
   * Draw the MText object.
   *
   * With {@link FontManager.lazyFontLoading} and without awaiting fonts, this
   * schedules downloads in the background and builds geometry immediately with
   * current fallbacks — redraw after {@link FontManager.events.fontLoaded} if
   * you need the final faces. Pass `{ awaitFonts: true }` or set
   * {@link FontManager.awaitFontsBeforeDraw} to wait for referenced fonts first.
   */
  async asyncDraw(options?: MTextDrawOptions) {
    // Cache content-font scan — open paths call asyncDraw tens of thousands of
    // times and getFonts() re-parses the whole string each time.
    if (!this._contentFontNames) {
      this._contentFontNames = Array.from(
        MText.getFonts(this._mtextData.text || '', true)
      )
    }
    const contentFonts = this._contentFontNames.slice()
    const styleFonts = this.styleFontNames()

    // Request style faces until they are actually registered; still pass them
    // into coverage scans after that so a CJK bigfont is not "forgotten".
    const fontsToRequest = [
      ...new Set([
        ...contentFonts,
        ...(this._fontsInStyleLoaded ? [] : styleFonts)
      ])
    ]
    const fontsForCoverage = [...new Set([...contentFonts, ...styleFonts])]

    const awaitFonts =
      options?.awaitFonts ??
      (!this._fontManager.lazyFontLoading ||
        this._fontManager.awaitFontsBeforeDraw)

    // Await content/style fonts first. Under awaitFontsBeforeDraw, also await
    // only the fallback subset this text needs (default vs symbol) so Latin
    // drawings never stall on the CJK preset, and %%c never stalls on it
    // either. Unused faces stay fire-and-forget; hosts that redraw on
    // FontManager.events.fontLoaded pick them up.
    // Skip faces already loaded or session-settled (FailedToLoad / NotFound)
    // so open-time draws do not re-await the loader tens of thousands of times.
    const pendingFonts = fontsToRequest.filter(name =>
      this._fontManager.needsFontLoad(name)
    )
    const requested = new Set(fontsToRequest.map(name => name.toLowerCase()))
    const defaultFallbackFonts = [...this._fontManager.defaultFonts].filter(
      name => !requested.has(name.toLowerCase())
    )
    const symbolFallbackFonts = [...this._fontManager.symbolFonts].filter(
      name => !requested.has(name.toLowerCase())
    )
    const fallbackFonts = [
      ...new Set([...defaultFallbackFonts, ...symbolFallbackFonts])
    ]

    if (this._fontManager.lazyFontLoading) {
      if (fontsToRequest.length > 0) {
        // Schedule unused preset faces in the background only when this draw
        // actually waits on content/style fonts — empty first draws should not
        // pull the whole default chain.
        // Overlap the fallback chain with content/style loads when we will
        // await those faces; otherwise kick it off after (or instead).
        const fallbackRequest =
          awaitFonts && pendingFonts.length > 0 && fallbackFonts.length > 0
            ? this._fontManager.requestFonts(fallbackFonts)
            : undefined
        if (awaitFonts && pendingFonts.length > 0) {
          // Skip await entirely when every face is already resident — avoids a
          // microtask per MTEXT on large drawings (10k+ entities).
          if (TextRenderProfiler.enabled) {
            await TextRenderProfiler.timeAsync('requestFontsMs', () =>
              this._fontManager.requestFonts(pendingFonts)
            )
          } else {
            await this._fontManager.requestFonts(pendingFonts)
          }
        } else if (!awaitFonts) {
          void this._fontManager.requestFonts(fontsToRequest)
        }
        // Await only the fallback subset this draw needs. requestFonts
        // dedupes in-flight loads, so awaiting symbol faces alone returns
        // once amgdt is ready even if simkai is still fetching in the
        // overlapped full-chain request.
        // Only scan once own faces are settled: the memoized coverage answer
        // would otherwise latch onto faces that are still loading.
        const awaitFallbackFonts = awaitFonts
          ? this.fallbackFontsToAwait(
              fontsForCoverage,
              defaultFallbackFonts,
              symbolFallbackFonts
            )
          : []
        if (awaitFallbackFonts.length > 0) {
          const wait = () => this._fontManager.requestFonts(awaitFallbackFonts)
          if (TextRenderProfiler.enabled) {
            await TextRenderProfiler.timeAsync('requestFontsMs', wait)
          } else {
            await wait()
          }
          if (!fallbackRequest && fallbackFonts.length > 0) {
            const remainder = fallbackFonts.filter(
              name =>
                !awaitFallbackFonts.some(
                  awaited => awaited.toLowerCase() === name.toLowerCase()
                )
            )
            if (remainder.length > 0) {
              void this._fontManager
                .requestFonts(remainder)
                .catch(() => undefined)
            }
          }
        } else if (fallbackFonts.length > 0) {
          const pending =
            fallbackRequest ?? this._fontManager.requestFonts(fallbackFonts)
          void pending.catch(() => undefined)
        }
      }
    } else if (pendingFonts.length > 0 || fallbackFonts.length > 0) {
      // Non-lazy mode still needs the configured fallbacks available before
      // syncDraw; keep awaiting the full set when not using on-demand loads.
      const toLoad = [...pendingFonts, ...fallbackFonts]
      if (TextRenderProfiler.enabled) {
        await TextRenderProfiler.timeAsync('requestFontsMs', () =>
          this._fontManager.loadFontsByNames(toLoad)
        )
      } else {
        await this._fontManager.loadFontsByNames(toLoad)
      }
    }

    // Only mark style fonts handled once they are actually registered.
    // Otherwise a FailedToLoad / NotFound on first open (CDN race, stale
    // fonts.json) permanently skips re-requesting `malgun` and Hangul stays '?'.
    if (styleFonts.length > 0) {
      const styleFontsReady = styleFonts.every(name =>
        this._fontManager.isFontLoaded(name)
      )
      if (styleFontsReady) {
        this._fontsInStyleLoaded = true
      }
    }

    this.syncDraw()
  }

  /** Style primary / big / extended face names for load + coverage scans. */
  private styleFontNames(): string[] {
    const names: string[] = []
    if (this._style.font) {
      const fontName = this.getFontName(this._style.font)
      if (fontName) names.push(fontName)
    }
    if (this._style.bigFont) {
      const fontName = this.getFontName(this._style.bigFont)
      if (fontName) names.push(fontName)
    }
    if (this._style.extendedFont) {
      const fontName = this.getFontName(this._style.extendedFont)
      if (fontName) names.push(fontName)
    }
    return names
  }

  /**
   * Text with `\U+XXXX` and percent stroke codes expanded the same way
   * {@link loadMText} does before layout, so fallback scans see the characters
   * that will actually be drawn. Named `%%c` / `%%d` / `%%p` tokens stay as-is
   * for the parser's percent-symbol path.
   */
  private drawableText(): string {
    return expandUnicodeEscapes(
      expandPercentControlCodes(this._mtextData.text || '')
    )
  }

  /**
   * Fallback face names this draw should await under
   * {@link FontManager.awaitFontsBeforeDraw}. Default and symbol chains are
   * gated separately so Latin `%%c` never blocks on the CJK preset.
   */
  private fallbackFontsToAwait(
    fontsForCoverage: readonly string[],
    defaultFallbackFonts: readonly string[],
    symbolFallbackFonts: readonly string[]
  ): string[] {
    const names: string[] = []
    if (
      this.needsDefaultFallbackFonts(fontsForCoverage) &&
      defaultFallbackFonts.some(name => this._fontManager.needsFontLoad(name))
    ) {
      names.push(...defaultFallbackFonts)
    }
    if (
      this.needsSymbolFallbackFonts() &&
      symbolFallbackFonts.some(name => this._fontManager.needsFontLoad(name))
    ) {
      for (const name of symbolFallbackFonts) {
        if (!names.some(n => n.toLowerCase() === name.toLowerCase())) {
          names.push(name)
        }
      }
    }
    return names.filter(name => this._fontManager.needsFontLoad(name))
  }

  /**
   * Whether this text needs a {@link FontManager.defaultFonts} face, i.e. it
   * contains a non-symbol character none of its content/style faces can draw.
   * Memoized because open paths call {@link asyncDraw} tens of thousands of
   * times.
   */
  private needsDefaultFallbackFonts(fontNames: readonly string[]): boolean {
    if (this._needsDefaultFallbackFonts === undefined) {
      this._needsDefaultFallbackFonts = this._fontManager.needsFallbackFor(
        this.drawableText(),
        fontNames,
        {
          skipChar: char => getLiteralPercentSymbolData(char) != null,
          primaryFontNames: this.primaryFontNames()
        }
      )
    }
    return this._needsDefaultFallbackFonts
  }

  /**
   * Faces that draw runs as the primary font: the style font plus the part
   * before the comma of each inline `\f` / `\F` family (the part after it is
   * a big font, and an empty part restores the style font).
   */
  private primaryFontNames(): string[] {
    const names = [this.getFontName(this._style.font) ?? '']
    for (const family of getFonts(this._mtextData.text || '', false)) {
      const primary = family.split(',')[0].trim()
      if (primary) {
        names.push(primary)
      }
    }
    return [...new Set(names)]
  }

  /**
   * Whether this text needs a {@link FontManager.symbolFonts} face for `%%c` /
   * `%%d` / `%%p` / `%%nnn` or their literal Unicode substitutes.
   */
  private needsSymbolFallbackFonts(): boolean {
    if (this._needsSymbolFallbackFonts === undefined) {
      const raw = this._mtextData.text || ''
      if (/%%(?:[cdp]|\d+)/i.test(raw)) {
        this._needsSymbolFallbackFonts = true
      } else {
        let needs = false
        for (const char of this.drawableText()) {
          if (getLiteralPercentSymbolData(char)) {
            needs = true
            break
          }
        }
        this._needsSymbolFallbackFonts = needs
      }
    }
    return this._needsSymbolFallbackFonts
  }

  /**
   * Draw the MText object. This method assumes that fonts needed are loaded. If font needed
   * not found, the default font will be used.
   */
  syncDraw() {
    TextRenderProfiler.noteDraw()
    const obj = this.loadMText(this._mtextData, this._style)
    if (obj) {
      this._layoutData = undefined
      this._box.makeEmpty()
      const lineBounds = {
        hasLine: false,
        minX: Infinity,
        maxX: -Infinity,
        minY: Infinity,
        maxY: -Infinity,
        minZ: Infinity,
        maxZ: -Infinity,
        hasLogicalBounds: false
      }
      this.updateBoxFromObject(obj, lineBounds)
      if (lineBounds.hasLine && !lineBounds.hasLogicalBounds) {
        if (this.box.isEmpty()) {
          this.box.min.set(lineBounds.minX, lineBounds.minY, lineBounds.minZ)
          this.box.max.set(lineBounds.maxX, lineBounds.maxY, lineBounds.maxZ)
        } else {
          this.box.min.y = Math.min(this.box.min.y, lineBounds.minY)
          this.box.max.y = Math.max(this.box.max.y, lineBounds.maxY)
        }
      }
      this.add(obj)
    }
  }

  /**
   * Gets the style manager instance associated with this MText object.
   * @returns The StyleManager instance
   */
  get styleManager() {
    return this._styleManager
  }

  /**
   * Gets the text style configuration for this MText object.
   * @returns The TextStyle configuration
   */
  get textStyle() {
    return this._style
  }

  /**
   * Gets or sets the bounding box of this MText object.
   * The bounding box is calculated without considering the transformation matrix.
   * To get the bounding box with transformation, call `applyMatrix4` on this box.
   */
  get box() {
    return this._box
  }
  set box(box: THREE.Box3) {
    this._box.copy(box)
  }

  /** Creates text layout data for cursor/picking/debug usage on demand. */
  createLayoutData(): MTextLayout {
    if (this._layoutData) {
      return this._layoutData
    }

    const layout: MTextLayout = { lines: [], chars: [] }
    this.updateWorldMatrix(true, true)
    this.getLayout(this, layout.chars, layout.lines)
    this._layoutData = layout
    return layout
  }

  /**
   * Calculates intersections between a ray and this MText object.
   * Overrides the base THREE.Object3D raycast method to use the text's bounding boxes.
   * @param raycaster - The raycaster to use for intersection testing
   * @param intersects - Array to store intersection results
   */
  raycast(raycaster: THREE.Raycaster, intersects: THREE.Intersection[]) {
    const layout = this.createLayoutData()
    layout.chars.forEach(entry => {
      if (entry.box && raycaster.ray.intersectBox(entry.box, tempPoint)) {
        const distance = raycaster.ray.origin.distanceTo(tempPoint)
        intersects.push({
          distance: distance,
          point: tempPoint.clone(),
          object: this,
          face: null,
          faceIndex: undefined,
          uv: undefined
        })
      }
    })
  }

  /**
   * Loads and processes MText data to create a Three.js object.
   * @param mtextData - The MText data to process
   * @param style - The text style configuration
   * @returns The created Three.js object, or undefined if creation fails
   */
  private loadMText(mtextData: MTextData, style: TextStyle) {
    this.noteUnsupportedTextStyle(style)

    // Layout is independent of insertion point and rotation, which only set
    // the root transform below. Repeated labels (block text under every
    // INSERT, dimension values) reuse one anchored layout.
    const cacheKey = this.buildLayoutCacheKey(mtextData, style)
    const cache = cacheKey
      ? MTextLayoutCache.forStyleManager(this._styleManager)
      : undefined
    const resolveMaterial: MTextLayoutMaterialResolver = (kind, settings) =>
      kind === 'mesh'
        ? this._styleManager.getMeshBasicMaterial(settings)
        : this._styleManager.getLineBasicMaterial(settings)
    if (cache && cacheKey) {
      const hit = cache.acquire(cacheKey, resolveMaterial, this._colorSettings)
      if (hit) {
        return this.applyPlacement(hit.object, mtextData)
      }
    }

    const { object, height: layoutHeight } = this.createMTextGroup(
      mtextData,
      style
    )
    if (!object) {
      return undefined
    }

    this.anchorLayout(object, mtextData, layoutHeight)
    this.addBackground(object, mtextData, style)
    if (cache && cacheKey) {
      cache.offer(
        cacheKey,
        object,
        layoutHeight,
        resolveMaterial,
        this._colorSettings
      )
    }
    return this.applyPlacement(object, mtextData)
  }

  /**
   * Builds the {@link MTextLayoutCache} key: everything that affects layout,
   * glyph geometry or leaf colors, but not insertion point or rotation.
   *
   * @returns The key, or `undefined` when caching is off or the input
   *   cannot be serialized.
   */
  private buildLayoutCacheKey(
    mtextData: MTextData,
    style: TextStyle
  ): string | undefined {
    if (!MTextLayoutCache.enabled) return undefined
    const {
      position: _position,
      rotation: _rotation,
      directionVector: _directionVector,
      ...layoutData
    } = mtextData
    const colors = this._colorSettings
    try {
      // Serialize color via the public wire shape — do not JSON the MTextColor
      // instance (private field names are an implementation detail).
      // JSON turns Infinity/NaN into null; keep them distinct in the key so
      // "no wrap column" does not collide with an explicit null-ish width.
      return JSON.stringify(
        [
          layoutData,
          style,
          colors.byLayerColor,
          colors.byBlockColor,
          colors.layer,
          serializeMTextColor(colors.color),
          this._fontManager.renderStateKey
        ],
        (_key, value) =>
          typeof value === 'number' && !Number.isFinite(value)
            ? String(value)
            : value
      )
    } catch {
      return undefined
    }
  }

  /**
   * Counts draws that use an SHX style, for {@link StyleManager.unsupportedTextStyles}.
   */
  private noteUnsupportedTextStyle(style: TextStyle) {
    if (style && style.font && style.font.endsWith('.shx')) {
      const fontFileAndStyleName = `${style.font}_${style.name}`
      if (!this.styleManager.unsupportedTextStyles[fontFileAndStyleName]) {
        this.styleManager.unsupportedTextStyles[fontFileAndStyleName] = 0
      }
      this.styleManager.unsupportedTextStyles[fontFileAndStyleName]++
    }
  }

  /**
   * Builds and places one SHX shape glyph.
   */
  loadShape(shapeData: ShapeData, style: TextStyle) {
    const { object, height: layoutHeight } = this.createShapeGroup(
      shapeData,
      style
    )
    if (!object) {
      return undefined
    }

    const placementData: MTextData = {
      text: '',
      height: shapeData.size,
      width: Infinity,
      widthFactor: shapeData.widthFactor ?? style.widthFactor ?? 1,
      position: shapeData.position,
      rotation: shapeData.rotation,
      directionVector: shapeData.directionVector,
      drawingDirection: MTextFlowDirection.BOTTOM_TO_TOP,
      collectCharBoxes: false
    }
    const options = {
      shxFontType: this._fontManager.getShxFontType(style.font)
    }
    this.anchorLayout(object, placementData, layoutHeight, options)
    return this.applyPlacement(object, placementData, options)
  }

  /**
   * Moves laid-out geometry so the attachment point sits at the local origin.
   * Depends only on layout inputs, so the result can be cached.
   *
   * @param options.shxFontType The type of SHX font.
   */
  private anchorLayout(
    object: THREE.Object3D,
    mtextData: MTextData,
    layoutHeight: number,
    options?: { shxFontType?: ShxFontType }
  ) {
    // When the caller does not pre-declare the text width (e.g. AcDbText
    // and AcDbAttribute, which let the renderer's own font metrics drive
    // layout), `mtextData.width` is `Infinity` or `<= 0` (DXF "no wrap
    // column"). Using `Infinity` verbatim in `calculateAnchorPoint` would
    // yield NaN for any centered/right attachment. Measure the bbox of the
    // just-built object so the anchor is computed from the *real* rendered
    // glyph extent — independent of font, kerning, or character composition.
    //
    // For unconstrained `Infinity` width, prefer `logicalAdvanceWidth` (pen
    // origin → advance) as the horizontal frame so centered/right attachments
    // have a finite width. For width `0` (editor / DXF), keep the ink AABB for
    // extents (AutoCAD `extentsWidth` tracks ink, and full-em advances can
    // slightly overshoot a cell) — but still pin left-column attachments to
    // the pen origin when ink starts at/after x=0. TrueType side bearings make
    // `geometryBox.min.x > 0`; pinning left attachments to that ink edge would
    // shift glyphs left of the AutoCAD / TEXT insertion point (width-0 edit
    // vs AcDbText `Infinity` draw).
    //
    // When ink already extends left of the pen (`\pqc`/`\pqr` in a width-0
    // column, or center/right attachment alignment), leave the ink frame alone
    // so left attachments re-pin that block instead of leaving it hanging.
    let width = resolveMTextWrapWidth(mtextData)
    const rawWrapWidth = width
    object.updateWorldMatrix(true, true)
    const bbox = new THREE.Box3().setFromObject(object)
    // Placement-mode mesh glyphs have no Mesh children — setFromObject misses
    // them. Union their local AABBs so mixed mesh+SHX runs still anchor against
    // the full ink frame (otherwise TopLeft pins only the SHX subset and the
    // mesh lines shift upward by roughly half the block height).
    this.unionMeshGlyphPlacementBounds(object, bbox)
    if (!Number.isFinite(width)) {
      const logicalAdvanceWidth = object.userData?.logicalAdvanceWidth
      const measured =
        typeof logicalAdvanceWidth === 'number' && logicalAdvanceWidth > 0
          ? logicalAdvanceWidth
          : bbox.max.x - bbox.min.x
      width = Number.isFinite(measured) && measured > 0 ? measured : 0
    }
    const anchorMetrics = this.measureAnchorMetrics(
      object,
      width,
      layoutHeight,
      bbox,
      mtextData.drawingDirection
    )

    const attachment = mtextData.attachmentPoint
    const isLeftColumnAttachment =
      attachment === undefined ||
      attachment === MTextAttachmentPoint.TopLeft ||
      attachment === MTextAttachmentPoint.MiddleLeft ||
      attachment === MTextAttachmentPoint.BottomLeft ||
      attachment === MTextAttachmentPoint.BaselineLeft
    const inkExtendsLeftOfPen =
      !bbox.isEmpty() && Number.isFinite(bbox.min.x) && bbox.min.x < 0
    const pinLeftToPenOrigin =
      isLeftColumnAttachment &&
      !inkExtendsLeftOfPen &&
      (!Number.isFinite(rawWrapWidth) || rawWrapWidth <= 0)
    const textJustification = this.usesAutoCadTextJustification(mtextData)
    const justificationBox = textJustification
      ? this.readTextJustificationBox(object)
      : undefined
    const metricsForAnchor = justificationBox
      ? {
          ...anchorMetrics,
          minX: justificationBox.minX,
          maxX: justificationBox.maxX,
          minY: justificationBox.minY,
          maxY: justificationBox.maxY
        }
      : pinLeftToPenOrigin && anchorMetrics.minX > 0
        ? { ...anchorMetrics, minX: 0 }
        : anchorMetrics

    let anchorPoint = { x: 0, y: 0 }
    // For SHAPE entities, the insertion anchor is always the entity's local (0, 0).
    if (options?.shxFontType === ShxFontType.SHAPES) {
      anchorPoint = { x: 0, y: 0 }
    } else if (textJustification) {
      anchorPoint = this.calculateTextAnchorPoint(
        metricsForAnchor,
        mtextData,
        justificationBox,
        layoutHeight
      )
    } else {
      anchorPoint = this.calculateAnchorPoint(
        metricsForAnchor,
        mtextData.attachmentPoint
      )
    }

    // Extents stay on the ink/logical frame from measureAnchorMetrics; only the
    // anchor translation may use a pen-origin minX override above.
    object.userData.logicalBounds = {
      minX: anchorMetrics.minX + anchorPoint.x,
      maxX: anchorMetrics.maxX + anchorPoint.x,
      minY: anchorMetrics.minY + anchorPoint.y,
      maxY: anchorMetrics.maxY + anchorPoint.y
    } satisfies LogicalBounds

    const translateCharBoxEntries = (entries: CharBox[] | undefined) => {
      if (!entries || entries.length === 0) return
      const translation = new THREE.Vector3(anchorPoint.x, anchorPoint.y, 0)
      const translateEntry = (entry: CharBox) => {
        entry.box?.translate(translation)
        if (entry.children && entry.children.length > 0) {
          entry.children.forEach(translateEntry)
        }
      }
      entries.forEach(translateEntry)
    }

    const translateLineLayouts = (lines: LineLayout[] | undefined) => {
      if (!lines || lines.length === 0) return
      lines.forEach(line => {
        line.y += anchorPoint.y
      })
    }

    object.traverse(obj => {
      if ('geometry' in obj) {
        const geometry = obj.geometry as THREE.BufferGeometry
        if (Number.isFinite(anchorPoint.x) && Number.isFinite(anchorPoint.y)) {
          geometry.translate(anchorPoint.x, anchorPoint.y, 0)
        }
      }
      // Placement mode has no Mesh geometry to translate — bake the same
      // anchor offset into each instance matrix.
      const placements = obj.userData?.[MESH_GLYPH_PLACEMENTS_USERDATA] as
        | MeshGlyphPlacement[]
        | undefined
      if (
        placements &&
        placements.length > 0 &&
        Number.isFinite(anchorPoint.x) &&
        Number.isFinite(anchorPoint.y) &&
        (anchorPoint.x !== 0 || anchorPoint.y !== 0)
      ) {
        _anchorPlacementTranslation.makeTranslation(
          anchorPoint.x,
          anchorPoint.y,
          0
        )
        for (const placement of placements) {
          _anchorPlacementMatrix.fromArray(placement.matrixElements)
          _anchorPlacementMatrix.premultiply(_anchorPlacementTranslation)
          placement.matrixElements.set(_anchorPlacementMatrix.elements)
        }
      }
      // Char-box metadata is stored alongside geometry for normal glyphs and
      // on placeholder objects for spaces/empty lines, so translate it for both.
      translateCharBoxEntries(
        obj.userData?.layout?.chars as CharBox[] | undefined
      )
      translateLineLayouts(
        obj.userData?.lineLayouts as LineLayout[] | undefined
      )
      obj.layers.enableAll()
    })
  }

  /**
   * Sets the root transform from insertion point and rotation.
   *
   * @param options.shxFontType The type of SHX font.
   */
  private applyPlacement(
    object: THREE.Object3D,
    mtextData: MTextData,
    options?: { shxFontType?: ShxFontType }
  ) {
    // Keep insertion coordinates out of glyph vertices. Large drawing
    // positions are applied as object transforms after local anchor offsets.
    let rotateAngle = mtextData.rotation || 0
    // SHAPES entity does not have MText’s direction property.
    // Only rotation, so direction cannot be computed from directionVector.
    if (
      mtextData.directionVector &&
      options?.shxFontType !== ShxFontType.SHAPES
    ) {
      const dv = mtextData.directionVector
      const vec = new THREE.Vector3(dv.x, dv.y, dv.z)
      const v = vec.clone().cross(AxisX)
      const angle = AxisX.angleTo(vec)
      rotateAngle = v.z > 0 ? -angle : angle
    }

    const insertion = mtextData.position
    object.position.set(insertion?.x ?? 0, insertion?.y ?? 0, insertion?.z ?? 0)
    object.quaternion.setFromAxisAngle(new THREE.Vector3(0, 0, 1), rotateAngle)
    object.scale.set(1, 1, 1)
    object.updateMatrix()
    object.updateMatrixWorld(true)
    return object
  }

  /**
   * Inserts the {@link MTextData.background} fill as the first child of the
   * anchored layout, so consumers that stack leaves in traversal order keep
   * it under the glyphs. See {@link MTextBackground} for its extents.
   */
  private addBackground(
    object: THREE.Object3D,
    mtextData: MTextData,
    style: TextStyle
  ) {
    const background = mtextData.background
    const height = mtextData.height || style.fixedTextHeight || 0
    if (!background || !(height > 0)) return

    object.updateWorldMatrix(true, true)
    const ink = new THREE.Box3().setFromObject(object)
    this.unionMeshGlyphPlacementBounds(object, ink)
    if (ink.isEmpty()) return

    let minY = ink.min.y
    let maxY = ink.max.y
    object.traverse(obj => {
      const lines = obj.userData?.lineLayouts as LineLayout[] | undefined
      lines?.forEach(line => {
        const baseline = line.y - line.height / 2
        minY = Math.min(minY, baseline - height / 3)
        maxY = Math.max(maxY, baseline + (height * 4) / 3)
      })
    })
    const margin = height * (background.margin ?? 1 / 16)
    const minX = ink.min.x - margin
    const maxX = ink.max.x + margin

    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(
        [minX, minY, 0, maxX, minY, 0, maxX, maxY, 0, minX, maxY, 0],
        3
      )
    )
    geometry.setIndex([0, 1, 2, 0, 2, 3])
    geometry.userData = { isDecoration: true }

    const color = new MTextColor()
    color.rgbValue = background.color
    const mesh = new THREE.Mesh(
      geometry,
      this._styleManager.getMeshBasicMaterial({ ...this._colorSettings, color })
    )
    mesh.userData.mtextColor = color
    mesh.userData[MTEXT_BACKGROUND_USERDATA] = true
    // Coplanar with the glyphs: three.js sorts opaque objects by renderOrder
    // before material id, so this keeps the fill from drawing over the text.
    mesh.renderOrder = MTEXT_BACKGROUND_RENDER_ORDER
    mesh.layers.enableAll()
    object.add(mesh)
    object.children.pop()
    object.children.unshift(mesh)
  }

  private createShapeGroup(shapeData: ShapeData, style: TextStyle) {
    const defaultFontSize = shapeData.size || style.fixedTextHeight || 0
    const defaultWidthFactor = shapeData.widthFactor ?? style.widthFactor ?? 1.0
    const textLineFormatOptions: MTextFormatOptions = {
      fontSize: defaultFontSize,
      widthFactor: defaultWidthFactor,
      lineSpaceFactor: DEFAULT_LINE_SPACE_FACTOR,
      lineSpaceStyle: DEFAULT_LINE_SPACE_STYLE,
      horizontalAlignment: MTextParagraphAlignment.LEFT,
      maxWidth: 0,
      flowDirection: MTextFlowDirection.BOTTOM_TO_TOP,
      byBlockColor: this._colorSettings.byBlockColor,
      byLayerColor: this._colorSettings.byLayerColor,
      removeFontExtension: true,
      collectCharBoxes: false
    }

    const textLine = new MTextProcessor(
      style,
      this._colorSettings,
      this._styleManager,
      this._fontManager,
      textLineFormatOptions
    )
    const object = textLine.processShapeGlyph(
      shapeData.name,
      shapeData.shapeNumber
    )
    return {
      object,
      height: textLine.totalHeight
    }
  }

  /**
   * Creates a group of text elements from MText data.
   * @param mtextData - The MText data to process
   * @param style - The text style configuration
   * @returns An object containing the created Three.js object and its height
   */
  private createMTextGroup(mtextData: MTextData, style: TextStyle) {
    const maxWidth = resolveMTextWrapWidth(mtextData) || 0
    // Attachment point drives default paragraph alignment even when MTEXT
    // `width` is 0 (no wrap column). AutoCAD still centers/rights each line
    // within the content block so a short first line sits over a longer
    // second line under MiddleCenter/TopCenter. Unconstrained Infinity width
    // (AcDbText/AcDbAttribute) stays safe: `processAlignment` falls back to
    // left when `maxLineWidth` is non-finite, avoiding `Infinity - size.x`.
    let horizontalAlignment = MTextParagraphAlignment.LEFT
    // TEXT justification is applied later against the pen-origin box.
    // Mapping Center/Right attachments onto paragraph alignment would
    // shift width-0 editor layouts first, then `calculateTextAnchorPoint`
    // would shift them again.
    if (
      mtextData.attachmentPoint &&
      !this.usesAutoCadTextJustification(mtextData)
    ) {
      // Left column: TopLeft, MiddleLeft, BottomLeft, BaselineLeft
      if (
        [
          MTextAttachmentPoint.TopLeft,
          MTextAttachmentPoint.MiddleLeft,
          MTextAttachmentPoint.BottomLeft,
          MTextAttachmentPoint.BaselineLeft
        ].includes(mtextData.attachmentPoint)
      ) {
        horizontalAlignment = MTextParagraphAlignment.LEFT
      } else if (
        [
          MTextAttachmentPoint.TopCenter,
          MTextAttachmentPoint.MiddleCenter,
          MTextAttachmentPoint.BottomCenter,
          MTextAttachmentPoint.BaselineCenter
        ].includes(mtextData.attachmentPoint)
      ) {
        horizontalAlignment = MTextParagraphAlignment.CENTER
      } else if (
        [
          MTextAttachmentPoint.TopRight,
          MTextAttachmentPoint.MiddleRight,
          MTextAttachmentPoint.BottomRight,
          MTextAttachmentPoint.BaselineRight
        ].includes(mtextData.attachmentPoint)
      ) {
        horizontalAlignment = MTextParagraphAlignment.RIGHT
      }
    }

    let verticalAlignment = MTextLineAlignment.BOTTOM
    if (mtextData.attachmentPoint) {
      if (
        [
          MTextAttachmentPoint.TopLeft,
          MTextAttachmentPoint.TopCenter,
          MTextAttachmentPoint.TopRight
        ].includes(mtextData.attachmentPoint)
      ) {
        verticalAlignment = MTextLineAlignment.TOP
      } else if (
        [
          MTextAttachmentPoint.MiddleLeft,
          MTextAttachmentPoint.MiddleCenter,
          MTextAttachmentPoint.MiddleRight
        ].includes(mtextData.attachmentPoint)
      ) {
        verticalAlignment = MTextLineAlignment.MIDDLE
      } else {
        // Bottom* and Baseline* both map to BOTTOM internally — the
        // baseline-vs-bottom distinction is only meaningful for the
        // anchor offset, not the line layout pass.
        verticalAlignment = MTextLineAlignment.BOTTOM
      }
    }

    const defaultFontSize = mtextData.height || style.fixedTextHeight || 0
    const defaultWidthFactor = mtextData.widthFactor || style.widthFactor || 1.0
    const defaultLineSpaceFactor =
      mtextData.lineSpaceFactor ?? DEFAULT_LINE_SPACE_FACTOR
    const defaultLineSpaceStyle =
      mtextData.lineSpaceStyle === MTextLineSpacingStyle.Exact
        ? MTextLineSpacingStyle.Exact
        : DEFAULT_LINE_SPACE_STYLE
    const flowDirection =
      mtextData.drawingDirection ?? MTextFlowDirection.LEFT_TO_RIGHT
    // Most drawing labels have neither %% control codes nor \U+ escapes; skip
    // the expand passes so open-time layout stays on the hot path.
    const rawText = mtextData.text
    const textLineFormatOptions: MTextFormatOptions = {
      fontSize: defaultFontSize,
      widthFactor: defaultWidthFactor,
      lineSpaceFactor: defaultLineSpaceFactor,
      lineSpaceStyle: defaultLineSpaceStyle,
      horizontalAlignment: horizontalAlignment,
      maxWidth: maxWidth,
      flowDirection: flowDirection,
      byBlockColor: this._colorSettings.byBlockColor,
      byLayerColor: this._colorSettings.byLayerColor,
      removeFontExtension: true,
      collectCharBoxes: mtextData.collectCharBoxes ?? true,
      meshFontRenderMode: mtextData.meshFontRenderMode ?? 'mesh',
      meshGlyphOutputMode: mtextData.meshGlyphOutputMode ?? 'merge',
      // `\pi1` (no x) is drawing units; `\pxi1` scales by text height.
      paragraphValuesScalable: detectMTextParagraphValuesScalable(rawText)
    }

    const context = new MTextContext()
    context.color = this._colorSettings.color.copy()
    context.fontFace.family = this.fontManager
      .findAndReplaceFont(style.font, {
        hasBigFont: !!style.bigFont?.trim()
      })
      .toLowerCase()
    context.capHeight = {
      value: defaultFontSize,
      isRelative: false
    }
    // Absolute value (\Wvalue;)
    // – Sets the text width factor directly to the specified value, overriding the current
    // width factor from the text style or previous formatting.
    // Relative value (\Wvaluex;)
    // – Multiplies the current width factor by the specified value, scaling it relative to
    // the existing width setting.
    context.widthFactor = {
      value: defaultWidthFactor,
      isRelative: false
    }
    context.align = verticalAlignment
    context.paragraph.align = horizontalAlignment
    const textLine = new MTextProcessor(
      style,
      this._colorSettings,
      this.styleManager,
      this.fontManager,
      textLineFormatOptions
    )
    const expandedText =
      rawText.includes('%') || rawText.includes('\\')
        ? expandUnicodeEscapes(expandPercentControlCodes(rawText))
        : rawText
    const parser = new MTextParser(expandedText, context, {
      // AutoCAD keeps `\pxq*` / `\pi` / `\pl` until the next `\p` command.
      // Resetting on `\P` made TopCenter+`\pxql` notes jump to the insertion
      // point after the first line (handle 1B7A).
      resetParagraphParameters: false,
      yieldPropertyCommands: true,
      yieldPercentSymbols: true
    })
    const tokens = parser.parse()
    const object = textLine.processText(tokens)
    return {
      object: object,
      height: textLine.totalHeight
    }
  }

  /**
   * Expands `target` with world-space AABBs of {@link MeshGlyphPlacement} entries.
   *
   * Placement-mode TrueType glyphs store unit geometries + matrices in
   * `userData` instead of Mesh children, so {@link THREE.Box3.setFromObject}
   * cannot see them. Anchoring must still account for that ink when SHX
   * strokes on the same MTEXT would otherwise form a partial geometry box.
   */
  private unionMeshGlyphPlacementBounds(
    object: THREE.Object3D,
    target: THREE.Box3
  ) {
    object.traverse(obj => {
      const placements = obj.userData?.[MESH_GLYPH_PLACEMENTS_USERDATA] as
        | MeshGlyphPlacement[]
        | undefined
      if (!placements || placements.length === 0) return

      obj.updateWorldMatrix(false, false)
      for (const placement of placements) {
        if (!placement.geometry.boundingBox) {
          placement.geometry.computeBoundingBox()
        }
        if (!placement.geometry.boundingBox) continue
        _anchorPlacementBox.copy(placement.geometry.boundingBox)
        _anchorPlacementMatrix.fromArray(placement.matrixElements)
        _anchorPlacementBox.applyMatrix4(_anchorPlacementMatrix)
        _anchorPlacementBox.applyMatrix4(obj.matrixWorld)
        target.union(_anchorPlacementBox)
      }
    })
  }

  /**
   * Measures the logical text frame used by attachment-point anchoring.
   *
   * @remarks
   * Line-layout boxes include inter-line leading that is useful for hit testing, but
   * that leading must not become extra padding above the first rendered line when
   * aligning to top/middle/bottom attachment points. This method therefore prefers the
   * visible geometry height from `geometryBox` when it is non-empty (including a
   * zero-height box for flat ink such as a lone horizontal stroke), and only falls
   * back to `layoutHeight` when there are no measurable glyphs (e.g. empty or
   * whitespace-only runs).
   *
   * @param object - Root group produced by layout; traversed for {@link LineLayout}
   *   metadata to locate the first line baseline.
   * @param width - Column width used for horizontal anchoring when finite and
   *   positive; if not, horizontal extents are taken from `geometryBox`.
   * @param layoutHeight - Total laid-out height from {@link MTextProcessor} when
   *   no geometry is available.
   * @param geometryBox - Axis-aligned bounds of rendered primitives under `object`,
   *   typically from {@link THREE.Box3.setFromObject}.
   * @param flowDirection - Optional flow; when {@link MTextFlowDirection.BOTTOM_TO_TOP},
   *   the vertical frame is anchored from the geometry minimum upward.
   * @returns Metrics consumed by {@link MText.calculateAnchorPoint}.
   */
  private measureAnchorMetrics(
    object: THREE.Object3D,
    width: number,
    layoutHeight: number,
    geometryBox: THREE.Box3,
    flowDirection?: MTextFlowDirection
  ): AnchorMetrics {
    const lineBounds = {
      hasLine: false,
      minY: Infinity,
      maxY: -Infinity,
      baselineY: 0
    }
    let firstBaselineCaptured = false

    object.traverse(obj => {
      const lines = obj.userData?.lineLayouts as LineLayout[] | undefined
      if (!lines || lines.length === 0) return

      lines.forEach(line => {
        const minY = line.y - line.height / 2
        const maxY = line.y + line.height / 2
        lineBounds.hasLine = true
        lineBounds.minY = Math.min(lineBounds.minY, minY)
        lineBounds.maxY = Math.max(lineBounds.maxY, maxY)
        if (!firstBaselineCaptured) {
          lineBounds.baselineY = minY
          firstBaselineCaptured = true
        }
      })
    })

    // Flat ink (a lone horizontal stroke such as the GDT straightness symbol)
    // has zero height but is still the frame. Mixing its top edge with the
    // layout height would drop the frame center below the stroke and lift it
    // by half a line under Middle* attachments.
    const geometryHeight = geometryBox.isEmpty()
      ? NaN
      : geometryBox.max.y - geometryBox.min.y
    const frameHeight =
      Number.isFinite(geometryHeight) && geometryHeight >= 0
        ? geometryHeight
        : Number.isFinite(layoutHeight) && layoutHeight > 0
          ? layoutHeight
          : 0

    let minX = 0
    let maxX = Number.isFinite(width) && width > 0 ? width : 0
    if (maxX <= minX && !geometryBox.isEmpty()) {
      minX = geometryBox.min.x
      maxX = geometryBox.max.x
    }

    let minY = 0
    let maxY = 0
    if (flowDirection == MTextFlowDirection.BOTTOM_TO_TOP) {
      minY = geometryBox.isEmpty() ? 0 : geometryBox.min.y
      maxY = minY + frameHeight
    } else {
      maxY = geometryBox.isEmpty() ? 0 : geometryBox.max.y
      minY = maxY - frameHeight
    }
    const baselineY = lineBounds.hasLine ? lineBounds.baselineY : minY

    return { minX, maxX, minY, maxY, baselineY }
  }

  /**
   * Single-line TEXT/ATTRIB uses AutoCAD justification when the caller sets
   * {@link MTextData.textJustification}. `kBaseMid` (21) is TEXT-only, so it
   * takes that path even if the flag was omitted.
   *
   * Attachments 10-12 without the flag keep the existing MTEXT-style frame
   * anchoring used by wrap-column tests and generic callers.
   */
  private usesAutoCadTextJustification(mtextData: MTextData): boolean {
    return (
      mtextData.textJustification === true ||
      mtextData.attachmentPoint === MTextAttachmentPoint.BaselineMid
    )
  }

  private readTextJustificationBox(
    object: THREE.Object3D
  ): { minX: number; minY: number; maxX: number; maxY: number } | undefined {
    const own = object.userData?.textJustificationBox as
      | { minX: number; minY: number; maxX: number; maxY: number }
      | undefined
    if (
      own &&
      Number.isFinite(own.minX) &&
      Number.isFinite(own.maxX) &&
      Number.isFinite(own.minY) &&
      Number.isFinite(own.maxY) &&
      own.maxX >= own.minX
    ) {
      return own
    }
    let found:
      | { minX: number; minY: number; maxX: number; maxY: number }
      | undefined
    object.traverse(child => {
      if (found) return
      const box = child.userData?.textJustificationBox as
        | { minX: number; minY: number; maxX: number; maxY: number }
        | undefined
      if (
        box &&
        Number.isFinite(box.minX) &&
        Number.isFinite(box.maxX) &&
        Number.isFinite(box.minY) &&
        Number.isFinite(box.maxY) &&
        box.maxX >= box.minX
      ) {
        found = box
      }
    })
    return found
  }

  /**
   * AutoCAD TEXT justification against the unslanted box.
   *
   * Horizontal: Left keeps the pen origin, Center/Middle/MC share the box
   * midpoint, Right uses the box right edge. Vertical offsets are relative
   * to the laid-out baseline so LEFT_TO_RIGHT and BOTTOM_TO_TOP agree:
   * Baseline stays on the baseline, Bottom sits on the font descent,
   * MC/ML/MR use half the text height, Top uses the text height, and
   * Middle (`BaselineMid`) uses the box midpoint including descenders.
   */
  private calculateTextAnchorPoint(
    metrics: AnchorMetrics,
    mtextData: MTextData,
    justificationBox:
      | { minX: number; minY: number; maxX: number; maxY: number }
      | undefined,
    layoutHeight: number
  ): Point2d {
    const attachment = mtextData.attachmentPoint
    const height =
      mtextData.height || this._style?.fixedTextHeight || layoutHeight || 0
    const fontName = this._style?.font
      ? (this._fontManager.findAndReplaceFont?.(this._style.font, {
          hasBigFont: !!this._style.bigFont?.trim()
        }) ?? this._style.font)
      : ''
    const readMetrics = this._fontManager as FontManager & {
      getFontVerticalMetrics?: (
        name: string,
        size: number
      ) => { ascent: number; descent: number }
    }
    const descent = Math.abs(
      readMetrics.getFontVerticalMetrics?.(fontName, height)?.descent ?? 0
    )
    const box = justificationBox ?? {
      minX: metrics.minX,
      maxX: metrics.maxX,
      minY: metrics.minY,
      maxY: metrics.maxY
    }
    const centerX = (box.minX + box.maxX) / 2
    const centerY = (box.minY + box.maxY) / 2
    let anchorX = 0
    let anchorY = 0

    switch (attachment) {
      case MTextAttachmentPoint.TopCenter:
      case MTextAttachmentPoint.MiddleCenter:
      case MTextAttachmentPoint.BottomCenter:
      case MTextAttachmentPoint.BaselineCenter:
      case MTextAttachmentPoint.BaselineMid:
        anchorX = -centerX
        break
      case MTextAttachmentPoint.TopRight:
      case MTextAttachmentPoint.MiddleRight:
      case MTextAttachmentPoint.BottomRight:
      case MTextAttachmentPoint.BaselineRight:
        anchorX = -box.maxX
        break
      case MTextAttachmentPoint.TopLeft:
      case MTextAttachmentPoint.MiddleLeft:
      case MTextAttachmentPoint.BottomLeft:
      case MTextAttachmentPoint.BaselineLeft:
      default:
        // Left TEXT keeps the first-character insertion (pen origin).
        anchorX = 0
        break
    }

    // Layout baseline is flow-dependent: BOTTOM_TO_TOP starts at y=0,
    // LEFT_TO_RIGHT starts at y=-height. Top / MC / Bottom are defined
    // relative to that baseline, matching AutoCAD TEXT.
    const baselineY = metrics.baselineY
    switch (attachment) {
      case MTextAttachmentPoint.TopLeft:
      case MTextAttachmentPoint.TopCenter:
      case MTextAttachmentPoint.TopRight:
        anchorY = -(baselineY + height)
        break
      case MTextAttachmentPoint.MiddleLeft:
      case MTextAttachmentPoint.MiddleCenter:
      case MTextAttachmentPoint.MiddleRight:
        anchorY = -(baselineY + height / 2)
        break
      case MTextAttachmentPoint.BottomLeft:
      case MTextAttachmentPoint.BottomCenter:
      case MTextAttachmentPoint.BottomRight:
        anchorY = -baselineY + descent
        break
      case MTextAttachmentPoint.BaselineMid:
        anchorY = -centerY
        break
      case MTextAttachmentPoint.BaselineLeft:
      case MTextAttachmentPoint.BaselineCenter:
      case MTextAttachmentPoint.BaselineRight:
      default:
        anchorY = -baselineY
        break
    }

    return { x: anchorX, y: anchorY }
  }

  /**
   * Computes the 2D translation that maps the logical frame described by `metrics`
   * so that the chosen AutoCAD-style attachment point coincides with the insertion
   * origin (before rotation/insertion-point transforms applied later in
   * {@link MText.loadMText}).
   *
   * @remarks
   * The returned vector is **added** to vertex positions and char-box metadata via
   * `geometry.translate` / `CharBox.box.translate` / line `y` offsets. For `undefined`
   * attachment, behavior matches {@link MTextAttachmentPoint.TopLeft}.
   *
   * @param metrics - Pre-anchoring frame from {@link MText.measureAnchorMetrics}.
   * @param attachmentPoint - DWG attachment constant; determines which corner, edge
   *   center, or baseline of the frame is pinned to `(0,0)` in anchored space.
   * @returns Translation `(x, y)` in drawing units applied uniformly to the laid-out
   *   group and its layout sidecars.
   */
  private calculateAnchorPoint(
    metrics: AnchorMetrics,
    attachmentPoint?: MTextAttachmentPoint
  ): Point2d {
    const centerX = (metrics.minX + metrics.maxX) / 2
    const centerY = (metrics.minY + metrics.maxY) / 2
    let anchorX = 0,
      anchorY = 0
    switch (attachmentPoint) {
      case undefined:
      case MTextAttachmentPoint.TopLeft:
        anchorX = -metrics.minX
        anchorY = -metrics.maxY
        break
      case MTextAttachmentPoint.TopCenter:
        anchorX = -centerX
        anchorY = -metrics.maxY
        break
      case MTextAttachmentPoint.TopRight:
        anchorX = -metrics.maxX
        anchorY = -metrics.maxY
        break
      case MTextAttachmentPoint.MiddleLeft:
        anchorX = -metrics.minX
        anchorY = -centerY
        break
      case MTextAttachmentPoint.MiddleCenter:
        anchorX = -centerX
        anchorY = -centerY
        break
      case MTextAttachmentPoint.MiddleRight:
        anchorX = -metrics.maxX
        anchorY = -centerY
        break
      case MTextAttachmentPoint.BottomLeft:
        anchorX = -metrics.minX
        anchorY = -metrics.minY
        break
      case MTextAttachmentPoint.BottomCenter:
        anchorX = -centerX
        anchorY = -metrics.minY
        break
      case MTextAttachmentPoint.BottomRight:
        anchorX = -metrics.maxX
        anchorY = -metrics.minY
        break
      case MTextAttachmentPoint.BaselineLeft:
        anchorX = -metrics.minX
        anchorY = -metrics.baselineY
        break
      case MTextAttachmentPoint.BaselineCenter:
        anchorX = -centerX
        anchorY = -metrics.baselineY
        break
      case MTextAttachmentPoint.BaselineRight:
        anchorX = -metrics.maxX
        anchorY = -metrics.baselineY
        break
      case MTextAttachmentPoint.BaselineMid:
        // Fallback if a caller reaches this path without TEXT justification.
        anchorX = -centerX
        anchorY = -centerY
        break
    }
    return { x: anchorX, y: anchorY }
  }

  /**
   * Walks a laid-out MText subgraph and accumulates world-space character hit boxes and
   * soft line rectangles for {@link MText.createLayoutData} (raycasting, cursors, debug).
   *
   * @remarks
   * - When `userData.layout.chars` is present, entries are transformed with
   *   {@link buildCharBoxesFromObject} and appended to `chars`, then recursion stops
   *   for that branch (char metadata is authoritative).
   * - When only mesh/line geometry exists, a single synthetic {@link CharBox} wrapping
   *   the geometry AABB may be emitted.
   * - `userData.lineLayouts` rows are converted to world-space center `y` and height.
   *
   * @param object - Node to traverse (typically the root group from {@link MText.loadMText}).
   * @param chars - Output collection; receives merged {@link CharBox} entries in world space.
   * @param lines - Output collection; receives {@link LineLayout} summaries per line break.
   */
  private getLayout(
    object: THREE.Object3D,
    chars: CharBox[],
    lines: LineLayout[]
  ) {
    object.updateWorldMatrix(false, false)
    const objectCharBoxes = object.userData?.layout?.chars as
      | CharBox[]
      | undefined
    const objectLineLayouts = object.userData?.lineLayouts as
      | LineLayout[]
      | undefined
    if (objectLineLayouts && objectLineLayouts.length > 0) {
      objectLineLayouts.forEach(line => {
        tempPoint.set(0, line.y, 0).applyMatrix4(object.matrixWorld)
        tempPoint2
          .set(0, line.y - line.height / 2, 0)
          .applyMatrix4(object.matrixWorld)
        tempPoint3
          .set(0, line.y + line.height / 2, 0)
          .applyMatrix4(object.matrixWorld)
        lines.push({
          y: tempPoint.y,
          height: Math.abs(tempPoint3.y - tempPoint2.y),
          breakIndex: line.breakIndex
        })
      })
    }

    if (objectCharBoxes && objectCharBoxes.length > 0) {
      const charBoxType = object.userData?.charBoxType as
        | CharBoxType
        | undefined
      const entries = buildCharBoxesFromObject(
        objectCharBoxes,
        object.matrixWorld,
        charBoxType
      )
      chars.push(...entries)
      return
    }

    if (object instanceof THREE.Line || object instanceof THREE.Mesh) {
      const geometry = object.geometry
      if (!geometry.userData?.isDecoration) {
        if (geometry.boundingBox === null) {
          geometry.computeBoundingBox()
        }
        const box = new THREE.Box3().copy(geometry.boundingBox)
        box.applyMatrix4(object.matrixWorld)
        chars.push({
          type: CharBoxType.CHAR,
          box,
          char: '',
          children: []
        })
      }
    }

    const children = object.children
    for (let i = 0, l = children.length; i < l; i++) {
      this.getLayout(children[i], chars, lines)
    }
  }

  /**
   * Depth-first union of this MText’s {@link MText.box} from layout metadata and mesh
   * geometry, while optionally tracking coarse line AABB in `lineBounds`.
   *
   * @remarks
   * Priority order per node:
   * 1. If `userData.logicalBounds` exists (set in {@link MText.loadMText}), union that
   *    axis-aligned rectangle transformed by `matrixWorld` — this reflects anchored
   *    logical extents even when individual glyphs are expensive to union.
   * 2. Else if `userData.lineLayouts` exists, expand `lineBounds` from the world-space
   *    top/bottom of each line strip (used as a fallback when no logical bounds were
   *    written, e.g. legacy paths).
   * 3. Else if `userData.layout.chars` exists, union each transformed char AABB.
   * 4. Else for mesh/line primitives, union non-decoration geometry bounds.
   * 5. Always recurse into children.
   *
   * @param object - Current scene graph node.
   * @param lineBounds - Mutable accumulator: `hasLine`/`min*`/`max*` track the union of
   *   line-layout strips in world space; `hasLogicalBounds` flips true when any child
   *   contributed `logicalBounds` so {@link MText.syncDraw} can avoid double-counting
   *   vertical extent from line strips alone.
   */
  private updateBoxFromObject(
    object: THREE.Object3D,
    lineBounds: {
      hasLine: boolean
      minX: number
      maxX: number
      minY: number
      maxY: number
      minZ: number
      maxZ: number
      hasLogicalBounds: boolean
    }
  ) {
    object.updateWorldMatrix(false, false)

    const logicalBounds = object.userData?.logicalBounds as
      | LogicalBounds
      | undefined
    if (logicalBounds) {
      lineBounds.hasLogicalBounds = true
      const box = new THREE.Box3(
        new THREE.Vector3(logicalBounds.minX, logicalBounds.minY, 0),
        new THREE.Vector3(logicalBounds.maxX, logicalBounds.maxY, 0)
      )
      box.applyMatrix4(object.matrixWorld)
      this.box.union(box)
    }

    const objectLineLayouts = object.userData?.lineLayouts as
      | LineLayout[]
      | undefined
    if (objectLineLayouts && objectLineLayouts.length > 0) {
      objectLineLayouts.forEach(line => {
        tempPoint2
          .set(0, line.y - line.height / 2, 0)
          .applyMatrix4(object.matrixWorld)
        tempPoint3
          .set(0, line.y + line.height / 2, 0)
          .applyMatrix4(object.matrixWorld)
        lineBounds.hasLine = true
        lineBounds.minX = Math.min(lineBounds.minX, tempPoint2.x, tempPoint3.x)
        lineBounds.maxX = Math.max(lineBounds.maxX, tempPoint2.x, tempPoint3.x)
        lineBounds.minY = Math.min(lineBounds.minY, tempPoint2.y, tempPoint3.y)
        lineBounds.maxY = Math.max(lineBounds.maxY, tempPoint2.y, tempPoint3.y)
        lineBounds.minZ = Math.min(lineBounds.minZ, tempPoint2.z, tempPoint3.z)
        lineBounds.maxZ = Math.max(lineBounds.maxZ, tempPoint2.z, tempPoint3.z)
      })
    }

    const objectCharBoxes = object.userData?.layout?.chars as
      | CharBox[]
      | undefined
    if (objectCharBoxes && objectCharBoxes.length > 0) {
      const charBoxType = object.userData?.charBoxType as
        | CharBoxType
        | undefined
      const entries = buildCharBoxesFromObject(
        objectCharBoxes,
        object.matrixWorld,
        charBoxType
      )
      entries.forEach(entry => {
        if (entry.box) this.box.union(entry.box)
      })
      return
    }

    if (object instanceof THREE.Line || object instanceof THREE.Mesh) {
      const geometry = object.geometry
      if (!geometry.userData?.isDecoration) {
        if (geometry.boundingBox === null) {
          geometry.computeBoundingBox()
        }
        const box = new THREE.Box3().copy(geometry.boundingBox)
        box.applyMatrix4(object.matrixWorld)
        this.box.union(box)
      }
    }

    const children = object.children
    for (let i = 0, l = children.length; i < l; i++) {
      this.updateBoxFromObject(children[i], lineBounds)
    }
  }

  /**
   * Remove the specified object from its parent and release geometry and material resource used
   * by the object.
   * @param obj - Input object to dispose
   */
  private disposeThreeObject(obj: THREE.Object3D) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    obj.traverse((child: any) => {
      if (child.geometry && typeof child.geometry.dispose === 'function') {
        try {
          child.geometry.dispose()
        } catch {
          /* ignore */
        }
      }
      if (child.material) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const disposeMat = (mat: any) => {
          if (mat && typeof mat.dispose === 'function') {
            try {
              mat.dispose()
            } catch {
              /* ignore */
            }
          }
        }
        if (Array.isArray(child.material)) {
          child.material.forEach(disposeMat)
        } else {
          disposeMat(child.material)
        }
      }
    })
  }
  /**
   * Normalizes a font file reference to the lowercase stem used by
   * {@link FontManager.loadFontsByNames} (strip extension).
   *
   * @param fontFileName - Style font path such as `arial.ttf` or extension-less name.
   * @returns Lowercase name without the last extension segment, or `undefined` if empty.
   */
  private getFontName(fontFileName: string) {
    if (fontFileName) {
      const lastDotIndex = fontFileName.lastIndexOf('.')
      if (lastDotIndex >= 0) {
        return fontFileName.substring(0, lastDotIndex).toLowerCase()
      } else {
        return fontFileName.toLowerCase()
      }
    }
  }
}
