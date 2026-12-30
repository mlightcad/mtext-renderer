import { MTextColor } from '@mlightcad/mtext-parser'
import * as THREE from 'three'

/**
 * A 3D point in drawing coordinates.
 */
export interface Point3d {
  /** X coordinate */
  x: number
  /** Y coordinate */
  y: number
  /** Z coordinate */
  z: number
}

/**
 * A 2D point in drawing coordinates.
 */
export interface Point2d {
  /** X coordinate */
  x: number
  /** Y coordinate */
  y: number
}

/**
 * Defines the global text flow direction for MText layout.
 */
export enum MTextFlowDirection {
  /** Text flows from left to right. */
  LEFT_TO_RIGHT = 1,
  /** Text flows from right to left. */
  RIGHT_TO_LEFT = 2,
  /** Text flows from top to bottom. */
  TOP_TO_BOTTOM = 3,
  /** Text flows from bottom to top. */
  BOTTOM_TO_TOP = 4,
  /** Use the direction defined by the active text style. */
  BY_STYLE = 5
}

/**
 * Anchor position used to align rendered MText relative to its insertion point.
 *
 * Values 1-9 mirror DXF MText attachment points (group code 71), the only
 * values DXF MTEXT stores. Values 10-24 mirror the remaining members of
 * ObjectARX `AcDbMText::AttachmentPoint`; the SDK header marks them
 * "reserved for future use", but their numbering matches the legacy
 * TEXT/ATTRIB justification codes (DXF groups 72/73):
 *
 * - 10-12: baseline x left/center/right (72 = 0/1/2, 73 = 0)
 * - 13-16: `Aligned` (72 = 3) x baseline/bottom/middle/top
 * - 17-20: `Fit` (72 = 5) x baseline/bottom/middle/top
 * - 21-24: `Middle` (72 = 4) x baseline/bottom/middle/top
 *
 * `BaselineMid` (21) is DXF 72 = 4 (Middle) with 73 = 0. Unlike
 * `MiddleCenter` (5), which centres vertically on half the text height,
 * TEXT Middle centres on the midpoint of the AutoCAD justification box,
 * including descenders. The baseline sits slightly above the bbox bottom
 * by the descender height; using `Bottom*` for these cases offsets the
 * text by the descender (~10% of cap height for SHX fonts).
 */
export enum MTextAttachmentPoint {
  /** Top-left corner. */
  TopLeft = 1,
  /** Top-center point. */
  TopCenter = 2,
  /** Top-right corner. */
  TopRight = 3,
  /** Middle-left point. */
  MiddleLeft = 4,
  /** Center point. */
  MiddleCenter = 5,
  /** Middle-right point. */
  MiddleRight = 6,
  /** Bottom-left corner. */
  BottomLeft = 7,
  /** Bottom-center point. */
  BottomCenter = 8,
  /** Bottom-right corner. */
  BottomRight = 9,
  /** Baseline-left point (for DXF TEXT/ATTRIB with valign=BASELINE). */
  BaselineLeft = 10,
  /** Baseline-center point. */
  BaselineCenter = 11,
  /** Baseline-right point. */
  BaselineRight = 12,
  /** Baseline-aligned point (ObjectARX `kBaseAlign`). */
  BaselineAlign = 13,
  /** Bottom-aligned point (ObjectARX `kBottomAlign`). */
  BottomAlign = 14,
  /** Middle-aligned point (ObjectARX `kMiddleAlign`). */
  MiddleAlign = 15,
  /** Top-aligned point (ObjectARX `kTopAlign`). */
  TopAlign = 16,
  /** Baseline-fit point (ObjectARX `kBaseFit`). */
  BaselineFit = 17,
  /** Bottom-fit point (ObjectARX `kBottomFit`). */
  BottomFit = 18,
  /** Middle-fit point (ObjectARX `kMiddleFit`). */
  MiddleFit = 19,
  /** Top-fit point (ObjectARX `kTopFit`). */
  TopFit = 20,
  /**
   * Baseline-middle point (ObjectARX `kBaseMid`): DXF TEXT/ATTRIB with
   * horizontal mode Middle (group 72 = 4) and vertical mode Baseline
   * (group 73 = 0), with a valid second alignment point (group 11).
   */
  BaselineMid = 21,
  /** Bottom-middle point (ObjectARX `kBottomMid`). */
  BottomMid = 22,
  /** Middle-middle point (ObjectARX `kMiddleMid`). */
  MiddleMid = 23,
  /** Top-middle point (ObjectARX `kTopMid`). */
  TopMid = 24
}

/**
 * AutoCAD MTEXT line spacing style (DXF group 73).
 *
 * - At Least: never below single spacing of the line's layout height; factors
 *   above 1.0 raise that floor, and taller characters raise it further
 * - Exact: factor spacing is fixed even if characters overlap
 *
 * Omitted or `0` values are treated as {@link MTextLineSpacingStyle.AtLeast}
 * (AutoCAD's default).
 */
