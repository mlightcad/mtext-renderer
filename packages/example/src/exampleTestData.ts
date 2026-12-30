import {
  MText,
  MTextAttachmentPoint,
  MTextData,
  MTextFlowDirection,
  MTextObject,
  ShapeData,
  TextStyle,
  UnifiedRenderer
} from '@mlightcad/mtext-renderer'
import * as THREE from 'three'

/**
 * Pair of {@link MTextData} and {@link TextStyle} passed to {@link UnifiedRenderer.asyncRenderMText}.
 */
export type MTextTestCase = {
  /** Entity geometry and format string. */
  mtextData: MTextData
  /** DXF-style text style applied during layout. */
  textStyle: TextStyle
  /**
   * When `false`, the attachment-grid overlay skips the insertion crosshair.
   * Captions use this so only the sample being justified is marked.
   */
  showAnchor?: boolean
}

/**
 * Pair of {@link ShapeData} and {@link TextStyle} passed to {@link UnifiedRenderer.asyncRenderShape}.
 */
export type ShapeTestCase = {
  /** SHX shape lookup parameters and placement. */
  shapeData: ShapeData
  /** Style supplying the SHX font name and nominal height. */
  textStyle: TextStyle
}

/** Input fields from the SHAPE panel in the example UI. */
export type ShapeInputValues = {
  /** Nominal shape height in drawing units. */
  size: number
  /** Horizontal width factor (DXF group 41 analog). */
  widthFactor: number
  /** Rotation in degrees; converted to radians in {@link buildShapeDataFromInputs}. */
  rotationDeg: number
  /** SHX shape number when numeric lookup is used. */
  shapeNumber: number
  /** SHX shape name when name lookup is used. */
  shapeName: string
}

/**
 * Builds a minimal AutoCAD-style {@link TextStyle} for example test cases.
 *
 * @param font - Primary font file name (without extension).
 * @param height - Fixed text height (`fixedTextHeight` / `lastHeight`).
 */
function createStandardTextStyle(font: string, height: number): TextStyle {
  return {
    name: 'Standard',
    standardFlag: 0,
    fixedTextHeight: height,
    widthFactor: 1,
    obliqueAngle: 0,
    textGenerationFlag: 0,
    lastHeight: height,
    font,
    bigFont: ''
  }
}

/**
 * Creates the attachment demo: a 3×4 MTEXT grid for points 1–12, plus a TEXT
 * justification row that shows `textJustification` and `BaselineMid` (21).
 *
 * @param textFont - Font name applied to every cell's {@link TextStyle}.
 * @returns MTEXT attachment cells, then TEXT/MTEXT comparison samples. Anchored
 *   samples get a red crosshair at `mtextData.position`.
 *
 * @remarks
 * The top grid keeps wrap-column MTEXT attachment. The lower rows use AutoCAD
 * TEXT rules (`width: Infinity`, `drawingDirection: BOTTOM_TO_TOP`) so Center
 * follows the ink box, trailing spaces stay in that box, Bottom sits on the
 * font descent, MC stays on half the text height, and Middle (`kBaseMid`)
 * centers on the box including descenders. An unbounded MTEXT MiddleCenter
 * sample is included so the ink-box midpoint can be compared with TEXT MC.
 */
