import {
  ChangedProperties,
  MTextContext,
  MTextParagraphAlignment,
  MTextToken,
  PercentSymbolData,
  TokenType
} from '@mlightcad/mtext-parser'
import * as THREE from 'three'

import { getColorByIndex } from '../common'
import { FontManager } from '../font'
import { BaseTextShape } from '../font/baseTextShape'
import {
  isMeshGlyphGeometry,
  markMeshGlyphGeometry
} from '../font/meshGlyphGeometry'
import {
  TextGeometryBuilder,
  type TransformedLineGeometryEntry
} from '../font/textGeometryBuilder'
import { TextRenderProfiler } from '../memory/textRenderProfiler'
import { resolveMTextColor } from './colorUtils'
import {
  LINE_SPACING_SCALE_FACTOR,
  STACK_VERTICAL_SHIFT_FACTOR
} from './constants'
import {
  getLiteralPercentSymbolData,
  getPercentSymbolLookupCodes
} from './shxSymbolControlCodes'
import { StyleManager } from './styleManager'
import {
  CharBox,
  CharBoxType,
  ColorSettings,
  LineLayout,
  MESH_GLYPH_PLACEMENTS_USERDATA,
  type MeshFontRenderMode,
  type MeshGlyphOutputMode,
  type MeshGlyphPlacement,
  MTextFlowDirection,
  MTextLineSpacingStyle,
  STACK_DIVIDER_CHAR,
  TextStyle
} from './types'

/** Reusable {@link THREE.Vector3} for bounding-box size calculations without per-call allocation. */
const tempVector = /*@__PURE__*/ new THREE.Vector3()
/** Identity matrix reused when line geometries need no additional transform. */
const _identityMatrix = /*@__PURE__*/ new THREE.Matrix4()
/** Scratch matrices for translating {@link MeshGlyphPlacement} instances. */
const _placementMatrix = /*@__PURE__*/ new THREE.Matrix4()
const _placementTranslation = /*@__PURE__*/ new THREE.Matrix4()
const _placementBox = /*@__PURE__*/ new THREE.Box3()
/** Reusable scale matrix for per-glyph width-factor transforms. */
const _scaleMatrix = /*@__PURE__*/ new THREE.Matrix4()
/** Reusable skew matrix for oblique/italic glyph shearing. */
const _skewMatrix = /*@__PURE__*/ new THREE.Matrix4()
/** Reusable scale matrix for mesh-font bold simulation. */
const _boldMatrix = /*@__PURE__*/ new THREE.Matrix4()
/** Reusable translation matrix for glyph placement. */
const _translateMatrix = /*@__PURE__*/ new THREE.Matrix4()
/** Reusable bounding box for transformed line-glyph hit testing. */
const _charBox = /*@__PURE__*/ new THREE.Box3()

/**
 * Splits an inline `\f` / `\F` family into a primary face and an optional big font.
 *
 * AutoCAD writes SHX pairs as `\Ftssdeng,hztxt|c134;`. A name without a comma
 * is a single face and replaces the big font as well.
 */
function splitInlineFontFamily(family: string | undefined): {
  primary: string
  bigFont?: string
} {
  const raw = family ?? ''
  const comma = raw.indexOf(',')
  if (comma < 0) {
    return { primary: raw.trim() }
  }
  return {
    primary: raw.slice(0, comma).trim(),
    bigFont: raw.slice(comma + 1).trim()
  }
}

/** Horizontal alignment of an AutoCAD MText tab stop. */
type TabStopAlign = 'left' | 'right' | 'center'

/**
 * Resolved tab stop in drawing units, measured from the MText box left edge
 * (same absolute X space as `leftMargin + hOffset` before alignment shift).
 */
interface ResolvedTabStop {
  position: number
  align: TabStopAlign
}