export enum MTextLineSpacingStyle {
  /** At least — floor at single spacing of content; taller glyphs raise further. */
  AtLeast = 1,
  /** Exact — fixed baseline spacing; tall characters may overlap. */
  Exact = 2
}

/**
 * Logical text token with optional pick box information.
 *
 * Semantics by {@link CharBoxType}:
 * - `CHAR`: `char` is the rendered character, `box` is defined, `children` is empty.
 * - `STACK`: `char` is `''`, `box` is the union box of stack components, `children` contains stack parts.
 */
export interface CharBox {
  /** Token type. */
  type: CharBoxType
  /** Token bounding box in local MText coordinates. */
  box: THREE.Box3
  /** Token character payload (`''` for `STACK`). */
  char: string
  /** Nested token components (currently used by `STACK`). */
  children: CharBox[]
}

/**
 * Per-line layout geometry used by text cursor and line hit-testing.
 */
export interface LineLayout {
  /** Line center Y used for cursor placement and hit-testing. */
  y: number
  /** Line height used for cursor size and vertical hit area. */
  height: number
  /**
   * Visual line-break index in `MTextLayout.chars` for this line.
   * Index `i` means a break between char `i - 1` and char `i`.
   *
   * This is line-boundary data (rendered rows), not paragraph structure.
   * Duplicated indices are meaningful and represent empty lines.
   *
   * This field is `undefined` for the last rendered line.
   */
  breakIndex?: number
}

/**
 * Aggregated layout output for rendered MText.
 */
export interface MTextLayout {
  /** Per-line layout entries. */
  lines: LineLayout[]
  /** Logical text token boxes for picking/debug. */
  chars: CharBox[]
}

/**
 * Type of logical token emitted in {@link CharBox} output.
 */
export enum CharBoxType {
  /** Regular rendered character token. */
  CHAR = 'CHAR',
  /** Stack token (for fraction-style stacked expressions). */
  STACK = 'STACK'
}

/**
 * Sentinel character used internally to represent a stack divider line.
 */
export const STACK_DIVIDER_CHAR = '\uE000'

/**
 * Defines color settings for text rendering, including layer/material resolution
 * and ByLayer/ByBlock fallback colors.
 */
export interface ColorSettings {
  /** The color value to use when text is set to "by layer" color mode */
  byLayerColor: number
  /** The color value to use when text is set to "by block" color mode */
  byBlockColor: number
  /** Optional layer name used when resolving materials */
  layer?: string
  /**
   * Default text color. Use `MTextColor.aci === 256` to indicate ByLayer.
   */
  color: MTextColor
}

/**
 * Create default color settings (ByLayer + white fallback).
 */
export const createDefaultColorSettings = (): ColorSettings => ({
  byLayerColor: 0xffffff,
  byBlockColor: 0xffffff,
  layer: '0',
  color: new MTextColor()
})

/**
 * How TrueType/OTF (mesh) glyphs are converted to drawable geometry.
 * - `mesh`: triangulate filled outlines (default)
 * - `line`: sample glyph contours as line segments (no triangulation)
 */
export type MeshFontRenderMode = 'mesh' | 'line'

/**
 * How filled mesh glyphs are packaged after layout.
 * - `merge`: bake placements into one BufferGeometry (default)
 * - `placement`: leave unit glyph geometries + matrices on
 *   `userData.meshGlyphPlacements` for a scene-level InstancedMesh batcher
 *   (main-thread only; skips per-entity vertex copy)
 */
export type MeshGlyphOutputMode = 'merge' | 'placement'

/**
 * One unit-glyph instance emitted when {@link MeshGlyphOutputMode} is
 * `'placement'`. `geometry` is the shared cache entry — do not dispose it
 * with the entity.
 */
export interface MeshGlyphPlacement {
  geometry: THREE.BufferGeometry
  /** Column-major 4×4 placement (same layout as {@link THREE.Matrix4.elements}). */
  matrixElements: Float32Array
}

/**
 * Represents the data structure for multiline text (MText) entities.
 * Contains all necessary properties to define the appearance and positioning of text.
 */