export function createAttachmentPointTestData(textFont: string): MTextTestCase[] {
  const cellW = 330
  const cellH = 175
  const originX = 60
  const originY = 610

  const cells: {
    attachmentPoint: MTextAttachmentPoint
    title: string
    subtitle: string
    col: number
    row: number
  }[] = [
    {
      attachmentPoint: MTextAttachmentPoint.TopLeft,
      title: '1 TopLeft',
      subtitle: 'GC71=1',
      col: 0,
      row: 0
    },
    {
      attachmentPoint: MTextAttachmentPoint.TopCenter,
      title: '2 TopCenter',
      subtitle: 'GC71=2',
      col: 1,
      row: 0
    },
    {
      attachmentPoint: MTextAttachmentPoint.TopRight,
      title: '3 TopRight',
      subtitle: 'GC71=3',
      col: 2,
      row: 0
    },
    {
      attachmentPoint: MTextAttachmentPoint.MiddleLeft,
      title: '4 MiddleLeft',
      subtitle: 'GC71=4',
      col: 0,
      row: 1
    },
    {
      attachmentPoint: MTextAttachmentPoint.MiddleCenter,
      title: '5 MiddleCenter',
      subtitle: 'GC71=5',
      col: 1,
      row: 1
    },
    {
      attachmentPoint: MTextAttachmentPoint.MiddleRight,
      title: '6 MiddleRight',
      subtitle: 'GC71=6',
      col: 2,
      row: 1
    },
    {
      attachmentPoint: MTextAttachmentPoint.BottomLeft,
      title: '7 BottomLeft',
      subtitle: 'GC71=7',
      col: 0,
      row: 2
    },
    {
      attachmentPoint: MTextAttachmentPoint.BottomCenter,
      title: '8 BottomCenter',
      subtitle: 'GC71=8',
      col: 1,
      row: 2
    },
    {
      attachmentPoint: MTextAttachmentPoint.BottomRight,
      title: '9 BottomRight',
      subtitle: 'GC71=9',
      col: 2,
      row: 2
    },
    {
      attachmentPoint: MTextAttachmentPoint.BaselineLeft,
      title: '10 BaselineL',
      subtitle: 'GC71=10',
      col: 0,
      row: 3
    },
    {
      attachmentPoint: MTextAttachmentPoint.BaselineCenter,
      title: '11 BaselineC',
      subtitle: 'GC71=11',
      col: 1,
      row: 3
    },
    {
      attachmentPoint: MTextAttachmentPoint.BaselineRight,
      title: '12 BaselineR',
      subtitle: 'GC71=12',
      col: 2,
      row: 3
    }
  ]

  const mtextGrid = cells.map(({ attachmentPoint, title, subtitle, col, row }) => {
    const cx = originX + col * cellW + cellW / 2
    const cy = originY - row * cellH - cellH / 2
    const text = `{\\C1;${title}}\\P{\\C3;${subtitle}}\\P{\\C2;+ anchor}\\P{\\C7;sample}`

    return {
      mtextData: {
        text,
        height: 10,
        width: 170,
        position: new THREE.Vector3(cx, cy, 0),
        attachmentPoint
      },
      textStyle: createStandardTextStyle(textFont, 10)
    }
  })

  return [...mtextGrid, ...createTextJustificationTestData(textFont, originX)]
}

/**
 * TEXT / unbounded-MTEXT comparison samples placed under the attachment grid.
 *
 * @param textFont - Font name applied to every sample.
 * @param originX - Left edge shared with the MTEXT attachment grid.
 */