/** Matches parser tab strings such as `"r4"` / `"c2.5"`. */
const TAB_STOP_STRING_RE =
  /^([rc])([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/i

/**
 * Detects AutoCAD's sticky `\px` paragraph scaling for one MTEXT string.
 *
 * Without `x`, `\pi` / `\pl` / `\pr` / `\pt` values are drawing units. When
 * `\px` appears (`x` immediately after lowercase `\p`), AutoCAD treats every
 * paragraph numeric value in that entity as a multiple of the text height.
 * (`\P` paragraph breaks are uppercase and must not match; require `\px` so
 * path-like fragments such as `\prefix` do not false-trigger.)
 */
export function detectMTextParagraphValuesScalable(text: string): boolean {
  return /\\px/.test(text)
}

/**
 * Options for formatting MText.
 */
export interface MTextFormatOptions {
  /**
   * Font size.
   */
  fontSize: number
  /**
   * Scale factor of character width.
   */
  widthFactor: number
  /**
   * AutoCAD DXF group-44 line spacing factor: ratio of actual line spacing to
   * single spacing (`5/3` of text height). Default is `1.0`.
   */
  lineSpaceFactor: number
  /**
   * AutoCAD DXF group-73 line spacing style.
   * `1` / omitted / `0` = At Least, `2` = Exact.
   */
  lineSpaceStyle?: number
  /**
   * The horizontal alignment.
   */
  horizontalAlignment: MTextParagraphAlignment
  /**
   * The maximum width of one line of text string.
   */
  maxWidth: number
  /**
   * The direction that the text string follows from its start to its finish.
   */
  flowDirection: MTextFlowDirection
  /**
   * The color of the current block which is used when the text color is by block.
   */
  byBlockColor: number
  /**
   * The color of the current layer which is used when the text color is by layer.
   */
  byLayerColor: number
  /**
   * Whether to remove font name extension.
   */
  removeFontExtension: boolean
  /**
   * Whether to collect per-character bounding boxes for picking.
   */
  collectCharBoxes?: boolean
  /**
   * How TrueType/OTF (mesh) glyphs are drawn. Default is `'mesh'`.
   */
  meshFontRenderMode?: MeshFontRenderMode
  /**
   * How filled mesh glyphs are packaged. Default `'merge'`.
   */
  meshGlyphOutputMode?: MeshGlyphOutputMode
  /**
   * When `true` (default), `\p` indent/margin/tab numbers are multiples of the
   * entity text height (`\px…` mode). When `false`, they are drawing units
   * (absolute `\pi…` without `x`). See {@link detectMTextParagraphValuesScalable}.
   */
  paragraphValuesScalable?: boolean
}

/**
 * Extended MTextContext for rendering purposes.
 * This class extends the parser's MTextContext to add rendering-specific properties
 * while maintaining compatibility with the parser's context structure.
 */
class RenderContext extends MTextContext {
  /**
   * Scale factor applied to the font height.
   * This is typically calculated based on the font type and is used
   * to normalize font sizes across different font formats.
   */
  fontScaleFactor: number = 1

  /**
   * The current font size in drawing units.
   * This represents the height of the font and affects the overall
   * size of rendered characters.
   */
  fontSize: number = 1

  /**
   * Additional scale factor applied to the font size.
   * This allows for dynamic font size adjustments during text processing,
   * such as for superscript/subscript rendering.
   */
  fontSizeScaleFactor: number = 1

  /**
   * The width of a space character for the current font and size.
   * This is calculated based on the font type and current font size.
   */
  blankWidth: number = 0

  /**
   * Inline big-font override from an `\f` / `\F` command.
   *
   * `undefined` keeps the text style big font. An empty string means the
   * active face has no big font, which is what AutoCAD does when a command
   * names a single font (for example a TrueType symbol face).
   */
  bigFont?: string

  /**
   * Creates a new RenderContext instance with optional initial values.
   * @param init - Partial object containing initial values for context properties
   */
  constructor(init?: Partial<RenderContext>) {
    super()
    if (init) {
      Object.assign(this, init)
    }
  }

  /**
   * Creates a deep copy of the current context.
   * This is useful for saving state before applying formatting changes.
   * @returns A new RenderContext instance with identical property values
   */
  clone(): RenderContext {
    const copy = new RenderContext()
    // Copy base MTextContext properties
    copy.continueStroke = this.continueStroke
    copy.color = this.color.copy()
    copy.align = this.align
    copy.fontFace = { ...this.fontFace }
    copy.capHeight = { ...this.capHeight }
    copy.widthFactor = { ...this.widthFactor }
    copy.charTrackingFactor = { ...this.charTrackingFactor }
    copy.oblique = this.oblique
    copy.paragraph = { ...this.paragraph }

    // Copy rendering-specific properties
    copy.fontScaleFactor = this.fontScaleFactor
    copy.fontSize = this.fontSize
    copy.fontSizeScaleFactor = this.fontSizeScaleFactor
    copy.blankWidth = this.blankWidth
    copy.bigFont = this.bigFont

    return copy
  }

  /**
   * Get the current text color as a hexadecimal value for rendering.
   * @returns The color as a hex number (0xRRGGBB)
   */
  getColorAsHex(): number {
    if (this.color.isRgb && this.color.rgbValue !== null) {
      return this.color.rgbValue
    } else if (this.color.isAci && this.color.aci !== null) {
      return getColorByIndex(this.color.aci)
    }
    return 0xffffff // Default white
  }

  /**
   * Set the color using a hex value for rendering purposes.
   * @param hexColor - The color as a hex number (0xRRGGBB)
   */
  setColorFromHex(hexColor: number): void {
    const r = (hexColor >> 16) & 0xff
    const g = (hexColor >> 8) & 0xff
    const b = hexColor & 0xff
    this.color.rgb = [r, g, b]
  }
}

/**
 * Converts parsed MText tokens into positioned THREE.js geometry.
 *
 * Owns line breaking, inline/paragraph formatting, stack fractions, alignment,
 * and per-character bounding boxes used for picking.
 */
export class MTextProcessor {
  /** Active text style (font, height, oblique, big font, etc.). */
  private _style: TextStyle
  /** Layer/block color resolution settings for ByLayer and ByBlock colors. */
  private _colorSettings: ColorSettings
  /** Factory for mesh and line materials used when flushing geometry batches. */
  private _styleManager: StyleManager
  /** Resolves font files, glyph shapes, and font-format-specific metrics. */
  private _fontManager: FontManager
  /** Layout and formatting options supplied at construction time. */
  private _options: MTextFormatOptions
  /** Accumulated vertical extent of completed lines, excluding the active line. */
  private _totalHeight: number
  /** Horizontal pen position within the current visual line. */
  private _hOffset: number
  /** Maximum logical pen advance seen across all processed visual lines. */
  private _maxLineAdvance: number
  /**
   * Unslanted AutoCAD TEXT justification box: drawn glyphs, blank-character
   * cells, and underline/overline/strike lines.
   */
  private _justificationBox: {
    minX: number
    minY: number
    maxX: number
    maxY: number
    empty: boolean
  }
  /** Vertical baseline position of the current visual line. */
  private _vOffset: number
  /** Number of visual lines processed so far (1-based while rendering). */
  private _lineCount: number
  /** THREE.js objects created for the current visual line before alignment. */
  private _currentLineObjects: THREE.Object3D[]
  /** Saved {@link RenderContext} snapshots for nested `{}` formatting groups. */
  private _contextStack: RenderContext[] = []
  /** Active inline formatting and font metric state. */
  private _currentContext: RenderContext
  /** Largest font size encountered on the current visual line. */
  private _maxFontSize: number = 0
  /**
   * Maximum drawing-space (layout) font size on the current line.
   * Used by At Least line spacing so font glyph scale factors do not inflate the floor.
   */
  private _maxLayoutFontSize: number = 0
  /**
   * The current horizontal alignment for the paragraph.
   *
   * In AutoCAD MText, paragraph-level formatting commands (such as \pqr, \pql, \pqc)
   * persist for the entire paragraph and are not scoped to inline formatting groups ({} blocks).
   * Only character-level formatting (font, bold, italic, color, etc.) is scoped to {} and managed via Context.
   * Therefore, paragraph alignment is maintained at the MTextProcessor level and not in Context,
   * so it persists until explicitly changed by another paragraph alignment command.
   */
  private _currentHorizontalAlignment: MTextParagraphAlignment
  /** Whether the most recently appended char box targeted mesh or line geometry. */
  private _lastCharBoxTarget: 'mesh' | 'line' | undefined
  /** True once a visible glyph has been placed on the current visual line. */
  private _lineHasRenderableChar: boolean
  /**
   * Font size recorded when advancing from an empty line; used to correct
   * vertical position when the first glyph on the next line uses a different height.
   */
  private _pendingEmptyLineFontSizeAdjust?: number
  /** Vertical layout metadata for each completed visual line. */
  private _lineLayouts: LineLayout[]
  /** Character indices where automatic visual line breaks occurred. */
  private _lineBreakIndices: number[]
  /** Running count of logical characters emitted into flushed geometry groups. */
  private _processedCharCount: number
  /** Line glyph entries collected for batch geometry merge within a style segment. */
  private _lineBatchEntries: TransformedLineGeometryEntry[] = []
  /** Mesh glyph entries collected for a single-pass triangle merge within a style segment. */
  private _meshBatchEntries: TransformedLineGeometryEntry[] = []
  /** Current paragraph first-line indent in drawing units. */
  private _currentIndent: number = 0
  /** Current paragraph left margin in drawing units. */
  private _currentLeftMargin: number = 0
  /** Current paragraph right margin in drawing units. */
  private _currentRightMargin: number = 0
  /**
   * Custom paragraph tab stops from `\pt…` / `paragraph.tabs`.
   * Empty means AutoCAD default stops at 4, 8, 12, … × initial text height.
   */
  private _tabStops: ResolvedTabStop[] = []
  /**
   * When true, {@link processChar} will not soft-wrap even if the pen is past the
   * defined width. Used for Latin/ASCII word tokens (AutoCAD does not hyphenate
   * them) and for a short Latin run that AutoCAD keeps on the current line with
   * a slight overhang after CJK.
   */
  private _suppressSoftWrap: boolean = false

  /**
   * Construct one instance of this class and initialize some properties with default values.
   * @param style Input text style
   * @param colorSettings Layer/block color resolution settings
   * @param styleManager Input text style manager instance
   * @param fontManager Input font manager instance
   * @param options Input formating options
   */
  constructor(
    style: TextStyle,
    colorSettings: ColorSettings,
    styleManager: StyleManager,
    fontManager: FontManager,
    options: MTextFormatOptions
  ) {
    this._style = style
    this._colorSettings = colorSettings
    this._styleManager = styleManager
    this._fontManager = fontManager
    this._options = options
    this._totalHeight = 0
    this._hOffset = 0
    this._maxLineAdvance = 0
    this._justificationBox = {
      minX: Infinity,
      minY: Infinity,
      maxX: -Infinity,
      maxY: -Infinity,
      empty: true
    }
    this._vOffset = 0
    this._lineCount = 1
    this._currentLineObjects = []
    // Resolve missing style fonts to the default chain before the first glyph.
    // Normalize to lowercase to match FontManager's loadedFontMap keys.
    const resolvedFont = this.fontManager
      .findAndReplaceFont(this.textStyle.font, {
        hasBigFont: !!this.textStyle.bigFont?.trim()
      })
      .toLowerCase()
    // Seed blankWidth at the same scaled size calcuateLineParams will use
    // (layout height × font scale). initLineParams() overwrites this shortly.
    const fontScaleFactor = this.fontManager.getFontScaleFactor(resolvedFont)
    this._currentContext = new RenderContext({
      fontScaleFactor,
      fontSize: options.fontSize,
      fontSizeScaleFactor: 1,
      italic: false,
      bold: false,
      blankWidth: this.calculateBlankWidthForFont(
        resolvedFont,
        options.fontSize * fontScaleFactor
      )
    })
    // Keep the entity colour's ACI/RGB semantics (especially ACI 7 foreground).
    // Baking via setColorFromHex collapses ACI 7 into literal white and prevents
    // canvas-background inversion after worker reconstruct.
    this._currentContext.color = this._colorSettings.color.copy()
    this._currentContext.fontFace.family = resolvedFont
    // Set initial width factor
    this._currentContext.widthFactor = {
      value: options.widthFactor,
      isRelative: true
    }
    // Set initial oblique angle
    this._currentContext.oblique = style.obliqueAngle || 0
    this._maxFontSize = 0
    this._maxLayoutFontSize = 0
    this._currentHorizontalAlignment = options.horizontalAlignment
    this._lastCharBoxTarget = undefined
    this._lineHasRenderableChar = false
    this._pendingEmptyLineFontSizeAdjust = undefined
    this._lineLayouts = []
    this._lineBreakIndices = []
    this._processedCharCount = 0
    // Initialize paragraph properties (as factors, so initial value is 0)
    this._currentIndent = 0
    this._currentLeftMargin = 0
    this._currentRightMargin = 0
    this._tabStops = []
    this.initLineParams()
  }

  /**
   * Font manager used to resolve glyphs, shapes, and font metrics.
   */
  get fontManager() {
    return this._fontManager
  }

  /** Style manager used to create mesh and line materials. */
  get styleManager() {
    return this._styleManager
  }

  /** Active CAD text style for the entity being rendered. */
  get textStyle() {
    return this._style
  }

  /**
   * Total height of all lines of text
   */
  get totalHeight() {
    // 'totalHeight' should not include line space after the last line
    if (this._lineCount == 1) {
      return this.currentMaxFontSize
    } else {
      return this._totalHeight + this.currentLineHeight
    }
  }

  /**
   * The maximum width of one text line
   */
  get maxWidth() {
    return this._options.maxWidth
  }

  /**
   * Maximum logical pen advance across processed visual lines.
   *
   * Unlike visible geometry bounds, this keeps the text insertion origin tied to
   * the layout pen position even when glyphs have side bearings or overhangs.
   */
  get maxLineAdvance() {
    return this._maxLineAdvance
  }

  /**
   * The direction that the text string follows from its start to its finish.
   */
  get flowDirection() {
    return this._options.flowDirection
  }

  /**
   * The default horizontal alignment of one text line
   */
  get defaultHorizontalAlignment() {
    return this._options.horizontalAlignment
  }

  /**
   * The default scale factor of character width
   */
  get defaultWidthFactor() {
    return this._options.widthFactor
  }

  /**
   * The default font size of texts
   */
  get defaultFontSize() {
    return this._options.fontSize
  }

  /**
   * AutoCAD DXF group-44 line spacing factor (multiple of single spacing).
   * Single spacing is {@link LINE_SPACING_SCALE_FACTOR} × text height.
   */
  get defaultLineSpaceFactor() {
    return this._options.lineSpaceFactor
  }

  /**
   * AutoCAD DXF group-73 line spacing style.
   * Omitted/`0` values resolve to At Least (AutoCAD default).
   */
  get defaultLineSpaceStyle() {
    const style = this._options.lineSpaceStyle
    return style === MTextLineSpacingStyle.Exact
      ? MTextLineSpacingStyle.Exact
      : MTextLineSpacingStyle.AtLeast
  }

  /**
   * Font name of current character
   */
  get currentFont() {
    return this._currentContext.fontFace.family
  }

  /**
   * The current horizontal alignment of one text line
   */
  get currentHorizontalAlignment() {
    return this._currentHorizontalAlignment
  }

  /**
   * Font size of current character
   */
  get currentFontSize() {
    return this._currentContext.fontSize
  }

  /**
   * The drawing-space text height used for layout calculations.
   *
   * `currentFontSize` includes a font-specific scale factor so glyph outlines
   * from different font formats render at comparable visual sizes.  That scale
   * must not leak into CAD layout metrics such as line height and attachment
   * offsets, otherwise middle/bottom aligned text shifts vertically depending
   * on the active font.
   */
  get currentLayoutFontSize() {
    const scaleFactor = this._currentContext.fontScaleFactor || 1
    return this._currentContext.fontSize / scaleFactor
  }

  /**
   * Baseline-to-baseline advance for the current line (AutoCAD MTEXT semantics).
   *
   * Single spacing is `5/3` of the MTEXT text height; `lineSpaceFactor`
   * (DXF group 44) scales that distance. Font glyph scale factors must not
   * affect this layout metric.
   *
   * Nominal spacing is `lineSpaceFactor × MTEXT height × 5/3`. Exact style
   * always uses that distance. At Least (DXF group 73 = 1, or omitted/`0`)
   * never goes below single spacing of the line's layout height, so a compact
   * factor such as `0.25` does not stack glyphs. Taller characters on the line
   * raise the floor further.
   */
  get currentLineHeight() {
    const factor = Math.max(this.defaultLineSpaceFactor, 0)
    const nominalHeight = this.defaultFontSize
    const factorSpacing = factor * nominalHeight * LINE_SPACING_SCALE_FACTOR

    if (this.defaultLineSpaceStyle === MTextLineSpacingStyle.Exact) {
      return factorSpacing
    }

    const contentHeight =
      this._maxLayoutFontSize > 0
        ? this._maxLayoutFontSize
        : this.currentLayoutFontSize
    return Math.max(factorSpacing, contentHeight * LINE_SPACING_SCALE_FACTOR)
  }

  /**
   * The maximum font size in current line. Characters in one line may have different font and font
   * size. So we need to store the maximum font size in current line in order to calculate the height
   * of current line.
   */
  get currentMaxFontSize() {
    return this._maxFontSize
  }

  /**
   * The current space setting between two characters. The meaning of this value is as follows.
   * - 1: no extra spacing (default tracking)
   * - 1.2: increases spacing by 20% of (text height × width factor / font scale)
   * - 0.8: decreases spacing by 20% of that same base
   */
  get currentWordSpace() {
    return this._currentContext.charTrackingFactor.value
  }

  /**
   * The current scale factor of character width
   */
  get currentWidthFactor() {
    return this._currentContext.widthFactor.value
  }

  /** Horizontal advance for one space, including tracking and width factor. */
  get currentBlankAdvance() {
    return this.penAdvance(this._currentContext.blankWidth)
  }

  /**
   * Horizontal pen advance for a glyph (or space) width.
   *
   * AutoCAD MTEXT tracking (`\T`) adjusts the space *between* characters: 1.0 is
   * normal. Multiplying the full advance by the tracking factor over-spaces CJK
   * ideographs (full-em cells) and forces early soft wraps. Instead, apply width
   * factor to the glyph advance, then add
   * `(tracking - 1) × textHeight × widthFactor / fontScaleFactor`.
   *
   * Dividing by the TrueType capital-A scale keeps tracking tied to the MTEXT
   * text height rather than the inflated outline size used for glyph advances.
   *
   * @param shapeWidth - Unscaled glyph/space advance from the font.
   * @param obliqueExtraAdvance - Extra advance from oblique shear, if any.
   */
  private penAdvance(shapeWidth: number, obliqueExtraAdvance = 0) {
    const widthFactor = this.currentWidthFactor
    const base = (shapeWidth + obliqueExtraAdvance) * widthFactor
    const tracking = this.currentWordSpace
    if (tracking === 1) {
      return base
    }
    const fontScale = this._currentContext.fontScaleFactor || 1
    return (
      base +
      ((tracking - 1) * this.currentLayoutFontSize * widthFactor) / fontScale
    )
  }

  /**
   * All of THREE.js objects in current line. It contains objects in all of sections of this line.
   */
  get currentLineObjects() {
    return this._currentLineObjects
  }

  /** Per-line vertical layout records accumulated during rendering. */
  get lineLayouts() {
    return this._lineLayouts
  }

  /**
   * The horizental offset of current character in this line
   */
  get hOffset() {
    return this._hOffset
  }
  /** @param value New horizontal pen position within the current line. */
  set hOffset(value: number) {
    this._hOffset = value
  }

  /**
   * The vertical offset of current character in this line
   */
  get vOffset() {
    return this._vOffset
  }
  /** @param value New vertical baseline position for the current line. */
  set vOffset(value: number) {
    this._vOffset = value
  }

  /** Current paragraph first-line indent in drawing units. */
  get currentIndent() {
    return this._currentIndent
  }

  /** Current paragraph left margin in drawing units. */
  get currentLeftMargin() {
    return this._currentLeftMargin
  }

  /** Current paragraph right margin in drawing units. */
  get currentRightMargin() {
    return this._currentRightMargin
  }

  /** Usable line width after subtracting left and right paragraph margins. */
  get maxLineWidth() {
    // The actual usable width for text in a line, considering margins
    return this.maxWidth - this._currentLeftMargin - this._currentRightMargin
  }

  /**
   * Process text format information
   * @param item Inline formatting command or restore snapshot from the parser.
   */
  processFormat(item: ChangedProperties) {
    // When leaving a formatting group `{}`, parser emits a restore token with
    // `command === undefined` and a full snapshot of properties to restore.
    // We must apply these changes explicitly, otherwise the render context
    // won't match the parser's restored state.
    if (item.command === undefined) {
      this.applyPropertyChanges(item.changes)
      return
    }

    switch (item.command) {
      case 'f':
      case 'F':
        this.applyFontFaceChange(item.changes.fontFace)
        break
      case 'c':
      case 'C':
        this.applyColorCommandChanges(item.changes)
        break
      case 'W':
        this.applyWidthFactorChange(item.changes.widthFactor)
        break
      case 'H':
        this.applyCapHeightChange(item.changes.capHeight)
        break
      case 'T':
        this.applyCharTrackingChange(item.changes.charTrackingFactor)
        break
      case 'p':
        this.applyParagraphChange(item.changes.paragraph)
        break
      case 'L':
        this._currentContext.underline = true
        break
      case 'l':
        this._currentContext.underline = false
        break
      case 'O':
        this._currentContext.overline = true
        break
      case 'o':
        this._currentContext.overline = false
        break
      case 'K':
        this._currentContext.strikeThrough = true
        break
      case 'k':
        this._currentContext.strikeThrough = false
        break
      case 'Q':
        if (item.changes.oblique !== undefined) {
          this._currentContext.oblique = item.changes.oblique
        }
        break
      default:
        // TODO: handle psm, underscore, overscore, and etc.
        // For unknown commands, do nothing — properties may still be applied
        // via `command === undefined` restore tokens.
        break
    }
  }

  /**
   * Applies a full property snapshot from the parser to the current render context.
   *
   * This is used when the parser emits a restore token (`command === undefined`)
   * after exiting a formatting group `{}`. The `changes` object in that case is
   * not a delta for a specific command; it is the complete property state that
   * should be active after the restore.
   *
   * The method updates:
   * - font face + derived bold/italic/oblique settings
   * - ACI/RGB color and ByLayer/ByBlock resolution
   * - width/height/tracking factors
   * - paragraph alignment and margins
   * - underline/overline/strike-through flags
   *
   * @param changes Full property snapshot to apply to the current render context.
   */
  private applyPropertyChanges(changes: ChangedProperties['changes']) {
    // The context stack has already been popped to the outer group. Do not
    // re-derive the inline big font from a comma-less family: the parser's
    // initial context stores only the style primary name.
    this.applyFontFaceChange(changes.fontFace, false)
    this.applyColorSnapshotChanges(changes)
    this.applyWidthFactorChange(changes.widthFactor)
    this.applyCapHeightChange(changes.capHeight)
    this.applyCharTrackingChange(changes.charTrackingFactor)
    this.applyParagraphMarginsOnly(changes.paragraph)
    if (
      changes.paragraph &&
      'align' in changes.paragraph &&
      changes.paragraph.align != null &&
      changes.paragraph.align !== MTextParagraphAlignment.DEFAULT
    ) {
      this._currentHorizontalAlignment = changes.paragraph
        .align as MTextParagraphAlignment
    }

    if (typeof changes.underline === 'boolean') {
      this._currentContext.underline = changes.underline
    }
    if (typeof changes.overline === 'boolean') {
      this._currentContext.overline = changes.overline
    }
    if (typeof changes.strikeThrough === 'boolean') {
      this._currentContext.strikeThrough = changes.strikeThrough
    }
    if (changes.oblique !== undefined) {
      this._currentContext.oblique = changes.oblique
    }
  }

  /**
   * Apply a font face change to the current render context, including
   * derived bold/italic/oblique settings based on font type.
   * @param fontFace The font face change data from the parser.
   * @param updateInlineBigFont When false, a comma-less family keeps the big
   * font already restored by the context stack. Used for `{}` snapshots.
   */
  private applyFontFaceChange(
    fontFace: ChangedProperties['changes']['fontFace'],
    updateInlineBigFont = true
  ) {
    if (!fontFace) return
    const { primary, bigFont } = splitInlineFontFamily(fontFace.family)
    const useStyleFont = primary.length === 0
    this.changeFont(useStyleFont ? this.textStyle.font : primary)
    // `\Ftssdeng,hztxt` restores the SHX pair. `\fSJQY` is a single face and
    // must not keep the style big font, or the following run stays on it.
    // An empty family is the `{}` restore back to the text style.
    // A restore of a non-empty single name (the style primary, or an outer
    // `\fArial`) keeps the big font already restored by the context stack.
    // Re-stating the style primary alone (`\ftxt`) must keep the style big
    // font — otherwise CJK runs lose hztxt/gbcbig and render with wrong
    // advances (visually “wider” than the drawing).
    if (updateInlineBigFont || useStyleFont || bigFont !== undefined) {
      if (useStyleFont) {
        this._currentContext.bigFont = undefined
      } else if (bigFont !== undefined) {
        this._currentContext.bigFont = bigFont
      } else if (this.isStylePrimaryFontName(primary)) {
        this._currentContext.bigFont = undefined
      } else {
        this._currentContext.bigFont = ''
      }
    }
    const fontType = this.fontManager.getFontType(
      this._currentContext.fontFace.family
    )
    if (fontType === 'mesh') {
      this._currentContext.italic = fontFace.style === 'Italic'
      this._currentContext.bold = (fontFace.weight || 400) >= 700
      this._currentContext.oblique = this.textStyle.obliqueAngle || 0
    } else {
      this._currentContext.italic = false
      this._currentContext.bold = false
      if (fontFace.style === 'Italic') {
        this._currentContext.oblique = 15
      } else {
        this._currentContext.oblique = this.textStyle.obliqueAngle || 0
      }
    }
  }

  /**
   * True when `name` is the style primary font (raw or after find-and-replace).
   * Used so `\fStylePrimary` keeps the style big font instead of clearing it.
   */
  private isStylePrimaryFontName(name: string): boolean {
    const trimmed = name.trim()
    if (!trimmed) return false
    const styleFont = (this.textStyle.font || '').trim()
    if (!styleFont) return false
    if (trimmed.toLowerCase() === styleFont.toLowerCase()) return true
    const resolvedStyle = this.fontManager
      .findAndReplaceFont(styleFont, {
        hasBigFont: !!this.textStyle.bigFont?.trim()
      })
      .toLowerCase()
    const resolvedName = this.fontManager
      .findAndReplaceFont(trimmed, {
        hasBigFont: !!this.textStyle.bigFont?.trim()
      })
      .toLowerCase()
    return resolvedName === resolvedStyle
  }

  /**
   * Apply color changes for the inline color command (\c).
   * This variant ignores null ACI and only applies explicit RGB when provided.
   * @param changes The full change object for the current command.
   */
  private applyColorCommandChanges(changes: ChangedProperties['changes']) {
    if (changes.aci !== undefined && changes.aci !== null) {
      // Keep ACI 0 (ByBlock) and 256 (ByLayer) symbolic. Baking them to the
      // entity RGB makes `\C256` / `\C0` inherit an explicit entity colour
      // (for example ACI 4 cyan) instead of the layer or block colour, and
      // the next `\C7` then has to fight that baked RGB.
      this._currentContext.color.aci = changes.aci
    } else if (changes.rgb) {
      this._currentContext.color.rgb = changes.rgb
    }
  }

  /**
   * Apply color changes from a full snapshot restore.
   * This variant accepts null to switch back to ACI-based color.
   * @param changes The full snapshot of properties to restore.
   */
  private applyColorSnapshotChanges(changes: ChangedProperties['changes']) {
    if (changes.aci !== undefined) {
      this._currentContext.color.aci = changes.aci
    }

    if (changes.rgb !== undefined) {
      // rgb can be null to indicate switching back to ACI-based color.
      // Apply it after ACI so a null RGB does not clear the restored index.
      this._currentContext.color.rgb = changes.rgb
    }
  }

  /**
   * Apply width factor changes, resolving relative factors to absolute values.
   *
   * Absolute `\Wvalue;` replaces the current width factor. Relative `\Wvaluex;`
   * multiplies the current width factor (AutoCAD / ezdxf semantics).
   *
   * @param widthFactor Width factor change data.
   */
  private applyWidthFactorChange(
    widthFactor: ChangedProperties['changes']['widthFactor']
  ) {
    if (!widthFactor) return
    if (widthFactor.isRelative) {
      this._currentContext.widthFactor = {
        value: widthFactor.value * this._currentContext.widthFactor.value,
        isRelative: false
      }
    } else {
      this._currentContext.widthFactor = {
        value: widthFactor.value,
        isRelative: false
      }
    }
  }

  /**
   * Apply cap height changes, either as a relative scale or absolute font height.
   * @param capHeight Cap height change data.
   */
  private applyCapHeightChange(
    capHeight: ChangedProperties['changes']['capHeight']
  ) {
    if (!capHeight) return
    if (capHeight.isRelative) {
      this.changeFontSizeScaleFactor(capHeight.value)
    } else {
      this.changeFontHeight(capHeight.value)
    }
  }

  /**
   * Apply character tracking (spacing) changes.
   * @param charTrackingFactor Character tracking change data.
   */
  private applyCharTrackingChange(
    charTrackingFactor: ChangedProperties['changes']['charTrackingFactor']
  ) {
    if (!charTrackingFactor) return
    if (charTrackingFactor.isRelative) {
      this._currentContext.charTrackingFactor = {
        value: charTrackingFactor.value + 1,
        isRelative: false
      }
    } else {
      this._currentContext.charTrackingFactor = {
        value: charTrackingFactor.value,
        isRelative: false
      }
    }
  }

  /**
   * Converts a parser `\p` numeric value to drawing units.
   *
   * Scalable (`\px…`) values are multiples of the initial text height; absolute
   * (`\pi…` without `x`) values are already in drawing units.
   */
  private scaleParagraphValue(value: number): number {
    const scalable = this._options.paragraphValuesScalable !== false
    return scalable ? value * this.defaultFontSize : value
  }

  /**
   * Converts parser `paragraph.tabs` values into absolute drawing-unit stops.
   *
   * Left stops are plain numbers; right/center are `"rN"` / `"cN"`. Positions use
   * the same scale as indent/left/right ({@link scaleParagraphValue}).
   */
  private parseParagraphTabs(
    tabs: Array<number | string> | undefined
  ): ResolvedTabStop[] {
    if (!tabs || tabs.length === 0) return []
    const stops: ResolvedTabStop[] = []
    for (const tab of tabs) {
      if (typeof tab === 'number' && Number.isFinite(tab)) {
        stops.push({
          position: this.scaleParagraphValue(tab),
          align: 'left'
        })
        continue
      }
      if (typeof tab !== 'string') continue
      const match = tab.match(TAB_STOP_STRING_RE)
      if (!match) continue
      const value = parseFloat(match[2])
      if (!Number.isFinite(value)) continue
      stops.push({
        position: this.scaleParagraphValue(value),
        align: match[1].toLowerCase() === 'r' ? 'right' : 'center'
      })
    }
    stops.sort((a, b) => a.position - b.position)
    return stops
  }

  /**
   * Applies custom tab stops from a paragraph snapshot.
   * An empty `tabs` array clears custom stops and restores AutoCAD defaults.
   */
  private applyParagraphTabs(
    paragraph: ChangedProperties['changes']['paragraph']
  ) {
    if (!paragraph || !('tabs' in paragraph)) return
    this._tabStops = this.parseParagraphTabs(
      paragraph.tabs as Array<number | string> | undefined
    )
  }

  /**
   * Absolute pen X from the MText box left edge (before alignment translation).
   */
  private absolutePenX(): number {
    return this._currentLeftMargin + this._hOffset
  }

  /**
   * Finds the next tab stop strictly past the current absolute pen position.
   *
   * With no custom stops, uses defaults at 4k × height. Past the last custom
   * stop, continues with the last inter-stop gap (or 4 × height when only one
   * custom stop exists).
   */
  private resolveNextTabStop(absolutePen: number): ResolvedTabStop {
    const height = this.defaultFontSize
    const defaultInterval = 4 * height

    if (this._tabStops.length === 0) {
      const n = Math.floor(absolutePen / defaultInterval) + 1
      return { position: Math.max(n, 1) * defaultInterval, align: 'left' }
    }

    for (const stop of this._tabStops) {
      if (stop.position > absolutePen) {
        return stop
      }
    }

    const last = this._tabStops[this._tabStops.length - 1]
    const gap =
      this._tabStops.length >= 2
        ? last.position - this._tabStops[this._tabStops.length - 2].position
        : defaultInterval
    const safeGap = gap > 0 ? gap : defaultInterval
    const steps = Math.floor((absolutePen - last.position) / safeGap) + 1
    return {
      position: last.position + steps * safeGap,
      align: 'left'
    }
  }

  /**
   * Measures the drawing-unit width of characters that belong to the current
   * tab field (from `fromIndex` until the next tab, paragraph break, or end).
   *
   * Temporarily applies inline style changes (`\W`, `\H`, `\f`, …) so right /
   * center tabs match the width that `processChar` will actually advance, then
   * restores layout style so the following render pass starts from the same
   * state as before the look-ahead.
   */
  private measureTabSegmentWidth(
    tokens: MTextToken[],
    fromIndex: number
  ): number {
    const savedContext = this._currentContext.clone()
    const savedStack = this._contextStack.map(ctx => ctx.clone())
    const savedLeftMargin = this._currentLeftMargin
    const savedRightMargin = this._currentRightMargin
    const savedIndent = this._currentIndent
    const savedTabStops = this._tabStops.slice()
    const savedHOffset = this._hOffset
    const savedAlign = this._currentHorizontalAlignment

    let width = 0
    try {
      for (let i = fromIndex; i < tokens.length; i++) {
        const token = tokens[i]
        if (
          token.type === TokenType.TABULATOR ||
          token.type === TokenType.NEW_PARAGRAPH ||
          token.type === TokenType.NEW_COLUMN ||
          token.type === TokenType.WRAP_AT_DIMLINE
        ) {
          break
        }
        if (token.type === TokenType.PROPERTIES_CHANGED) {
          const item = token.data as ChangedProperties
          if (item.command === undefined) {
            while (this._contextStack.length > item.depth) {
              this._currentContext = this._contextStack.pop()!
            }
            this.processFormat(item)
          } else {
            while (this._contextStack.length < item.depth) {
              this._contextStack.push(this._currentContext.clone())
            }
            this.processFormat(item)
          }
          continue
        }
        if (token.type === TokenType.WORD) {
          width += this.measureTokenTextWidth(token.data)
        } else if (
          token.type === TokenType.SPACE ||
          token.type === TokenType.NBSP
        ) {
          width += this.currentBlankAdvance
        } else if (token.type === TokenType.STACK) {
          const [numerator, denominator] = token.data as string[]
          width += Math.max(
            this.measureTokenTextWidth(numerator ?? ''),
            this.measureTokenTextWidth(denominator ?? '')
          )
        } else if (token.type === TokenType.PERCENT_SYMBOL) {
          // Approximate with a single glyph cell; percent expansion is rare in tab fields.
          width += this.currentBlankAdvance
        }
      }
    } finally {
      this._currentContext = savedContext
      this._contextStack = savedStack
      this._currentLeftMargin = savedLeftMargin
      this._currentRightMargin = savedRightMargin
      this._currentIndent = savedIndent
      this._tabStops = savedTabStops
      this._hOffset = savedHOffset
      this._currentHorizontalAlignment = savedAlign
    }
    return width
  }

  /**
   * Width of a word token payload (string or string array) at the current style.
   * Uses the same advance as {@link processChar} (`layoutAdvance ?? shape.width`).
   */
  private measureTokenTextWidth(data: unknown): number {
    const parts = Array.isArray(data)
      ? data.filter((part): part is string => typeof part === 'string')
      : typeof data === 'string'
        ? [data]
        : []
    let width = 0
    for (const part of parts) {
      for (const char of part) {
        const resolved = this.resolveCharShape(char)
        if (!resolved?.shape) {
          width += this.currentBlankAdvance
          continue
        }
        const advance = resolved.layoutAdvance ?? resolved.shape.width
        width += this.penAdvance(advance)
      }
    }
    return width
  }

  /**
   * Advances the horizontal pen to the next tab stop.
   *
   * Left tabs jump the pen to the stop. Right/center tabs measure the following
   * field and align its trailing/center edge to the stop.
   */
  private processTabulator(tokens: MTextToken[], tokenIndex: number) {
    const absolutePen = this.absolutePenX()
    const stop = this.resolveNextTabStop(absolutePen)
    let targetAbsolute = stop.position

    if (stop.align === 'right' || stop.align === 'center') {
      const fieldWidth = this.measureTabSegmentWidth(tokens, tokenIndex + 1)
      targetAbsolute =
        stop.align === 'right'
          ? stop.position - fieldWidth
          : stop.position - fieldWidth / 2
    }

    this._hOffset = targetAbsolute - this._currentLeftMargin
    this.captureCurrentLineAdvance()
  }

  /**
   * Applies indent and margins from a paragraph snapshot only.
   *
   * Used when exiting `{}` formatting groups: the parser restores full context
   * including `paragraph.align`, but paragraph alignment is not scoped to `{}`
   * (see class comment on `_currentHorizontalAlignment`). Restoring align here
   * would undo an active `\\p...` alignment before the line is finalized.
   */
  private applyParagraphMarginsOnly(
    paragraph: ChangedProperties['changes']['paragraph']
  ) {
    if (!paragraph) return
    this.applyParagraphIndentAndMargins(paragraph)
  }

  /**
   * Apply paragraph-level changes such as alignment and margins.
   * @param paragraph Paragraph change data.
   */
  private applyParagraphChange(
    paragraph: ChangedProperties['changes']['paragraph']
  ) {
    if (!paragraph) return
    if ('align' in paragraph) {
      this._currentHorizontalAlignment =
        paragraph.align as MTextParagraphAlignment
    }
    this.applyParagraphIndentAndMargins(paragraph)
  }

  /**
   * Updates first-line indent, left/right margins, and tab stops from a
   * paragraph snapshot.
   *
   * When the current visual line has no glyphs yet and `indent` is present, the
   * horizontal pen is set to the (possibly updated) first-line indent. That
   * matches AutoCAD when `\P` is followed by `\pi0;` — `startNewParagraph`
   * would otherwise leave the previous indent on the pen, and adding the new
   * indent (0) would not clear it. Align/tabs/margins-only `\p` commands must
   * not reset the pen, or leading spaces/tabs on the new paragraph are wiped.
   */
  private applyParagraphIndentAndMargins(
    paragraph: NonNullable<ChangedProperties['changes']['paragraph']>
  ) {
    const previousIndent = this._currentIndent
    if (typeof paragraph.indent === 'number') {
      this._currentIndent = this.scaleParagraphValue(paragraph.indent)
    }
    if (typeof paragraph.left === 'number') {
      this._currentLeftMargin = this.scaleParagraphValue(paragraph.left)
    }
    if (typeof paragraph.right === 'number') {
      this._currentRightMargin = this.scaleParagraphValue(paragraph.right)
    }
    this.applyParagraphTabs(paragraph)

    // Only indent updates reposition the pen. Align/tabs/margins-only `\p`
    // must not clear leading spaces/tabs on an empty visual line.
    if (typeof paragraph.indent !== 'number') return

    if (!this._lineHasRenderableChar) {
      this._hOffset = this._currentIndent
    } else if (this._currentIndent !== previousIndent) {
      this._hOffset += this._currentIndent - previousIndent
    }
  }

  /**
   * Start a new paragraph by flushing the current line and applying the
   * persisted first-line indent.
   *
   * AutoCAD keeps `\p` paragraph properties (alignment, indent, margins)
   * until the next `\p` command. `\P` only ends the current paragraph.
   *
   * @param geometries Current text geometries to process
   * @param lineGeometries Current line geometries to process
   * @param meshCharBoxes Mesh char boxes to flush with the current line
   * @param lineCharBoxes Line char boxes to flush with the current line
   * @param group The group to add processed geometries to
   */
  private startNewParagraph(
    geometries: THREE.BufferGeometry[],
    lineGeometries: THREE.BufferGeometry[],
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[],
    group: THREE.Group
  ) {
    this.recordVisualLineBreak(meshCharBoxes, lineCharBoxes)
    this.processGeometries(
      geometries,
      lineGeometries,
      meshCharBoxes,
      lineCharBoxes,
      group
    )
    this.advanceToNextLine(false)
    this._hOffset = this._currentIndent
  }

  /**
   * Renders one SHX shape glyph for AutoCAD SHAPE entities.
   *
   * @param shapeName Optional SHX shape name from the SHAPE entity.
   * @param shapeNumber Optional SHX shape number from the SHAPE entity.
   * @returns A single styled THREE.js object for the resolved shape, or `undefined` when lookup fails.
   */
  processShapeGlyph(
    shapeName?: string,
    shapeNumber?: number
  ): THREE.Object3D | undefined {
    const resolved = this.resolveShapeGlyph(shapeName, shapeNumber)
    if (!resolved) {
      return undefined
    }

    this._lineBatchEntries = []
    this._meshBatchEntries = []
    const geometries: THREE.BufferGeometry[] = []
    const lineGeometries: THREE.BufferGeometry[] = []
    const meshCharBoxes: CharBox[] = []
    const lineCharBoxes: CharBox[] = []
    const charY =
      this.flowDirection === MTextFlowDirection.BOTTOM_TO_TOP
        ? 0
        : -this.currentLayoutFontSize

    const advance = this.buildShapeGeometry(
      resolved.shape,
      resolved.label,
      0,
      charY,
      geometries,
      lineGeometries,
      meshCharBoxes,
      lineCharBoxes
    )

    this._totalHeight = this.currentLayoutFontSize
    this._maxFontSize = this.currentLayoutFontSize
    this._maxLayoutFontSize = this.currentLayoutFontSize
    this._maxLineAdvance = advance

    const object = this.toThreeObject(
      geometries,
      lineGeometries,
      meshCharBoxes,
      lineCharBoxes,
      CharBoxType.CHAR
    )
    if (object) {
      object.userData.logicalAdvanceWidth = advance
    }
    return object
  }

  /**
   * Resolves a SHX shape glyph by name and/or numeric code for SHAPE entities.
   *
   * Name lookup is attempted first; numeric lookup is used when the name is absent
   * or does not match. Unlike MText, failed SHAPE lookups do not fall back to `?`.
   *
   * @param shapeName Optional SHX shape name.
   * @param shapeNumber Optional SHX shape number.
   * @returns Resolved shape and display label, or `undefined` when not found.
   */
  private resolveShapeGlyph(
    shapeName?: string,
    shapeNumber?: number
  ): { shape: BaseTextShape; label: string } | undefined {
    const size = this.currentLayoutFontSize
    const fontName = this.textStyle.font.toLowerCase()
    const trimmedName = shapeName?.trim()
    const hasNumber = shapeNumber != null && shapeNumber !== 0

    if (trimmedName) {
      const byName = this.fontManager.getShapeByName(trimmedName, fontName, size)
      if (byName) {
        return { shape: byName, label: trimmedName }
      }
    }

    if (hasNumber) {
      const byCode = this.fontManager.getShapeByCode(shapeNumber!, fontName, size)
      if (byCode) {
        return { shape: byCode, label: String.fromCharCode(shapeNumber!) }
      }
    }

    // SHAPE entities have no "?" placeholder when name/number lookup fails.
    return undefined
  }

  /**
   * Builds geometry for one glyph and appends it to the output buffers.
   *
   * @returns Horizontal advance width after width factor and oblique skew.
   */
  private buildShapeGeometry(
    shape: BaseTextShape,
    label: string,
    charX: number,
    charY: number,
    geometries: THREE.BufferGeometry[],
    lineGeometries: THREE.BufferGeometry[],
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[]
  ): number {
    const { matrix, obliqueExtraAdvance } = this.buildCharTransformMatrix(
      charX,
      charY,
      this.currentLayoutFontSize,
      shape.geometryScale
    )
    const canonical = this.getGlyphGeometry(shape)
    this.expandJustificationFromGlyph(shape, canonical, charX, charY)
    this.appendCharGeometry(
      shape,
      label,
      canonical,
      matrix,
      geometries,
      meshCharBoxes,
      lineCharBoxes
    )

    return (
      shape.width * this.currentWidthFactor +
      obliqueExtraAdvance * this.currentWidthFactor
    )
  }

  /**
   * Filled mesh glyphs or sampled contour strokes, depending on
   * {@link MTextFormatOptions.meshFontRenderMode}.
   */
  private getGlyphGeometry(shape: BaseTextShape): THREE.BufferGeometry {
    TextRenderProfiler.notePlacedChar()
    return this._options.meshFontRenderMode === 'line'
      ? shape.toStrokeGeometry()
      : shape.toGeometry()
  }

  /**
   * Builds the world transform for one glyph (width factor, oblique, bold, translate).
   *
   * @param charX Horizontal glyph origin in drawing space.
   * @param charY Vertical glyph origin in drawing space.
   * @param charHeight Layout font height used for oblique advance calculation.
   * @returns Composite transform matrix and extra horizontal advance introduced by oblique skew.
   */
  private buildCharTransformMatrix(
    charX: number,
    charY: number,
    charHeight: number,
    geometryScale = 1
  ): { matrix: THREE.Matrix4; obliqueExtraAdvance: number } {
    // Mesh glyphs are cached at unit size; bake height into the placement matrix
    // so one outline serves every text height in the drawing.
    const sx = this.currentWidthFactor * geometryScale
    const sy = geometryScale
    _scaleMatrix.makeScale(sx, sy, 1)

    let obliqueAngle = this._currentContext.oblique
    if (this._currentContext.italic) {
      obliqueAngle += 15
    }

    let obliqueExtraAdvance = 0
    if (obliqueAngle) {
      const angleRad = (obliqueAngle * Math.PI) / 180
      _skewMatrix.set(
        1,
        Math.tan(angleRad),
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        1
      )
      obliqueExtraAdvance = Math.tan(angleRad) * charHeight
    } else {
      _skewMatrix.identity()
    }

    const fontType = this.fontManager.getFontType(this.currentFont)
    if (this._currentContext.bold && fontType === 'mesh') {
      _boldMatrix.makeScale(1.06, 1.06, 1)
    } else {
      _boldMatrix.identity()
    }

    _translateMatrix.makeTranslation(charX, charY, 0)

    const matrix = new THREE.Matrix4()
    matrix
      .copy(_translateMatrix)
      .multiply(_boldMatrix)
      .multiply(_skewMatrix)
      .multiply(_scaleMatrix)

    return { matrix, obliqueExtraAdvance }
  }

  /**
   * Appends one glyph's geometry to the active batch buffers and optional char boxes.
   *
   * Mesh fonts (tagged via {@link isMeshGlyphGeometry}) are queued in
   * {@link _meshBatchEntries} and merged once via {@link TextGeometryBuilder.mergeMeshGeometries}.
   * Line fonts are queued in
   * {@link _lineBatchEntries} for later merge via {@link TextGeometryBuilder.mergeLineGeometries}.
   *
   * @param shape Source text shape for the glyph.
   * @param label Character label stored on geometry and char boxes.
   * @param canonical Untransformed glyph geometry from the font.
   * @param matrix World transform to apply to the glyph.
   * @param geometries Unused. Mesh glyphs are queued on {@link _meshBatchEntries}.
   * @param meshCharBoxes Accumulator for mesh-glyph picking boxes.
   * @param lineCharBoxes Accumulator for line-glyph picking boxes.
   */
  private appendCharGeometry(
    shape: BaseTextShape,
    label: string,
    canonical: THREE.BufferGeometry,
    matrix: THREE.Matrix4,
    geometries: THREE.BufferGeometry[],
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[]
  ): void {
    if (isMeshGlyphGeometry(canonical)) {
      this._meshBatchEntries.push({ geometry: canonical, matrix })

      if (this._options.collectCharBoxes !== false) {
        if (!canonical.boundingBox) {
          canonical.computeBoundingBox()
        }
        _charBox.copy(canonical.boundingBox!).applyMatrix4(matrix)
        meshCharBoxes.push({
          type: CharBoxType.CHAR,
          box: new THREE.Box3().copy(_charBox),
          char: label,
          children: []
        })
        this._lastCharBoxTarget = 'mesh'
      }
      return
    }

    this._lineBatchEntries.push({ geometry: canonical, matrix })

    if (this._options.collectCharBoxes !== false) {
      if (!canonical.boundingBox) {
        canonical.computeBoundingBox()
      }
      _charBox.copy(canonical.boundingBox!).applyMatrix4(matrix)
      lineCharBoxes.push({
        type: CharBoxType.CHAR,
        box: new THREE.Box3().copy(_charBox),
        char: label,
        children: []
      })
      this._lastCharBoxTarget = 'line'
    }
  }

  private expandJustificationBox(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number
  ) {
    if (
      !Number.isFinite(minX) ||
      !Number.isFinite(minY) ||
      !Number.isFinite(maxX) ||
      !Number.isFinite(maxY)
    ) {
      return
    }
    const box = this._justificationBox
    box.minX = Math.min(box.minX, minX, maxX)
    box.minY = Math.min(box.minY, minY, maxY)
    box.maxX = Math.max(box.maxX, minX, maxX)
    box.maxY = Math.max(box.maxY, minY, maxY)
    box.empty = false
  }

  /**
   * Adds one glyph's unslanted ink to the TEXT justification box. Oblique
   * shear is a display transform; AutoCAD justifies the unslanted box.
   */
  private expandJustificationFromGlyph(
    shape: BaseTextShape,
    canonical: THREE.BufferGeometry,
    charX: number,
    charY: number
  ) {
    if (!canonical.boundingBox) {
      canonical.computeBoundingBox()
    }
    const bounds = canonical.boundingBox
    if (!bounds || bounds.isEmpty()) {
      return
    }
    const sx = this.currentWidthFactor * (shape.geometryScale || 1)
    const sy = shape.geometryScale || 1
    this.expandJustificationBox(
      charX + bounds.min.x * sx,
      charY + bounds.min.y * sy,
      charX + bounds.max.x * sx,
      charY + bounds.max.y * sy
    )
  }

  /**
   * Creates a two-point line decoration geometry (underline, overline, strike-through).
   *
   * @param lineGeometries Accumulator for line-based decoration geometry.
   * @param vertices Six floats: start `(x,y,z)` and end `(x,y,z)` in drawing space.
   */
  private pushDecorationLine(
    lineGeometries: THREE.BufferGeometry[],
    vertices: number[]
  ): void {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vertices), 3))
    geometry.setIndex([0, 1])
    geometry.userData = { isDecoration: true }
    lineGeometries.push(geometry)
  }

  /**
   * Render the specified texts
   * @param tokens Parsed MText token stream from the parser.
   * @returns A {@link THREE.Group} containing merged line/mesh objects and layout metadata.
   */
  processText(tokens: Generator<MTextToken>) {
    const profile = TextRenderProfiler.enabled
    const t0 = profile ? performance.now() : 0
    const leafBefore = profile ? TextRenderProfiler.geometryLeafTotalMs() : 0

    this._lastCharBoxTarget = undefined
    this._lineBatchEntries = []
    this._meshBatchEntries = []
    const geometries: THREE.BufferGeometry[] = []
    const lineGeometries: THREE.BufferGeometry[] = []
    const meshCharBoxes: CharBox[] = []
    const lineCharBoxes: CharBox[] = []

    const group: THREE.Group = new THREE.Group()

    // Materialize so TABULATOR can look ahead for right/center field width.
    const tokenList = Array.from(tokens)
    for (let tokenIndex = 0; tokenIndex < tokenList.length; tokenIndex++) {
      const token = tokenList[tokenIndex]
      if (token.type === TokenType.NEW_PARAGRAPH) {
        this.startNewParagraph(
          geometries,
          lineGeometries,
          meshCharBoxes,
          lineCharBoxes,
          group
        )
      } else if (token.type === TokenType.TABULATOR) {
        this.processTabulator(tokenList, tokenIndex)
      } else if (token.type === TokenType.WORD) {
        const words = token.data
        if (Array.isArray(words)) {
          words.forEach(word =>
            this.processWord(
              word,
              geometries,
              lineGeometries,
              meshCharBoxes,
              lineCharBoxes
            )
          )
        } else if (typeof words === 'string' && words.length > 0) {
          this.processWord(
            words,
            geometries,
            lineGeometries,
            meshCharBoxes,
            lineCharBoxes
          )
        }
      } else if (token.type === TokenType.SPACE) {
        this.processBlank(lineGeometries, meshCharBoxes, lineCharBoxes)
      } else if (token.type === TokenType.PERCENT_SYMBOL) {
        this.processPercentSymbol(
          token.data as PercentSymbolData,
          geometries,
          lineGeometries,
          meshCharBoxes,
          lineCharBoxes
        )
      } else if (token.type === TokenType.PROPERTIES_CHANGED) {
        // FLUSH before changing style: ensures all geometries up to this point use the previous style.
        // This is critical for correct color/formatting application within a line.
        this.processGeometries(
          geometries,
          lineGeometries,
          meshCharBoxes,
          lineCharBoxes,
          group
        )

        const item = token.data as ChangedProperties
        if (item.command === undefined) {
          // Restore contexts to match parser depth.
          while (this._contextStack.length > item.depth) {
            this._currentContext = this._contextStack.pop()!
          }
          this.processFormat(item)
        } else {
          // Snapshot context once per depth level. Multiple commands in one {}
          // must share the same base context so restore works correctly.
          while (this._contextStack.length < item.depth) {
            this._contextStack.push(this._currentContext.clone())
          }
          this.processFormat(item)
        }
      } else if (token.type === TokenType.STACK) {
        // Flush pending regular text first so it won't be grouped into this stack char box.
        this.processGeometries(
          geometries,
          lineGeometries,
          meshCharBoxes,
          lineCharBoxes,
          group
        )

        const stackData = token.data as string[]
        this.processStack(
          stackData,
          geometries,
          lineGeometries,
          meshCharBoxes,
          lineCharBoxes
        )
        const stackType =
          stackData[2] === '^' ? CharBoxType.CHAR : CharBoxType.STACK
        this.processGeometries(
          geometries,
          lineGeometries,
          meshCharBoxes,
          lineCharBoxes,
          group,
          stackType
        )
      }
    }

    if (this.hasPendingDrawables(geometries, lineGeometries)) {
      this.processGeometries(
        geometries,
        lineGeometries,
        meshCharBoxes,
        lineCharBoxes,
        group
      )
    }
    // Keep char boxes even when no visible geometry exists (empty lines, spaces only).
    else if (meshCharBoxes.length > 0 || lineCharBoxes.length > 0) {
      this.processGeometries(
        geometries,
        lineGeometries,
        meshCharBoxes,
        lineCharBoxes,
        group
      )
    }

    this.processLastLine()
    this.captureCurrentLineAdvance()
    this.recordCurrentLineLayout()
    group.userData.lineLayouts = this._lineLayouts.map((line, index) => ({
      ...line,
      breakIndex:
        index < this._lineLayouts.length - 1
          ? this._lineBreakIndices[index]
          : undefined
    }))
    group.userData.logicalAdvanceWidth = this._maxLineAdvance
    if (!this._justificationBox.empty) {
      group.userData.textJustificationBox = {
        minX: this._justificationBox.minX,
        minY: this._justificationBox.minY,
        maxX: this._justificationBox.maxX,
        maxY: this._justificationBox.maxY
      }
    }

    if (profile) {
      TextRenderProfiler.addProcessTextResidual(
        performance.now() - t0,
        leafBefore
      )
    }
    return group
  }

  /**
   * True when the current style segment still has mesh glyphs, line glyphs, or decorations to flush.
   */
  private hasPendingDrawables(
    geometries: THREE.BufferGeometry[],
    lineGeometries: THREE.BufferGeometry[]
  ): boolean {
    return (
      geometries.length > 0 ||
      lineGeometries.length > 0 ||
      this._lineBatchEntries.length > 0 ||
      this._meshBatchEntries.length > 0
    )
  }

  /**
   * Flushes pending geometry and char boxes into a styled THREE.js object on `group`.
   *
   * When only char boxes exist (spaces, empty lines), creates a marker object with
   * layout metadata and no visible geometry.
   *
   * @param geometries Pending mesh geometries for the current style segment.
   * @param lineGeometries Pending line geometries and decorations for the current style segment.
   * @param meshCharBoxes Mesh-glyph char boxes collected since the last flush.
   * @param lineCharBoxes Line-glyph char boxes collected since the last flush.
   * @param group Parent group receiving the created object.
   * @param charBoxType Char-box classification stored on the flushed object.
   */
  private processGeometries(
    geometries: THREE.BufferGeometry[],
    lineGeometries: THREE.BufferGeometry[],
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[],
    group: THREE.Group,
    charBoxType: CharBoxType = CharBoxType.CHAR
  ) {
    const finalCharCount = this.countFinalCharBoxes(
      meshCharBoxes,
      lineCharBoxes,
      charBoxType
    )

    if (this.hasPendingDrawables(geometries, lineGeometries)) {
      const object = this.toThreeObject(
        geometries,
        lineGeometries,
        meshCharBoxes,
        lineCharBoxes,
        charBoxType
      )
      group.add(object)
      this._currentLineObjects.push(object)
      geometries.length = 0
      lineGeometries.length = 0
      this._lineBatchEntries = []
      this._meshBatchEntries = []
      meshCharBoxes.length = 0
      lineCharBoxes.length = 0
      this._processedCharCount += finalCharCount
    } else if (meshCharBoxes.length > 0 || lineCharBoxes.length > 0) {
      const object = new THREE.Object3D()
      object.userData.bboxIntersectionCheck = true
      object.userData.charBoxType = charBoxType
      object.userData.layout = {
        chars: [...meshCharBoxes, ...lineCharBoxes]
      }
      group.add(object)
      this._currentLineObjects.push(object)
      meshCharBoxes.length = 0
      lineCharBoxes.length = 0
      this._processedCharCount += finalCharCount
    }
  }

  /**
   * True when every code point is in Basic Latin / Latin-1 (drawing numbers,
   * hyphens, etc.). CJK and other scripts soft-wrap between characters.
   */
  private isLatinAsciiRun(word: string): boolean {
    for (const ch of word) {
      const code = ch.codePointAt(0) ?? 0
      if (code >= 0x0100) {
        return false
      }
    }
    return word.length > 0
  }

  /**
   * Lays out and renders one parser word token, breaking to a new visual line when needed.
   *
   * - CJK / non-Latin: no whole-word wrap — {@link processChar} breaks between
   *   characters when the pen has already reached the defined width (a glyph
   *   that starts inside may slightly overshoot).
   * - Latin/ASCII: wrap only at word boundaries (spaces). AutoCAD/GstarCAD do
   *   not hyphenate: a token wider than the column stays on one visual line and
   *   overflows the box (e.g. part numbers like `1157*25*1.5`). A short run that
   *   only slightly overshoots after CJK (e.g. `秘密-FJP-898E-G`) may stay on
   *   the current line with a small overhang.
   *
   * @param word Character sequence for a single word token.
   * @param geometries Mesh geometry accumulator for the active style segment.
   * @param lineGeometries Line geometry accumulator for the active style segment.
   * @param meshCharBoxes Mesh char-box accumulator.
   * @param lineCharBoxes Line char-box accumulator.
   */
  private processWord(
    word: string,
    geometries: THREE.BufferGeometry[],
    lineGeometries: THREE.BufferGeometry[],
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[]
  ) {
    const resolvedChars: Array<{ char: string; shape?: BaseTextShape }> = []
    let wordWidth = 0
    const isLatinRun = this.isLatinAsciiRun(word)

    // Iterate by Unicode code point so supplementary-plane characters (e.g. 😀)
    // are not split into UTF-16 surrogate halves.
    for (const char of word) {
      const resolved = this.resolveCharShape(char)
      const shape = resolved?.shape
      resolvedChars.push({ char, shape })

      if (shape) {
        if (
          this.currentHorizontalAlignment == MTextParagraphAlignment.DISTRIBUTED
        ) {
          wordWidth += shape.width * this.currentWidthFactor
        } else {
          wordWidth += this.penAdvance(shape.width)
        }
      } else {
        wordWidth += this.currentBlankAdvance
      }
    }

    const maxWidth = this.maxLineWidth || Infinity
    if (
      isLatinRun &&
      this.hOffset + wordWidth > maxWidth &&
      this.hOffset > 0
    ) {
      const overflow = this.hOffset + wordWidth - maxWidth
      const allowOverflow =
        this.currentLayoutFontSize * this.currentWidthFactor * 2
      const keepOnLineWithOverhang =
        overflow > 0 && overflow <= allowOverflow && wordWidth <= maxWidth
      if (!keepOnLineWithOverhang) {
        // Western word wrap: move the whole token to the next line. AutoCAD
        // does not then hyphenate; a token wider than the column overflows.
        this.recordVisualLineBreak(meshCharBoxes, lineCharBoxes)
        this.advanceToNextLine(false)
      }
    }

    // Latin/ASCII: never soft-wrap between characters inside one word token.
    if (isLatinRun) {
      this._suppressSoftWrap = true
    }
    try {
      for (const { char } of resolvedChars) {
        this.processChar(
          char,
          geometries,
          lineGeometries,
          meshCharBoxes,
          lineCharBoxes
        )
      }
    } finally {
      if (isLatinRun) {
        this._suppressSoftWrap = false
      }
    }
  }

  /**
   * Renders an MText stack token (`\S...;`) as fraction, superscript, subscript, or tolerance layout.
   *
   * @param stackData Parser stack payload: `[numerator, denominator, divider]`.
   * @param geometries Mesh geometry accumulator.
   * @param lineGeometries Line geometry accumulator.
   * @param meshCharBoxes Mesh char-box accumulator.
   * @param lineCharBoxes Line char-box accumulator.
   */
  private processStack(
    stackData: string[],
    geometries: THREE.BufferGeometry[],
    lineGeometries: THREE.BufferGeometry[],
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[]
  ) {
    const [numerator, denominator, divider] = stackData

    // Store current position and state
    const currentHOffset = this._hOffset
    const currentVOffset = this._vOffset
    const currentWordSpace = this._currentContext.charTrackingFactor.value
    const currentStackFontSize = this.currentFontSize
    const currentFontSizeScaleFactor = this._currentContext.fontSizeScaleFactor

    // First pass: calculate widths
    this._hOffset = currentHOffset
    this._currentContext.charTrackingFactor = { value: 1, isRelative: false }
    let numeratorWidth = 0
    for (const char of numerator) {
      const shape = this.getCharShape(char)
      if (shape) {
        numeratorWidth += shape.width * this.currentWidthFactor
      }
    }

    this._hOffset = currentHOffset
    let denominatorWidth = 0
    for (const char of denominator) {
      const shape = this.getCharShape(char)
      if (shape) {
        denominatorWidth += shape.width * this.currentWidthFactor
      }
    }

    const fractionWidth = Math.max(numeratorWidth, denominatorWidth)
    const numeratorOffset = (fractionWidth - numeratorWidth) / 2
    const denominatorOffset = (fractionWidth - denominatorWidth) / 2

    // Handle different stack types based on divider
    if (divider === '^') {
      // Superscript case
      if (numerator && !denominator) {
        this._currentContext.fontSizeScaleFactor =
          currentFontSizeScaleFactor * 0.7
        this.calcuateLineParams()

        const superscriptGeometries: THREE.BufferGeometry[] = []
        const superscriptLineGeometries: THREE.BufferGeometry[] = []
        const superscriptMeshCharBoxes: CharBox[] = []
        const superscriptLineCharBoxes: CharBox[] = []

        this._hOffset = currentHOffset
        this._vOffset = this.convertTopAlignedVOffset(
          currentVOffset + currentStackFontSize * 0.1,
          this.currentFontSize
        )
        for (const char of numerator) {
          this.processChar(
            char,
            superscriptGeometries,
            superscriptLineGeometries,
            superscriptMeshCharBoxes,
            superscriptLineCharBoxes
          )
        }
        geometries.push(...superscriptGeometries)
        lineGeometries.push(...superscriptLineGeometries)
        meshCharBoxes.push(...superscriptMeshCharBoxes)
        lineCharBoxes.push(...superscriptLineCharBoxes)
        this._hOffset = currentHOffset + numeratorWidth

        this._currentContext.fontSizeScaleFactor = currentFontSizeScaleFactor
        this.calcuateLineParams()
      }

      // Subscript case
      else if (!numerator && denominator) {
        this._currentContext.fontSizeScaleFactor =
          currentFontSizeScaleFactor * 0.7
        this.calcuateLineParams()

        const subscriptGeometries: THREE.BufferGeometry[] = []
        const subscriptLineGeometries: THREE.BufferGeometry[] = []
        const subscriptMeshCharBoxes: CharBox[] = []
        const subscriptLineCharBoxes: CharBox[] = []

        this._hOffset = currentHOffset
        this._vOffset = this.convertTopAlignedVOffset(
          currentVOffset - currentStackFontSize * 0.6,
          this.currentFontSize
        )
        for (const char of denominator) {
          this.processChar(
            char,
            subscriptGeometries,
            subscriptLineGeometries,
            subscriptMeshCharBoxes,
            subscriptLineCharBoxes
          )
        }
        geometries.push(...subscriptGeometries)
        lineGeometries.push(...subscriptLineGeometries)
        meshCharBoxes.push(...subscriptMeshCharBoxes)
        lineCharBoxes.push(...subscriptLineCharBoxes)
        this._hOffset = currentHOffset + denominatorWidth

        this._currentContext.fontSizeScaleFactor = currentFontSizeScaleFactor
        this.calcuateLineParams()
      }

      // Tolerance / vertical stack with both upper and lower parts (e.g. \S+0.021^0;).
      // Stack elements are left-aligned, with the lower part bottom aligned to the main text bottom.
      else if (numerator && denominator) {
        const fontScaleFactor = this._currentContext.fontScaleFactor || 1
        const mainLayoutFontSize =
          (this._maxFontSize || this.currentFontSize) / fontScaleFactor
        const toleranceUsesDefaultScale =
          Math.abs(this.currentLayoutFontSize - mainLayoutFontSize) < 1e-6
        if (toleranceUsesDefaultScale) {
          this._currentContext.fontSizeScaleFactor =
            currentFontSizeScaleFactor * 0.7
          this.calcuateLineParams()
        }

        const stackWidth = Math.max(numeratorWidth, denominatorWidth)
        const upperOffset = 0
        const lowerOffset = 0
        const stackLayoutFontSize = this.currentLayoutFontSize
        const lowerBaseline =
          currentVOffset - mainLayoutFontSize + stackLayoutFontSize
        const upperBaseline = lowerBaseline + this.currentFontSize

        const upperGeometries: THREE.BufferGeometry[] = []
        const upperLineGeometries: THREE.BufferGeometry[] = []
        const upperMeshCharBoxes: CharBox[] = []
        const upperLineCharBoxes: CharBox[] = []

        this._hOffset = currentHOffset + upperOffset
        this._vOffset = upperBaseline
        for (const char of numerator) {
          this.processChar(
            char,
            upperGeometries,
            upperLineGeometries,
            upperMeshCharBoxes,
            upperLineCharBoxes
          )
        }
        geometries.push(...upperGeometries)
        lineGeometries.push(...upperLineGeometries)
        meshCharBoxes.push(...upperMeshCharBoxes)
        lineCharBoxes.push(...upperLineCharBoxes)

        const lowerGeometries: THREE.BufferGeometry[] = []
        const lowerLineGeometries: THREE.BufferGeometry[] = []
        const lowerMeshCharBoxes: CharBox[] = []
        const lowerLineCharBoxes: CharBox[] = []

        this._hOffset = currentHOffset + lowerOffset
        this._vOffset = lowerBaseline
        for (const char of denominator) {
          this.processChar(
            char,
            lowerGeometries,
            lowerLineGeometries,
            lowerMeshCharBoxes,
            lowerLineCharBoxes
          )
        }
        geometries.push(...lowerGeometries)
        lineGeometries.push(...lowerLineGeometries)
        meshCharBoxes.push(...lowerMeshCharBoxes)
        lineCharBoxes.push(...lowerLineCharBoxes)
        this._hOffset = currentHOffset + stackWidth

        if (toleranceUsesDefaultScale) {
          this._currentContext.fontSizeScaleFactor = currentFontSizeScaleFactor
          this.calcuateLineParams()
        }
      }
    } else {
      // Fraction case
      // Second pass: render numerator
      const numeratorGeometries: THREE.BufferGeometry[] = []
      const numeratorLineGeometries: THREE.BufferGeometry[] = []
      const numeratorMeshCharBoxes: CharBox[] = []
      const numeratorLineCharBoxes: CharBox[] = []

      this._hOffset = currentHOffset + numeratorOffset
      this._vOffset = this.convertTopAlignedVOffset(
        currentVOffset + this.currentFontSize * 0.3,
        this.currentFontSize
      )
      for (const char of numerator) {
        this.processChar(
          char,
          numeratorGeometries,
          numeratorLineGeometries,
          numeratorMeshCharBoxes,
          numeratorLineCharBoxes
        )
      }
      geometries.push(...numeratorGeometries)
      lineGeometries.push(...numeratorLineGeometries)
      meshCharBoxes.push(...numeratorMeshCharBoxes)
      lineCharBoxes.push(...numeratorLineCharBoxes)

      // Keep logical char order for stacks: numerator -> divider -> denominator.
      if (divider === '/' || divider === '#') {
        this.recordStackDivider(
          currentHOffset,
          currentVOffset,
          fractionWidth,
          meshCharBoxes,
          lineCharBoxes
        )
      }

      // Render denominator
      const denominatorGeometries: THREE.BufferGeometry[] = []
      const denominatorLineGeometries: THREE.BufferGeometry[] = []
      const denominatorMeshCharBoxes: CharBox[] = []
      const denominatorLineCharBoxes: CharBox[] = []

      this._hOffset = currentHOffset + denominatorOffset
      this._vOffset = this.convertTopAlignedVOffset(
        currentVOffset - this.currentFontSize * 0.6,
        this.currentFontSize
      )
      for (const char of denominator) {
        this.processChar(
          char,
          denominatorGeometries,
          denominatorLineGeometries,
          denominatorMeshCharBoxes,
          denominatorLineCharBoxes
        )
      }
      geometries.push(...denominatorGeometries)
      lineGeometries.push(...denominatorLineGeometries)
      meshCharBoxes.push(...denominatorMeshCharBoxes)
      lineCharBoxes.push(...denominatorLineCharBoxes)

      // Render fraction line if needed
      if (divider === '/' || divider === '#') {
        const lineGeometry = new THREE.BufferGeometry()
        const lineVertices = new Float32Array([
          currentHOffset,
          currentVOffset -
            this.currentFontSize * 0.8 +
            this.defaultFontSize * STACK_VERTICAL_SHIFT_FACTOR,
          0,
          currentHOffset + fractionWidth,
          currentVOffset -
            this.currentFontSize * 0.8 +
            this.defaultFontSize * STACK_VERTICAL_SHIFT_FACTOR,
          0
        ])
        lineGeometry.setAttribute(
          'position',
          new THREE.BufferAttribute(lineVertices, 3)
        )
        lineGeometry.setIndex([0, 1])
        lineGeometry.userData = { isDecoration: true }
        lineGeometries.push(lineGeometry)
      }

      this._hOffset = currentHOffset + fractionWidth
    }

    // Restore state
    this._vOffset = currentVOffset
    this._currentContext.charTrackingFactor = {
      value: currentWordSpace,
      isRelative: false
    }
  }

  /**
   * Records a zero-height char box for a stack fraction divider in logical char order.
   *
   * @param startX Horizontal start of the fraction bar in drawing space.
   * @param currentVOffset Vertical baseline of the stack relative to the main line.
   * @param width Horizontal extent of the fraction bar.
   * @param meshCharBoxes Mesh char-box accumulator.
   * @param lineCharBoxes Line char-box accumulator.
   */
  private recordStackDivider(
    startX: number,
    currentVOffset: number,
    width: number,
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[]
  ) {
    if (this._options.collectCharBoxes === false) return

    const y =
      currentVOffset -
      this.currentFontSize * 0.8 +
      this.defaultFontSize * STACK_VERTICAL_SHIFT_FACTOR
    const box = new THREE.Box3(
      new THREE.Vector3(startX, y, 0),
      new THREE.Vector3(startX + width, y, 0)
    )

    const target = this.resolveCharBoxTarget(meshCharBoxes, lineCharBoxes)
    if (target === 'mesh') {
      meshCharBoxes.push({
        type: CharBoxType.CHAR,
        box,
        char: STACK_DIVIDER_CHAR,
        children: []
      })
    } else {
      lineCharBoxes.push({
        type: CharBoxType.CHAR,
        box,
        char: STACK_DIVIDER_CHAR,
        children: []
      })
    }
  }

  /**
   * Convert a legacy top-anchored vOffset (used by stack/sub/sup logic) into
   * the current baseline-anchored coordinate system.
   *
   * @param legacyTopAlignedVOffset Vertical position in the legacy top-anchored system.
   * @param fontSize Font size associated with the legacy offset.
   * @returns Baseline-anchored vertical offset for the current layout model.
   */
  private convertTopAlignedVOffset(
    legacyTopAlignedVOffset: number,
    fontSize: number
  ): number {
    return (
      legacyTopAlignedVOffset -
      fontSize +
      this.defaultFontSize +
      this.defaultFontSize * STACK_VERTICAL_SHIFT_FACTOR
    )
  }

  /**
   * Advances the pen by one space width, draws any active text decorations
   * under the blank, and optionally records a space char box.
   *
   * @param lineGeometries Line geometry accumulator for decorations.
   * @param meshCharBoxes Mesh char-box accumulator.
   * @param lineCharBoxes Line char-box accumulator.
   */
  private processBlank(
    lineGeometries: THREE.BufferGeometry[],
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[]
  ) {
    const charX = this._hOffset
    const charY =
      this.flowDirection == MTextFlowDirection.BOTTOM_TO_TOP
        ? this._vOffset
        : this._vOffset - this.currentLayoutFontSize
    this.expandJustificationBox(
      charX,
      charY,
      charX + this.currentBlankAdvance,
      charY + this.currentLayoutFontSize
    )
    this.pushCharDecorations(
      lineGeometries,
      charX,
      charY,
      this.currentBlankAdvance,
      this.currentLayoutFontSize
    )
    if (this._options.collectCharBoxes !== false) {
      const box = new THREE.Box3(
        new THREE.Vector3(charX, charY, 0),
        new THREE.Vector3(
          charX + this.currentBlankAdvance,
          charY + this.currentLayoutFontSize,
          0
        )
      )
      const target = this.resolveCharBoxTarget(meshCharBoxes, lineCharBoxes)
      if (target === 'mesh') {
        meshCharBoxes.push({
          type: CharBoxType.CHAR,
          box,
          char: ' ',
          children: []
        })
      } else {
        lineCharBoxes.push({
          type: CharBoxType.CHAR,
          box,
          char: ' ',
          children: []
        })
      }
    }
    this._hOffset += this.currentBlankAdvance
  }

  /**
   * Records the character index where a visual line break occurs.
   *
   * @param meshCharBoxes Optional pending mesh char boxes included in the break index.
   * @param lineCharBoxes Optional pending line char boxes included in the break index.
   */
  private recordVisualLineBreak(
    meshCharBoxes?: CharBox[],
    lineCharBoxes?: CharBox[]
  ) {
    const breakIndex =
      this._processedCharCount +
      this.countFinalCharBoxes(
        meshCharBoxes ?? [],
        lineCharBoxes ?? [],
        CharBoxType.CHAR
      )
    this._lineBreakIndices.push(breakIndex)
  }

  /**
   * Appends vertical layout metadata for the current visual line to {@link _lineLayouts}.
   */
  private recordCurrentLineLayout() {
    const yBase =
      this.flowDirection == MTextFlowDirection.BOTTOM_TO_TOP
        ? this._vOffset
        : this._vOffset - this.defaultFontSize
    const height = this.currentLineHeight
    this._lineLayouts.push({
      y: yBase + height / 2,
      height
    })
  }

  /**
   * Renders a percent-control-code symbol (`%%...`) or its literal fallback character.
   *
   * @param data Parser payload describing the percent symbol kind and lookup data.
   * @param geometries Mesh geometry accumulator.
   * @param lineGeometries Line geometry accumulator.
   * @param meshCharBoxes Mesh char-box accumulator.
   * @param lineCharBoxes Line char-box accumulator.
   */
  private processPercentSymbol(
    data: PercentSymbolData,
    geometries: THREE.BufferGeometry[],
    lineGeometries: THREE.BufferGeometry[],
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[]
  ): void {
    if (data.kind === 'literal') {
      this.processChar(data.char, geometries, lineGeometries, meshCharBoxes, lineCharBoxes)
      return
    }

    const shape = this.resolvePercentSymbolShape(data)
    this.processChar(
      data.char,
      geometries,
      lineGeometries,
      meshCharBoxes,
      lineCharBoxes,
      shape
    )
  }

  /**
   * Renders one character glyph, including decorations and line-break handling.
   *
   * Missing glyphs are treated as spaces. Soft wrap is decided before placement:
   * break when the pen has already reached the defined width so the next glyph
   * cannot *start* inside the column (CJK may break between any two characters).
   * A glyph that starts inside the column is kept even if its advance slightly
   * overshoots — AutoCAD title-block cells are often sized to N capital-A CJK
   * advances within a fraction of a percent, and wrapping on end-past-width
   * falsely pushes the last ideograph onto the next line. Latin/ASCII word
   * tokens suppress this so they overflow instead of hyphenating. The first
   * glyph on an empty line is always placed even when wider than the box.
   *
   * @param char Character to render.
   * @param geometries Mesh geometry accumulator.
   * @param lineGeometries Line geometry accumulator.
   * @param meshCharBoxes Mesh char-box accumulator.
   * @param lineCharBoxes Line char-box accumulator.
   * @param shapeOverride Optional pre-resolved shape (used by percent symbols and stacks).
   */
  private processChar(
    char: string,
    geometries: THREE.BufferGeometry[],
    lineGeometries: THREE.BufferGeometry[],
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[],
    shapeOverride?: BaseTextShape
  ): void {
    const resolved = shapeOverride
      ? { shape: shapeOverride, sourceFont: this.currentFont }
      : this.resolveCharShape(char)
    const shape = resolved?.shape
    if (!shape) {
      this.processBlank(lineGeometries, meshCharBoxes, lineCharBoxes)
      return
    }

    if (!this._lineHasRenderableChar) {
      this.applyPendingEmptyLineYAdjust()
    }

    const maxWidth = this.maxLineWidth || Infinity

    if (
      !this._suppressSoftWrap &&
      Number.isFinite(maxWidth) &&
      this.hOffset > 0 &&
      this.hOffset >= maxWidth
    ) {
      this.recordVisualLineBreak(meshCharBoxes, lineCharBoxes)
      this.advanceToNextLine(false)
    }

    const isDistributed =
      this.currentHorizontalAlignment == MTextParagraphAlignment.DISTRIBUTED

    const charX = this.hOffset
    const charY =
      this.flowDirection == MTextFlowDirection.BOTTOM_TO_TOP
        ? this.vOffset
        : this.vOffset - this.currentLayoutFontSize
    const charHeight = this.currentLayoutFontSize
    const advanceWidth = resolved?.layoutAdvance ?? shape.width
    const charWidth = advanceWidth * this.currentWidthFactor

    const { matrix, obliqueExtraAdvance } = this.buildCharTransformMatrix(
      charX,
      charY,
      charHeight,
      shape.geometryScale
    )
    const canonical = this.getGlyphGeometry(shape)
    this.expandJustificationFromGlyph(shape, canonical, charX, charY)
    this.appendCharGeometry(
      shape,
      char,
      canonical,
      matrix,
      geometries,
      meshCharBoxes,
      lineCharBoxes
    )

    if (isDistributed) {
      this._hOffset +=
        advanceWidth * this.currentWidthFactor +
        obliqueExtraAdvance * this.currentWidthFactor
    } else {
      this._hOffset += this.penAdvance(advanceWidth, obliqueExtraAdvance)
    }
    this._lineHasRenderableChar = true

    this.pushCharDecorations(
      lineGeometries,
      charX,
      charY,
      charWidth,
      charHeight
    )
  }

  /**
   * Emits the active underline / overline / strike-through segments for one
   * character cell. Blanks call this too so decorations stay continuous
   * across spaces, as AutoCAD draws them.
   *
   * @param lineGeometries Line geometry accumulator.
   * @param charX Left edge of the cell.
   * @param charY Bottom edge of the cell.
   * @param charWidth Cell width.
   * @param charHeight Cell height.
   */
  private pushCharDecorations(
    lineGeometries: THREE.BufferGeometry[],
    charX: number,
    charY: number,
    charWidth: number,
    charHeight: number
  ): void {
    const lineOffset = charHeight * 0.05
    const lineZ = 0.001
    if (this._currentContext.underline) {
      const underlineY = charY - lineOffset
      this.expandJustificationBox(
        charX,
        underlineY,
        charX + charWidth,
        underlineY
      )
      this.pushDecorationLine(lineGeometries, [
        charX,
        underlineY,
        lineZ,
        charX + charWidth,
        underlineY,
        lineZ
      ])
    }

    if (this._currentContext.overline) {
      const overlineY = charY + charHeight + lineOffset
      this.expandJustificationBox(
        charX,
        overlineY,
        charX + charWidth,
        overlineY
      )
      this.pushDecorationLine(lineGeometries, [
        charX,
        overlineY,
        lineZ,
        charX + charWidth,
        overlineY,
        lineZ
      ])
    }

    if (this._currentContext.strikeThrough) {
      const strikeY = charY + charHeight / 2 - charHeight * 0.2
      this.expandJustificationBox(charX, strikeY, charX + charWidth, strikeY)
      this.pushDecorationLine(lineGeometries, [
        charX,
        strikeY,
        lineZ,
        charX + charWidth,
        strikeY,
        lineZ
      ])
    }
  }

  /**
   * Applies horizontal alignment to the final visual line after all tokens are processed.
   */
  private processLastLine() {
    this.processAlignment()
  }

  /**
   * Initializes line metric state from the current font and default text height.
   */
  private initLineParams() {
    this.calcuateLineParams()
  }

  /**
   * Switches the active font family and recomputes derived line metrics.
   *
   * @param fontName Font family name from an inline `\f` command or text style.
   */
  private changeFont(fontName: string) {
    // Infer from the raw `\f` name before stripping the extension. Test doubles
    // may omit inferFontTypeFromName — fall back to extension-only heuristics.
    const preferredType =
      typeof this.fontManager.inferFontTypeFromName === 'function'
        ? this.fontManager.inferFontTypeFromName(fontName)
        : /\.shx$/i.test(fontName)
          ? 'shx'
          : /\.(ttf|otf|woff2?)$/i.test(fontName)
            ? 'mesh'
            : undefined
    let processedFontName = fontName
    if (this._options.removeFontExtension) {
      processedFontName = fontName.replace(/\.(ttf|otf|woff|shx)$/, '')
    }
    // Bare TrueType family names (`YouYuan`, `SimSun`) must not inherit the
    // style Big Font as an SHX-type hint. That forced missing CJK TTF faces
    // onto `hztxt`, which looked wrong and left only SHX strokes in the
    // anchor bbox while earlier SimSun glyphs lived in mesh placements —
    // TopLeft then shifted the block up by about half its height.
    // SHX requests keep the Big Font hint (`\Ftxt8`, `\Ftssdeng,hztxt`).
    const isShxRequest =
      preferredType === 'shx' ||
      /\.shx$/i.test(fontName) ||
      fontName.includes(',')
    // Lowercase to match FontManager's loadedFontMap keys (same as style init).
    this._currentContext.fontFace.family = this.fontManager
      .findAndReplaceFont(processedFontName, {
        preferredType: preferredType ?? (isShxRequest ? undefined : 'mesh'),
        hasBigFont: isShxRequest && !!this.textStyle.bigFont?.trim()
      })
      .toLowerCase()
    // also measures the space of the new face at the new size
    this.calcuateLineParams()
  }

  /**
   * Recalculates font scale factor and drawing-space font size from defaults and scale factors.
   *
   * @param newFontHeight Optional absolute font height override in drawing units.
   */
  private calcuateLineParams(newFontHeight?: number) {
    this._currentContext.fontScaleFactor = this.fontManager.getFontScaleFactor(
      this.currentFont
    )

    const fontHeight =
      newFontHeight || this.defaultFontSize || this.textStyle.fixedTextHeight
    this._currentContext.fontSize =
      fontHeight *
      this._currentContext.fontScaleFactor *
      this._currentContext.fontSizeScaleFactor
    // The space must be measured at the size glyphs are drawn with (font scale
    // factor included) and follow every size change (`\H`, stacks, font
    // switches); otherwise spaces come out narrower than the font's own.
    this._currentContext.blankWidth = this.calculateBlankWidthForFont(
      this.currentFont,
      this._currentContext.fontSize
    )
  }

  /**
   * Returns whether a shape contributes visible stroke or mesh geometry for rendering.
   *
   * @param shape Candidate text shape.
   * @param char Character being resolved (spaces may still be renderable when width > 0).
   * @returns `true` when the shape should be drawn instead of replaced with the not-found glyph.
   */
  private shapeHasStrokeGeometry(shape: BaseTextShape, char: string): boolean {
    const hasStroke =
      typeof shape.hasStrokeGeometry === 'function'
        ? shape.hasStrokeGeometry()
        : shape.width > 0
    if (hasStroke) {
      return true
    }
    return char === ' ' && shape.width > 0
  }

  /**
   * Tries GDT / symbol SHX fonts for a percent-control-code symbol.
   *
   * @param data Parser percent-symbol payload.
   * @returns A symbol-font shape when one is available; otherwise `undefined`.
   */
  private trySymbolFontPercentShape(
    data: PercentSymbolData
  ): BaseTextShape | undefined {
    for (const lookupCode of getPercentSymbolLookupCodes(data)) {
      const symbolShape = this.fontManager.getCodeShapeFromSymbolFonts(
        lookupCode,
        this.currentFontSize
      )
      if (symbolShape && this.shapeHasStrokeGeometry(symbolShape, data.char)) {
        if (this.currentFontSize > this._maxFontSize) {
          this._maxFontSize = this.currentFontSize
        }
        if (this.currentLayoutFontSize > this._maxLayoutFontSize) {
          this._maxLayoutFontSize = this.currentLayoutFontSize
        }
        return symbolShape
      }
    }
    return undefined
  }

  /**
   * Resolves the best available shape for a percent-control-code symbol.
   *
   * Tries symbol-font lookup codes first, then falls back to the primary font glyph.
   *
   * @param data Parser percent-symbol payload.
   * @returns A renderable text shape for the symbol.
   */
  private resolvePercentSymbolShape(
    data: PercentSymbolData
  ): BaseTextShape | undefined {
    return this.trySymbolFontPercentShape(data) ?? this.getCharShape(data.char)
  }

  /**
   * Drawing-space glyph size for a specific face.
   *
   * {@link currentFontSize} is inflated by the *primary* style font's scale
   * factor (SHX cap-height or TrueType capital-A). BIGFONT / fallback faces
   * have their own scale — fetching them at the primary size stretches CJK
   * cells and shifts mixed runs.
   */
  private shapeSizeForFont(fontName: string): number {
    const scale = this.fontManager.getFontScaleFactor(fontName) || 1
    return this.currentLayoutFontSize * scale
  }

  private resolveCharShape(
    char: string
  ):
    | {
        shape: BaseTextShape
        sourceFont: string
        /** Layout advance override (e.g. style BIGFONT cell for mesh fallback). */
        layoutAdvance?: number
      }
    | undefined {
    const primaryFont = this.currentFont
    const primarySize = this.shapeSizeForFont(primaryFont)
    const bigFont = (
      this._currentContext.bigFont !== undefined
        ? this._currentContext.bigFont
        : this.textStyle.bigFont
    )?.trim()
    let shape: BaseTextShape | undefined
    let sourceFont = primaryFont
    let usedSize = primarySize
    let layoutAdvance: number | undefined

    if (this.canProbeFontOwnership()) {
      if (this.fontHasChar(primaryFont, char)) {
        shape = this.fontManager.getCharShape(char, primaryFont, primarySize)
      }
    } else {
      shape = this.fontManager.getCharShape(char, primaryFont, primarySize)
    }

    if (!shape && bigFont) {
      const bigSize = this.shapeSizeForFont(bigFont)
      shape = this.fontManager.getCharShape(char, bigFont, bigSize)
      if (shape) {
        sourceFont = bigFont
        usedSize = bigSize
      }
    }

    // Style Big Font code page missed the glyph — try other loaded BIGFONT
    // faces (gbcbig / hztxt / …) before mesh defaults. Only when the style
    // declares a Big Font; otherwise leave resolution to defaults / mesh.
    if (
      !shape &&
      bigFont &&
      typeof this.fontManager.getCharShapeFromLoadedBigfonts === 'function'
    ) {
      const bigfontHit = this.fontManager.getCharShapeFromLoadedBigfonts(
        char,
        this.currentLayoutFontSize,
        bigFont
      )
      if (bigfontHit) {
        shape = bigfontHit.shape
        sourceFont = bigfontHit.fontName
        usedSize = this.shapeSizeForFont(bigfontHit.fontName)
      }
    }

    // Prefer GDT / symbol SHX for dimension symbols that converters already
    // expanded from %%c / %%d / %%p (e.g. literal U+2205), before mesh
    // default fonts supply a mismatched glyph (cad-viewer#724).
    if (!shape) {
      const literalSymbol = getLiteralPercentSymbolData(char)
      if (literalSymbol) {
        shape = this.trySymbolFontPercentShape(literalSymbol)
        if (shape) {
          usedSize = this.currentFontSize
        }
      }
    }

    if (!shape) {
      const preferredType = this.fontManager.getFontType(primaryFont)
      shape = this.fontManager.getCharShapeFromDefaults(
        char,
        primarySize,
        preferredType
      )
      if (shape) {
        sourceFont = primaryFont
        usedSize = primarySize
        // Mesh / western substitutes often advance ~½ a CJK cell. When the
        // style declares a Big Font, keep pen steps on that cell so following
        // glyphs do not drift left (title-block labels).
        if (
          bigFont &&
          this.isCjkIdeograph(char) &&
          typeof this.fontManager.getBigfontCellWidth === 'function'
        ) {
          const cell = this.fontManager.getBigfontCellWidth(
            bigFont,
            this.currentLayoutFontSize
          )
          if (cell != null && cell > 0) {
            layoutAdvance = cell
          }
        }
      }
    }

    if (!shape) {
      const code = char.codePointAt(0)
      if (code != null) {
        shape = this.fontManager.getCodeShapeFromSymbolFonts(
          code,
          this.currentFontSize
        )
        if (shape) {
          sourceFont = primaryFont
          usedSize = this.currentFontSize
        }
      }
    }

    if (!shape || !this.shapeHasStrokeGeometry(shape, char)) {
      shape = this.fontManager.getNotFoundTextShape(primarySize)
      if (!shape) {
        return undefined
      }
      sourceFont = primaryFont
      usedSize = primarySize
      if (
        bigFont &&
        this.isCjkIdeograph(char) &&
        typeof this.fontManager.getBigfontCellWidth === 'function'
      ) {
        const cell = this.fontManager.getBigfontCellWidth(
          bigFont,
          this.currentLayoutFontSize
        )
        if (cell != null && cell > 0) {
          layoutAdvance = cell
        }
      }
    }

    if (usedSize > this._maxFontSize) {
      this._maxFontSize = usedSize
    }
    if (this.currentLayoutFontSize > this._maxLayoutFontSize) {
      this._maxLayoutFontSize = this.currentLayoutFontSize
    }
    return { shape, sourceFont, layoutAdvance }
  }

  /** CJK Unified Ideographs and common compatibility blocks used in CAD text. */
  private isCjkIdeograph(char: string): boolean {
    const code = char.codePointAt(0)
    if (code == null) {
      return false
    }
    return (
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x20000 && code <= 0x2ceaf)
    )
  }

  private canProbeFontOwnership(): boolean {
    return typeof this.fontManager.getFontByName === 'function'
  }

  private fontHasChar(fontName: string, char: string): boolean {
    const getFontByName = this.fontManager.getFontByName
    if (typeof getFontByName !== 'function') {
      return false
    }
    const font = getFontByName.call(this.fontManager, fontName, false)
    return font?.hasChar(char) ?? false
  }

  /**
   * Returns the renderable shape for one character, discarding font provenance metadata.
   *
   * @param char Character to resolve.
   * @returns Renderable text shape, or `undefined` when resolution fails entirely.
   */
  private getCharShape(char: string) {
    return this.resolveCharShape(char)?.shape
  }

  /**
   * Finalizes the current visual line and starts the next one.
   *
   * Records layout metadata, resets horizontal pen state, updates vertical offset,
   * and reapplies paragraph alignment to objects on the completed line.
   *
   * @param collectBreakIndex When `true`, records a char index for automatic wrapping.
   */
  private advanceToNextLine(collectBreakIndex = true) {
    if (collectBreakIndex) {
      this.recordVisualLineBreak()
    }
    this.captureCurrentLineAdvance()
    this.recordCurrentLineLayout()
    if (!this._lineHasRenderableChar) {
      this._pendingEmptyLineFontSizeAdjust = this.currentFontSize
    } else {
      this._pendingEmptyLineFontSizeAdjust = undefined
    }
    if (this.flowDirection == MTextFlowDirection.BOTTOM_TO_TOP) {
      this._vOffset += this.currentLineHeight
    } else {
      this._vOffset -= this.currentLineHeight
    }
    this._lineCount++
    this.processAlignment()
    this._currentLineObjects = []
    this._hOffset = 0
    if (this._lineCount == 2) {
      this._totalHeight = this.currentMaxFontSize
    } else {
      this._totalHeight = this._totalHeight + this.currentLineHeight
    }
    // Reset maxFontSize for the new line
    this._maxFontSize = 0
    this._maxLayoutFontSize = 0
    this._lineHasRenderableChar = false
  }

  /**
   * Updates {@link _maxLineAdvance} from the current line's horizontal pen position.
   */
  private captureCurrentLineAdvance() {
    if (Number.isFinite(this._hOffset)) {
      this._maxLineAdvance = Math.max(this._maxLineAdvance, this._hOffset)
    }
  }

  /**
   * Counts logical characters represented by pending char boxes for break-index accounting.
   *
   * Stack char boxes collapse numerator, divider, and denominator into one logical token.
   *
   * @param meshCharBoxes Pending mesh char boxes.
   * @param lineCharBoxes Pending line char boxes.
   * @param charBoxType Classification of the geometry group being flushed.
   * @returns Number of logical characters contributed by the pending boxes.
   */
  private countFinalCharBoxes(
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[],
    charBoxType: CharBoxType
  ): number {
    const entries = [...meshCharBoxes, ...lineCharBoxes].filter(
      entry => entry.char !== STACK_DIVIDER_CHAR
    )
    if (charBoxType !== CharBoxType.STACK) {
      return entries.length
    }

    const isSpaceChar = (entry: CharBox) =>
      entry.type === CharBoxType.CHAR && entry.char.trim().length === 0
    const isContentChar = (entry: CharBox) =>
      entry.type === CharBoxType.CHAR && entry.char.trim().length > 0
    const firstContentIdx = entries.findIndex(isContentChar)
    if (firstContentIdx < 0) return entries.filter(isSpaceChar).length

    let lastContentIdx = -1
    for (let i = entries.length - 1; i >= 0; i--) {
      if (isContentChar(entries[i])) {
        lastContentIdx = i
        break
      }
    }

    const prefixTokens = entries.slice(0, firstContentIdx).filter(isSpaceChar)
    const suffixTokens = entries.slice(lastContentIdx + 1).filter(isSpaceChar)
    return prefixTokens.length + 1 + suffixTokens.length
  }

  /**
   * Corrects vertical offset when the first glyph on a line uses a different font size
   * than the empty line that preceded it.
   */
  private applyPendingEmptyLineYAdjust() {
    if (this._pendingEmptyLineFontSizeAdjust === undefined) return
    const fontDelta =
      this.currentFontSize - this._pendingEmptyLineFontSizeAdjust
    if (fontDelta !== 0) {
      if (this.flowDirection == MTextFlowDirection.BOTTOM_TO_TOP) {
        this._vOffset += fontDelta
      } else {
        this._vOffset -= fontDelta
      }
    }
    this._pendingEmptyLineFontSizeAdjust = undefined
  }

  /**
   * Chooses whether subsequent char boxes should attach to mesh or line geometry owners.
   *
   * @param meshCharBoxes Mesh char boxes already collected on the current line.
   * @param lineCharBoxes Line char boxes already collected on the current line.
   * @returns Target geometry family for the next char box.
   */
  private resolveCharBoxTarget(
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[]
  ): 'mesh' | 'line' {
    if (this._lastCharBoxTarget) return this._lastCharBoxTarget
    if (meshCharBoxes.length > 0 && lineCharBoxes.length === 0) return 'mesh'
    if (lineCharBoxes.length > 0 && meshCharBoxes.length === 0) return 'line'
    return this.fontManager.getFontType(this.currentFont) === 'mesh'
      ? 'mesh'
      : 'line'
  }

  /**
   * Applies horizontal translation on the current visual line according to
   * paragraph alignment.
   *
   * Updates merged {@link THREE.BufferGeometry} vertices, {@link MeshGlyphPlacement}
   * matrices (placement output mode), and attached char boxes.
   */
  private processAlignment() {
    const geometryEntries: Array<{
      geometry: THREE.BufferGeometry
      owner: THREE.Object3D
    }> = []
    const placementOwners: Array<{
      placements: MeshGlyphPlacement[]
      owner: THREE.Object3D
    }> = []
    this.currentLineObjects.forEach(object =>
      object.traverse(obj => {
        if ('geometry' in obj) {
          geometryEntries.push({
            geometry: obj.geometry as THREE.BufferGeometry,
            owner: obj as THREE.Object3D
          })
        }
        const placements = obj.userData?.[MESH_GLYPH_PLACEMENTS_USERDATA] as
          | MeshGlyphPlacement[]
          | undefined
        if (placements && placements.length > 0) {
          placementOwners.push({ placements, owner: obj as THREE.Object3D })
        }
      })
    )
    if (geometryEntries.length === 0 && placementOwners.length === 0) return

    const resolvedBBox = new THREE.Box3()
    geometryEntries.forEach(entry => {
      if (!entry.geometry.boundingBox) {
        entry.geometry.computeBoundingBox()
      }
      if (entry.geometry.boundingBox) {
        resolvedBBox.union(entry.geometry.boundingBox)
      }
    })
    placementOwners.forEach(entry => {
      this.unionBoxFromPlacements(resolvedBBox, entry.placements)
    })
    if (resolvedBBox.isEmpty()) return

    const size = resolvedBBox.getSize(tempVector)
    const translateCharBoxes = (owner: THREE.Object3D, dx: number) => {
      const charBoxes = owner.userData?.layout?.chars as CharBox[] | undefined

      if (charBoxes && charBoxes.length > 0) {
        const translation = new THREE.Vector3(dx, 0, 0)
        charBoxes.forEach(entry => entry.box?.translate(translation))
      }
    }

    const applyDx = (dx: number) => {
      const translated = new Set<THREE.Object3D>()
      geometryEntries.forEach(entry => {
        entry.geometry.translate(dx, 0, 0)
        if (!translated.has(entry.owner)) {
          translateCharBoxes(entry.owner, dx)
          translated.add(entry.owner)
        }
      })
      placementOwners.forEach(entry => {
        this.translateMeshGlyphPlacements(entry.placements, dx, 0)
        if (!translated.has(entry.owner)) {
          translateCharBoxes(entry.owner, dx)
          translated.add(entry.owner)
        }
      })
    }

    const applyLeftAlignment = () => {
      // Shift the line's layout origin (x=0, before indent/spaces) to the left
      // margin. Do not snap to first-glyph ink — that cancelled leading spaces
      // on finite-width callouts such as `"  {\\H0.833333x;14}"`, and do not
      // subtract first-line indent either (indent is already in pen X).
      applyDx(this._currentLeftMargin)
    }

    const alignment =
      this.currentHorizontalAlignment === MTextParagraphAlignment.DEFAULT
        ? this._options.horizontalAlignment
        : this.currentHorizontalAlignment

    switch (alignment) {
      case MTextParagraphAlignment.LEFT:
      case MTextParagraphAlignment.JUSTIFIED: {
        applyLeftAlignment()
        break
      }
      case MTextParagraphAlignment.CENTER: {
        if (!Number.isFinite(this.maxLineWidth)) {
          applyLeftAlignment()
          break
        }
        applyDx(
          this._currentLeftMargin +
            (this.maxLineWidth - size.x) / 2 -
            resolvedBBox.min.x
        )
        break
      }
      case MTextParagraphAlignment.RIGHT: {
        if (!Number.isFinite(this.maxLineWidth)) {
          applyLeftAlignment()
          break
        }
        applyDx(
          this._currentLeftMargin +
            this.maxLineWidth -
            size.x -
            resolvedBBox.min.x
        )
        break
      }
      case MTextParagraphAlignment.DISTRIBUTED: {
        if (!Number.isFinite(this.maxLineWidth)) {
          applyLeftAlignment()
          break
        }
        // Prefer geometry leaves when present (merge / decorations); otherwise
        // space placement-only segment groups.
        const distributeTargets: Array<{
          apply: (dx: number) => void
          owner: THREE.Object3D
        }> =
          geometryEntries.length > 0
            ? geometryEntries.map(entry => ({
                owner: entry.owner,
                apply: (dx: number) => entry.geometry.translate(dx, 0, 0)
              }))
            : placementOwners.map(entry => ({
                owner: entry.owner,
                apply: (dx: number) =>
                  this.translateMeshGlyphPlacements(entry.placements, dx, 0)
              }))
        const gap =
          distributeTargets.length > 1
            ? (this.maxLineWidth - size.x) / (distributeTargets.length - 1)
            : 0
        const translated = new Set<THREE.Object3D>()
        distributeTargets.forEach((entry, index) => {
          // Same pen-origin rule as LEFT: keep leading spaces / indent baked
          // into layout X rather than cancelling them via ink bbox.
          const dx = gap * index + this._currentLeftMargin
          entry.apply(dx)
          if (!translated.has(entry.owner)) {
            translateCharBoxes(entry.owner, dx)
            translated.add(entry.owner)
          }
        })
        // When distributing geometry leaves, still shift placement matrices on
        // the same segment Group (placement + underline LineSegments case).
        if (geometryEntries.length > 0) {
          placementOwners.forEach(entry => {
            const matched = distributeTargets.findIndex(
              t =>
                t.owner === entry.owner || t.owner.parent === entry.owner
            )
            const index = matched >= 0 ? matched : 0
            const dx = gap * index + this._currentLeftMargin
            this.translateMeshGlyphPlacements(entry.placements, dx, 0)
          })
        }
        break
      }
      default:
        break
    }
  }

  /** Unions axis-aligned bounds of unit glyphs transformed by placement matrices. */
  private unionBoxFromPlacements(
    target: THREE.Box3,
    placements: MeshGlyphPlacement[]
  ) {
    for (const placement of placements) {
      if (!placement.geometry.boundingBox) {
        placement.geometry.computeBoundingBox()
      }
      if (!placement.geometry.boundingBox) continue
      _placementBox.copy(placement.geometry.boundingBox)
      _placementMatrix.fromArray(placement.matrixElements)
      _placementBox.applyMatrix4(_placementMatrix)
      target.union(_placementBox)
    }
  }

  /** Left-multiplies each placement by a translation (same as `geometry.translate`). */
  private translateMeshGlyphPlacements(
    placements: MeshGlyphPlacement[],
    dx: number,
    dy: number
  ) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) {
      return
    }
    _placementTranslation.makeTranslation(dx, dy, 0)
    for (const placement of placements) {
      _placementMatrix.fromArray(placement.matrixElements)
      _placementMatrix.premultiply(_placementTranslation)
      placement.matrixElements.set(_placementMatrix.elements)
    }
  }

  /**
   * Resolves horizontal advance for an ASCII space in the active font.
   *
   * AutoCAD uses each font's own space glyph metrics (SHX pen advance or TrueType
   * horizontal advance). A fixed fraction of text height (e.g. 50% for SHX) is only
   * a rough fallback when the font has no space definition.
   *
   * @param font Font family name.
   * @param fontSize Font size in drawing units.
   * @returns Horizontal advance width for one space character.
   */
  private calculateBlankWidthForFont(font: string, fontSize: number) {
    const spaceShape = this.fontManager.getCharShape(' ', font, fontSize)
    if (spaceShape && spaceShape.width > 0) {
      return spaceShape.width
    }
    const fontType = this.fontManager.getFontType(font)
    return fontType === 'shx' ? fontSize * 0.5 : fontSize * 0.3
  }

  /**
   * Converts pending mesh and line geometries into a styled THREE.js object.
   *
   * @param geometries Mesh glyph primitives for the current style segment.
   * @param lineGeometries Line primitives and decorations for the current style segment.
   * @param meshCharBoxes Mesh char boxes to attach to the created object.
   * @param lineCharBoxes Line char boxes to attach to the created object.
   * @param charBoxType Char-box classification stored on the created object.
   * @returns A mesh, line segments object, or small group containing both.
   */
  private toThreeObject(
    geometries: THREE.BufferGeometry[],
    lineGeometries: THREE.BufferGeometry[],
    meshCharBoxes: CharBox[],
    lineCharBoxes: CharBox[],
    charBoxType: CharBoxType
  ) {
    const meshGroup = new THREE.Group()

    const materialColorSettings = this.getMaterialColorSettings()
    const meshMaterial = this.styleManager.getMeshBasicMaterial(
      materialColorSettings
    )
    const lineMaterial = this.styleManager.getLineBasicMaterial(
      materialColorSettings
    )
    // Keep the segment colour (ACI/RGB) on each leaf so worker serialization can
    // preserve ACI 7 foreground vs literal white (ACI 255) across reconstruct.
    const segmentColor = materialColorSettings.color.copy()

    const shouldCollectCharBoxes = this._options.collectCharBoxes !== false

    if (this._meshBatchEntries.length > 0) {
      if (this._options.meshGlyphOutputMode === 'placement') {
        // Emit shared unit glyphs + matrices; scene batcher builds InstancedMesh.
        // Skips per-entity mergeMesh vertex bake (open-time hot path).
        const placements: MeshGlyphPlacement[] = this._meshBatchEntries.map(
          entry => ({
            geometry: entry.geometry,
            matrixElements: new Float32Array(entry.matrix.elements)
          })
        )
        meshGroup.userData[MESH_GLYPH_PLACEMENTS_USERDATA] = placements
        meshGroup.userData.meshGlyphMaterial = meshMaterial
        meshGroup.userData.mtextColor = segmentColor
        meshGroup.userData.charBoxType = charBoxType
        meshGroup.userData.bboxIntersectionCheck = true
        if (shouldCollectCharBoxes && meshCharBoxes.length > 0) {
          meshGroup.userData.layout = { chars: meshCharBoxes.slice() }
        }
      } else {
        const mergedMeshGeom = TextGeometryBuilder.mergeMeshGeometries(
          this._meshBatchEntries
        )
        markMeshGlyphGeometry(mergedMeshGeom)
        const mesh = new THREE.Mesh(mergedMeshGeom, meshMaterial)
        mesh.userData.bboxIntersectionCheck = true
        mesh.userData.charBoxType = charBoxType
        mesh.userData.mtextColor = segmentColor
        if (shouldCollectCharBoxes && meshCharBoxes.length > 0) {
          mesh.userData.layout = { chars: meshCharBoxes.slice() }
        }

        meshGroup.add(mesh)
      }
    }

    // All line-based geometries: SHX font batch + decorations + legacy line geoms
    const lineEntries: TransformedLineGeometryEntry[] = [
      ...this._lineBatchEntries,
      ...lineGeometries.map(geometry => ({
        geometry,
        matrix: _identityMatrix
      })),
      ...geometries
        .filter(g => !isMeshGlyphGeometry(g))
        .map(geometry => ({ geometry, matrix: _identityMatrix }))
    ]

    if (lineEntries.length > 0) {
      const mergedLineGeom = TextGeometryBuilder.mergeLineGeometries(lineEntries)
      const lineMesh = new THREE.LineSegments(mergedLineGeom, lineMaterial)
      lineMesh.userData.bboxIntersectionCheck = true
      lineMesh.userData.charBoxType = charBoxType
      lineMesh.userData.mtextColor = segmentColor
      if (shouldCollectCharBoxes && lineCharBoxes.length > 0) {
        lineMesh.userData.layout = { chars: lineCharBoxes.slice() }
      }

      meshGroup.add(lineMesh)
    }

    // Reduce hierarchy if only one child. Placement mode stores glyph instances
    // on the Group's userData (no Mesh child); collapsing to a lone LineSegments
    // (underline / SHX) would drop meshGlyphPlacements and skip InstancedMesh.
    const hasMeshPlacements =
      Array.isArray(meshGroup.userData[MESH_GLYPH_PLACEMENTS_USERDATA]) &&
      meshGroup.userData[MESH_GLYPH_PLACEMENTS_USERDATA].length > 0
    if (meshGroup.children.length === 1 && !hasMeshPlacements) {
      return meshGroup.children[0]
    }
    return meshGroup
  }

  /**
   * Multiplies the active font-size scale factor and recomputes line metrics.
   *
   * @param value Relative scale multiplier (for example `0.7` for superscript).
   */
  private changeFontSizeScaleFactor(value: number) {
    this._currentContext.fontSizeScaleFactor *= value
    this.calcuateLineParams()
  }

  /**
   * Sets an absolute font height override and recomputes line metrics.
   *
   * @param value Font height in drawing units.
   */
  private changeFontHeight(value: number) {
    this.calcuateLineParams(value)
  }

  /**
   * Resolves the initial text color from entity color settings.
   *
   * @returns Base color as `0xRRGGBB`.
   */
  private resolveBaseColor(): number {
    return resolveMTextColor(this._colorSettings)
  }

  /**
   * Builds color settings for material creation from the current render context.
   *
   * @returns Color settings including the active inline color snapshot.
   */
  private getMaterialColorSettings(): ColorSettings {
    return {
      byLayerColor: this._colorSettings.byLayerColor,
      byBlockColor: this._colorSettings.byBlockColor,
      layer: this._colorSettings.layer,
      color: this._currentContext.color.copy()
    }
  }
}