export interface MTextData {
  /** The actual text content to be displayed */
  text: string
  /** The height of the text characters in drawing units */
  height: number
  /** The width of the text box in drawing units. Text will wrap if it exceeds this width */
  width: number
  /** The 3D insertion point coordinates where the text will be placed */
  position: Point3d
  /** The rotation angle of the text in radians. Default is 0 (horizontal) */
  rotation?: number
  /** The normal vector that defines the plane in which the text lies. Used for 3D orientation */
  directionVector?: Point3d
  /** Specifies which point of the text boundary is aligned with the insertion point */
  attachmentPoint?: MTextAttachmentPoint
  /** Determines the primary direction in which text flows */
  drawingDirection?: MTextFlowDirection
  /**
   * AutoCAD DXF group-44 line spacing factor.
   * Ratio of actual baseline spacing to single spacing (`5/3` of text height).
   * Default is `1.0`.
   */
  lineSpaceFactor?: number
  /**
   * AutoCAD DXF group-73 line spacing style.
   * `1` = At Least (default when omitted/`0`), `2` = Exact.
   */
  lineSpaceStyle?: MTextLineSpacingStyle | number
  /** The width scaling factor applied to each character. Default is 1.0 */
  widthFactor?: number
  /** Whether to collect per-character bounding boxes for picking. Default is true */
  collectCharBoxes?: boolean
  /**
   * True for single-line TEXT/ATTRIB/ATTDEF. The renderer then justifies with
   * AutoCAD TEXT rules against the unslanted justification box. MTEXT must
   * leave this unset so attachment stays relative to the wrap column.
   */
  textJustification?: boolean
  /**
   * How TrueType/OTF (mesh) glyphs are drawn.
   * `mesh` triangulates filled outlines (default).
   * `line` draws sampled contours only, skipping triangulation.
   */
  meshFontRenderMode?: MeshFontRenderMode
  /**
   * How filled mesh glyphs are packaged. Default `'merge'`.
   * `'placement'` is for scene-level InstancedMesh batching (main thread).
   */
  meshGlyphOutputMode?: MeshGlyphOutputMode
  /** Solid fill drawn behind the laid-out text. Omit for no background. */
  background?: MTextBackground
}

/**
 * Solid fill drawn behind laid-out text, e.g. AutoCAD's field shading.
 *
 * Each line is covered from `height / 3` below its baseline to `height / 3`
 * above its cap height (the single-spaced line box centred on the glyphs),
 * extended to any ink outside that band. Horizontally the fill spans the
 * glyph ink plus {@link margin}.
 *
 * The fill is the first child of the rendered root (so it is visited before
 * the glyphs), has `renderOrder` {@link MTEXT_BACKGROUND_RENDER_ORDER}, and
 * carries `userData[MTEXT_BACKGROUND_USERDATA] = true`. Its
 * geometry is a decoration, so it stays out of the MText box and char-box
 * picking.
 */
export interface MTextBackground {
  /** Fill colour as `0xRRGGBB`. */
  color: number
  /**
   * Horizontal margin as a fraction of the text height. Default `1 / 16`.
   */
  margin?: number
}

/** `userData` key for {@link MeshGlyphPlacement} arrays on an MText object. */
export const MESH_GLYPH_PLACEMENTS_USERDATA = 'meshGlyphPlacements'

/** `userData` flag on the mesh drawn for {@link MTextData.background}. */
export const MTEXT_BACKGROUND_USERDATA = 'mtextBackground'

/**
 * `renderOrder` of the {@link MTextData.background} mesh. Below the default
 * `0` so three.js draws the fill before the coplanar glyphs.
 */
export const MTEXT_BACKGROUND_RENDER_ORDER = -1

/**
 * Describes one AutoCAD SHAPE entity for rendering.
 */
export interface ShapeData {
  /** Shape name within the SHX font (DXF group 2). */
  name?: string
  /** Numeric shape code within the SHX font. */
  shapeNumber?: number
  /** Shape height (DXF group 40). */
  size: number
  /** Insertion point in WCS coordinates. */
  position: Point3d
  /** Rotation relative to the shape OCS X axis, in radians. */
  rotation?: number
  /** Extrusion/normal vector. */
  directionVector?: Point3d
  /** Relative X-scale factor. */
  widthFactor?: number
}

/**
 * Represents a text style configuration that defines the visual appearance and formatting of text.
 * This interface contains properties that control various aspects of text rendering including font,
 * dimensions, and display characteristics.
 */
export interface TextStyle {
  /** The unique name identifier for this text style */
  name: string
  /** Flag indicating standard text style settings. Controls various text generation behaviors */
  standardFlag: number
  /** The fixed height of the text in drawing units. Used when text height should remain constant */
  fixedTextHeight: number
  /** The horizontal scaling factor applied to text characters. Default is 1.0 for normal width */
  widthFactor: number
  /** The angle in radians for italic text. 0.0 represents vertical text, positive values slant to the right */
  obliqueAngle: number
  /** Bit-coded flag controlling text generation options (e.g., mirroring, upside-down) */
  textGenerationFlag: number
  /** The most recently used text height for this style */
  lastHeight: number
  /** The primary font name or file to be used for text rendering */
  font: string
  /** The font name or file to be used for wide characters (typically used for CJK characters) */
  bigFont: string
  /** Optional extended font settings or alternative font specification */
  extendedFont?: string
}