function createTextJustificationTestData(
  textFont: string,
  originX: number
): MTextTestCase[] {
  const sampleHeight = 36
  const captionHeight = 10
  const colW = 205
  const headerY = -148
  const row1Y = -236
  const row2Y = -358
  const captionOffsetY = sampleHeight + 18
  const sampleStyle = createStandardTextStyle(textFont, sampleHeight)
  const captionStyle = createStandardTextStyle(textFont, captionHeight)

  const caption = (
    text: string,
    x: number,
    y: number,
    width = colW - 10
  ): MTextTestCase => ({
    mtextData: {
      text: `{\\C3;${text}}`,
      height: captionHeight,
      width,
      position: new THREE.Vector3(x, y, 0),
      attachmentPoint: MTextAttachmentPoint.TopLeft
    },
    textStyle: captionStyle,
    showAnchor: false
  })

  const textSample = (
    text: string,
    x: number,
    y: number,
    attachmentPoint: MTextAttachmentPoint
  ): MTextTestCase => ({
    mtextData: {
      text,
      height: sampleHeight,
      width: Infinity,
      position: new THREE.Vector3(x, y, 0),
      attachmentPoint,
      drawingDirection: MTextFlowDirection.BOTTOM_TO_TOP,
      textJustification: true
    },
    textStyle: sampleStyle
  })

  const colX = (col: number) => originX + col * colW + 20

  return [
    caption(
      'TEXT justification: ink Center/Right, trailing spaces, Bottom descent, MC vs Middle',
      originX,
      headerY,
      colW * 5
    ),
    caption('TEXT Center', colX(0), row1Y + captionOffsetY),
    caption('TEXT Center + spaces', colX(1), row1Y + captionOffsetY),
    caption('TEXT Right', colX(2), row1Y + captionOffsetY),
    caption('TEXT Left', colX(3), row1Y + captionOffsetY),
    caption('MTEXT MC', colX(4), row1Y + captionOffsetY),
    textSample('AV', colX(0) + 78, row1Y, MTextAttachmentPoint.BaselineCenter),
    textSample(
      'AV   ',
      colX(1) + 78,
      row1Y,
      MTextAttachmentPoint.BaselineCenter
    ),
    textSample('AV', colX(2) + 78, row1Y, MTextAttachmentPoint.BaselineRight),
    textSample('Aygj', colX(3) + 36, row1Y, MTextAttachmentPoint.BaselineLeft),
    {
      mtextData: {
        text: 'Aygj',
        height: sampleHeight,
        width: Infinity,
        position: new THREE.Vector3(colX(4) + 78, row1Y, 0),
        attachmentPoint: MTextAttachmentPoint.MiddleCenter,
        drawingDirection: MTextFlowDirection.BOTTOM_TO_TOP
      },
      textStyle: sampleStyle
    },
    caption('TEXT Baseline', colX(0), row2Y + captionOffsetY),
    caption('TEXT Bottom', colX(1), row2Y + captionOffsetY),
    caption('TEXT MC half height', colX(2), row2Y + captionOffsetY),
    caption('TEXT Middle kBaseMid', colX(3), row2Y + captionOffsetY),
    caption('TEXT Top', colX(4), row2Y + captionOffsetY),
    textSample('Aygj', colX(0) + 36, row2Y, MTextAttachmentPoint.BaselineLeft),
    textSample('Aygj', colX(1) + 36, row2Y, MTextAttachmentPoint.BottomLeft),
    textSample('Aygj', colX(2) + 78, row2Y, MTextAttachmentPoint.MiddleCenter),
    textSample('Aygj', colX(3) + 78, row2Y, MTextAttachmentPoint.BaselineMid),
    textSample('Aygj', colX(4) + 36, row2Y, MTextAttachmentPoint.TopLeft)
  ]
}

/** Bare title-block path (INSERT 58E / handle 176D). */
export const WINDOWS_PATH_BARE =
  'C:\\Users\\admin\\Desktop\\PLMWEB浏览器问题\\PLMWEB浏览器问题'

/**
 * Font-wrapped title-block path from INSERT B7B / CAD_TITLE MTEXT handle DBD.
 * Single backslashes must stay literal (`\\P` must not become a paragraph break).
 */
export const WINDOWS_PATH_FONT_WRAPPED =
  '{\\fSimSun|b0|i0|c134|p2;C:\\Users\\admin\\Desktop\\PLMWEB浏览器问题\\PLMWEB浏览器问题}'

/**
 * Side-by-side regression for Windows paths with single backslashes.
 *
 * @remarks
 * Left: bare path (handle 176D). Right: the same path inside `{\\fSimSun|...;...}`
 * (handle DBD / INSERT B7B). Both must render as **one** line showing the full
 * `...\\PLMWEB...\\PLMWEB...` path — never split on `\\P`.
 *
 * @param textFont - Font applied to caption / fallback style.
 */
export function createWindowsPathTestData(textFont: string): MTextTestCase[] {
  const height = 12
  const captionHeight = 10
  const y = 200
  const leftX = 40
  const rightX = 40
  const topY = y + 80
  const bottomY = y - 40

  const captionStyle = createStandardTextStyle(textFont, captionHeight)
  const bodyStyle = createStandardTextStyle(textFont, height)

  return [
    {
      mtextData: {
        text: '{\\C1;A) Bare path (INSERT 58E / handle 176D)}\\P{\\C3;must stay one line with \\P literal}',
        height: captionHeight,
        width: 700,
        position: new THREE.Vector3(leftX, topY, 0),
        attachmentPoint: MTextAttachmentPoint.BottomLeft
      },
      textStyle: captionStyle
    },
    {
      mtextData: {
        text: WINDOWS_PATH_BARE,
        height,
        width: 0,
        position: new THREE.Vector3(leftX, topY - 24, 0),
        attachmentPoint: MTextAttachmentPoint.TopLeft
      },
      textStyle: bodyStyle
    },
    {
      mtextData: {
        text: '{\\C1;B) Font-wrapped path (INSERT B7B / handle DBD)}\\P{\\C3;\\\\fSimSun group around C:\\\\Users\\\\...\\\\PLMWEB — must stay one line}',
        height: captionHeight,
        width: 700,
        position: new THREE.Vector3(rightX, bottomY + 40, 0),
        attachmentPoint: MTextAttachmentPoint.BottomLeft
      },
      textStyle: captionStyle
    },
    {
      mtextData: {
        text: WINDOWS_PATH_FONT_WRAPPED,
        height,
        width: 0,
        position: new THREE.Vector3(rightX, bottomY, 0),
        attachmentPoint: MTextAttachmentPoint.TopLeft
      },
      textStyle: bodyStyle
    }
  ]
}

/**
 * @param content - Example marker from {@link EXAMPLE_TEXTS}.
 * @returns Whether `content` is the Windows-path regression demo.
 */
export function isWindowsPathExample(content: string): boolean {
  return content === 'windowsPath'
}

/** Paragraph styles, width factors, and character spacing. */
export const COMPLEX_TEXT =
  '{\\C1;\\W2;Title}\\P{\\C2;This is a paragraph with different styles.}\\P{\\C3;\\W1.5;Subtitle}\\P{\\C4;• First item\\P• Second item\\P• Third item}\\P{\\T2;Absolute character spacing: 2, }{\\T0.2x;Relative character spacing: 0.2}\\P{\\W0.8;Footer text}'

/**
 * Styled paragraph plus {@link MTextData.background} fill samples.
 *
 * @remarks
 * The top block is {@link COMPLEX_TEXT} with a multi-line fill. The rows below
 * cover AutoCAD field-style shading on single-line TEXT (`width: Infinity`),
 * custom margins and colors, non-left attachments, rotation, and ink that
 * leaves the line band (`\\H`, `\\S`, `\\L`/`\\O`). The last sample has no
 * background, for comparison. A final row of side-by-side multi-line blocks
 * (wrapped, tall ink, rotated, TopRight-anchored) exercises the "Bounds"
 * toggle, which must outline every entity rather than only the last one.
 *
 * @param textFont - Font applied to each entity's {@link TextStyle}.
 */
export function createComplexTestData(textFont: string): MTextTestCase[] {
  const fieldGray = 0x505050
  const sampleHeight = 18
  const rowGap = 60
  const boundsHeight = 14
  const boundsWidth = 220
  const boundsTopY = 90 - 6 * rowGap - 40
  const boundsSamples: {
    x: number
    mtextData: Partial<MTextData> & { text: string }
  }[] = [
    {
      x: 70,
      mtextData: {
        text: '{\\C1;Bounds A}\\PWrapped paragraph: a fixed width of 220 forces this sentence onto several lines.'
      }
    },
    {
      x: 330,
      mtextData: {
        text: '{\\C2;Bounds B}\\P{\\H2x;Tall} ink \\S1/2; x\\S2^;\\P\\LUnder\\l and \\OOver\\o'
      }
    },
    {
      x: 590,
      mtextData: {
        text: '{\\C3;Bounds C}\\PRotated 15°: the box stays axis-aligned around the ink.',
        rotation: (15 * Math.PI) / 180
      }
    },
    {
      x: 1070,
      mtextData: {
        text: '{\\C4;Bounds D}\\P{\\pqr;TopRight attachment}\\P{\\pqr;right-aligned lines}',
        attachmentPoint: MTextAttachmentPoint.TopRight,
        background: { color: 0x3d2f1f }
      }
    }
  ]
  const samples: {
    text: string
    x?: number
    mtextData: Partial<MTextData>
  }[] = [
    {
      text: 'Field (TEXT, BaselineLeft): {\\C2;2026-12-22}',
      mtextData: { background: { color: fieldGray } }
    },
    {
      text: '{\\C3;Margin 0.5 × height}',
      mtextData: { background: { color: 0x1f4d2e, margin: 0.5 } }
    },
    {
      text: 'MiddleCenter, width 0',
      x: 200,
      mtextData: {
        width: 0,
        attachmentPoint: MTextAttachmentPoint.MiddleCenter,
        drawingDirection: MTextFlowDirection.LEFT_TO_RIGHT,
        background: { color: 0x5a2a2a }
      }
    },
    {
      text: '{\\C4;Rotated 10°}',
      mtextData: {
        rotation: (10 * Math.PI) / 180,
        background: { color: fieldGray }
      }
    },
    {
      text: 'Ink outside band: {\\H2x;Big} \\S1/2; x\\S2^; \\LUnder\\l \\OOver\\o',
      mtextData: { background: { color: 0x2a3a5a } }
    },
    {
      text: 'No background (reference)',
      mtextData: {}
    }
  ]

  return [
    {
      mtextData: {
        text: COMPLEX_TEXT,
        height: 24,
        width: 820,
        position: new THREE.Vector3(70, 530, 0),
        background: { color: 0x1f2d3d, margin: 0.25 }
      },
      textStyle: createStandardTextStyle(textFont, 24)
    },
    ...samples.map(({ text, x = 70, mtextData }, index) => ({
      mtextData: {
        text,
        height: sampleHeight,
        width: Infinity,
        position: new THREE.Vector3(x, 90 - index * rowGap, 0),
        attachmentPoint: MTextAttachmentPoint.BaselineLeft,
        drawingDirection: MTextFlowDirection.BOTTOM_TO_TOP,
        ...mtextData
      },
      textStyle: createStandardTextStyle(textFont, sampleHeight)
    })),
    ...boundsSamples.map(({ x, mtextData }) => ({
      mtextData: {
        height: boundsHeight,
        width: boundsWidth,
        position: new THREE.Vector3(x, boundsTopY, 0),
        attachmentPoint: MTextAttachmentPoint.TopLeft,
        ...mtextData
      },
      textStyle: createStandardTextStyle(textFont, boundsHeight)
    }))
  ]
}

/**
 * @param content - Example marker from {@link EXAMPLE_TEXTS}.
 * @returns Whether `content` is the complex / background-fill demo.
 */
export function isComplexExample(content: string): boolean {
  return content === 'complex'
}

/**
 * Creates ten MText entities arranged in a 3-column grid for batch-render demos.
 *
 * @param textFont - Font applied to each entity's {@link TextStyle}.
 */
export function createMultipleMTextData(textFont: string): MTextTestCase[] {
  const texts = [
    '\\H15.5{\\C1;Title Text 1}\\P{\\C2;Subtitle with different colors}',
    '\\H15.5{\\C3;Title Text 2}\\P{\\C4;Subtitle with different colors}',
    '\\H15.5{\\C5;Title Text 3}\\P{\\C6;Subtitle with different colors}',
    '\\H15.5{\\C7;Title Text 4}\\P{\\C8;Subtitle with different colors}',
    '\\H15.5{\\C9;Title Text 5}\\P{\\C10;Subtitle with different colors}',
    '\\H15.5{\\C11;Title Text 6}\\P{\\C12;Subtitle with different colors}',
    '\\H15.5{\\C13;Title Text 7}\\P{\\C14;Subtitle with different colors}',
    '\\H15.5{\\C15;Title Text 8}\\P{\\C16;Subtitle with different colors}',
    '\\H15.5{\\C17;Title Text 9}\\P{\\C18;Subtitle with different colors}',
    '\\H15.5{\\C19;Title Text 10}\\P{\\C20;Subtitle with different colors}'
  ]

  return texts.map((text, index) => {
    const col = index % 3
    const row = Math.floor(index / 3)
    const x = 70 + col * 300
    const y = 530 - row * 120

    return {
      mtextData: {
        text,
        height: 24,
        width: 240,
        position: new THREE.Vector3(x, y, 0)
      },
      textStyle: createStandardTextStyle(textFont, 24)
    }
  })
}

/**
 * Utilities for the large WCS coordinate regression example.
 *
 * @remarks
 * Sample geometry is taken from a real DXF entity inserted near
 * `(38425645.89, 4069531.44)`. Two MText blocks (SHX + mesh) are separated by
 * {@link LargeCoordinatesExample.TEXT_DELIMITER} in the textarea. Insertion stays at
 * survey coordinates; the two blocks are stacked vertically for comparison.
 */
export class LargeCoordinatesExample {
  /** Paragraph break sequence separating two editable MText blocks in the textarea. */
  static readonly TEXT_DELIMITER = '\\P\\P'

  /** Default textarea content when the large-coordinate example button is clicked. */
  static readonly DEFAULT_TEXT =
    '{\\Ftxt;SHX (476.473)}\\P\\P{\\Fsimkai;Mesh 大坐标 (476.473)}'

  /**
   * @param content - Example marker from {@link EXAMPLE_TEXTS} or a render pipeline key.
   * @returns Whether `content` selects a large-coordinate demo path.
   */
  static isExample(content: string): boolean {
    return content === 'largeCoordinates'
  }

  /**
   * Splits the textarea into individual MText format strings.
   *
   * @param input - Raw textarea value containing one or more blocks.
   * @returns Non-empty trimmed segments separated by {@link TEXT_DELIMITER}.
   */
  static parseTexts(input: string): string[] {
    return input
      .split(LargeCoordinatesExample.TEXT_DELIMITER)
      .map(part => part.trim())
      .filter(part => part.length > 0)
  }

  /**
   * Shared DXF-derived fields except the format `text` (height, width, WCS insert, rotation).
   */
  private static createSharedMTextData(): Omit<MTextData, 'text'> {
    return {
      height: 4.0222404674496,
      width: 100,
      position: new THREE.Vector3(38425645.890718, 4069531.4443921, 0),
      attachmentPoint: MTextAttachmentPoint.MiddleCenter,
      drawingDirection: MTextFlowDirection.BY_STYLE,
      directionVector: new THREE.Vector3(
        0.9995686730481862,
        -0.02936780313009985,
        0
      ),
      lineSpaceFactor: 1.0
    }
  }

  /**
   * Builds one {@link MTextTestCase} per parsed textarea segment.
   *
   * @param mtextInput - Full textarea contents (may contain {@link TEXT_DELIMITER}).
   * @param textFont - Base style font; inline `\\F` switches may override per run.
   */
  static createTestData(
    mtextInput: string,
    textFont: string
  ): MTextTestCase[] {
    const texts = LargeCoordinatesExample.parseTexts(mtextInput)
    const shared = LargeCoordinatesExample.createSharedMTextData()
    const textStyle = createStandardTextStyle(textFont, shared.height)

    return texts.map(text => ({
      mtextData: {
        ...shared,
        text
      },
      textStyle
    }))
  }

  /**
   * Loads fonts referenced by inline `\\F` codes plus the base text font.
   *
   * @param unifiedRenderer - Renderer whose font registry receives the load request.
   * @param texts - Parsed MText format strings from {@link parseTexts}.
   * @param baseFont - Primary style font always included in the load set.
   */
  static async loadFonts(
    unifiedRenderer: UnifiedRenderer,
    texts: string[],
    baseFont: string
  ): Promise<void> {
    const fonts = new Set<string>([baseFont])
    for (const text of texts) {
      for (const font of MText.getFonts(text, true)) {
        fonts.add(font)
      }
    }
    await unifiedRenderer.loadFonts([...fonts])
  }

  /**
   * Vertically stacks MText objects while preserving their large WCS insertion points.
   *
   * @param mtextObjects - Rendered entities whose insertion transform lives on the
   *   render root (or another node with survey-scale coordinates).
   *
   * @remarks
   * Prevents SHX and mesh samples from overlapping at the exact same insertion point.
   * Uses a fixed row gap of 67 drawing units, centered around the insertion Y.
   */
  static layoutPair(mtextObjects: MTextObject[]): void {
    const rowGap = 67
    const startY = ((mtextObjects.length - 1) * rowGap) / 2
    const threshold = 1e5

    mtextObjects.forEach((obj, index) => {
      const offsetY = startY - index * rowGap
      let applied = false

      obj.traverse(child => {
        if (
          Math.abs(child.position.x) > threshold ||
          Math.abs(child.position.y) > threshold
        ) {
          child.position.y += offsetY
          child.updateMatrix()
          applied = true
        }
      })

      if (!applied) {
        obj.position.y += offsetY
        obj.updateMatrix()
      }

      obj.updateMatrixWorld(true)
    })
  }
}

/**
 * @param font - SHX font file name for SHAPE rendering.
 * @param size - Nominal shape height.
 */
export function createShapeTextStyle(font: string, size: number): TextStyle {
  return createStandardTextStyle(font, size)
}

/**
 * Maps SHAPE panel inputs to a {@link ShapeData} instance at a fixed demo position.
 *
 * @param inputs - Parsed numeric and string fields from the example UI.
 */
export function buildShapeDataFromInputs(inputs: ShapeInputValues): ShapeData {
  const shapeData: ShapeData = {
    size: inputs.size,
    widthFactor: inputs.widthFactor,
    position: new THREE.Vector3(120, 420, 0),
    rotation: (inputs.rotationDeg * Math.PI) / 180
  }

  if (inputs.shapeName) {
    shapeData.name = inputs.shapeName
  }
  if (Number.isFinite(inputs.shapeNumber) && inputs.shapeNumber > 0) {
    shapeData.shapeNumber = inputs.shapeNumber
  }

  return shapeData
}

/**
 * Creates five SHAPE test cases (numbers 128–132) from `complex.shx` in a horizontal row.
 *
 * @param font - SHX font providing the shape definitions.
 */
export function createShapeTestData(font: string): ShapeTestCase[] {
  const size = 28
  const shapeNumbers = [128, 129, 130, 131, 132]
  const originX = 90
  const originY = 420
  const gapX = 110

  return shapeNumbers.map((shapeNumber, index) => ({
    shapeData: {
      shapeNumber,
      size,
      widthFactor: 1,
      position: new THREE.Vector3(originX + index * gapX, originY, 0)
    },
    textStyle: createShapeTextStyle(font, size)
  }))
}

/**
 * Produces a user-facing error when a SHAPE render returns no geometry.
 *
 * @param shapeData - Requested shape lookup parameters.
 * @param font - SHX font that was queried.
 * @returns Error message, or `null` when inputs are incomplete (handled separately).
 */
export function validateShapeInputs(
  shapeData: ShapeData,
  font: string
): string | null {
  const name = shapeData.name?.trim()
  const number = shapeData.shapeNumber
  const hasName = Boolean(name)
  const hasNumber = number != null && number > 0

  if (!hasName && !hasNumber) {
    return 'Provide a shape name or shape number'
  }
  if (hasName && !hasNumber) {
    return `Shape name "${name}" not found in ${font}.shx`
  }
  if (!hasName && hasNumber) {
    return `Shape number ${number} not found in ${font}.shx`
  }
  return `Shape name "${name}" and number ${number} not found in ${font}.shx`
}
