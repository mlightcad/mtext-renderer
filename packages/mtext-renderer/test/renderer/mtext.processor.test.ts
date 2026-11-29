import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { MTextColor } from '@mlightcad/mtext-parser'

vi.mock('@mlightcad/mtext-parser', () => {
  class FakeColor {
    isAci = false
    isRgb = true
    rgbValue: number | null = 0xffffff
    private _aci: number | null = null
    private _rgb: [number, number, number] = [255, 255, 255]

    get aci() {
      return this._aci
    }

    set aci(value: number | null) {
      this._aci = value
      this.isAci = value !== null
      if (value !== null) {
        this.isRgb = false
      }
    }

    get rgb() {
      return this._rgb
    }

    set rgb(value: [number, number, number]) {
      this._rgb = value
      this.isRgb = true
      this.isAci = false
      this.rgbValue =
        ((value[0] & 0xff) << 16) | ((value[1] & 0xff) << 8) | (value[2] & 0xff)
      this._aci = null
    }

    copy() {
      const out = new FakeColor()
      out.isAci = this.isAci
      out.isRgb = this.isRgb
      out.rgbValue = this.rgbValue
      out._aci = this._aci
      out._rgb = [...this._rgb] as [number, number, number]
      return out
    }
  }

  class MTextContext {
    continueStroke = false
    color = new FakeColor()
    align = 0
    fontFace = { family: '', style: 'Regular', weight: 400 }
    capHeight = { value: 1, isRelative: true }
    widthFactor = { value: 1, isRelative: true }
    charTrackingFactor = { value: 1, isRelative: true }
    oblique = 0
    paragraph = { align: 1 }
  }

  return {
    MTextColor: FakeColor,
    MTextContext,
    MTextParagraphAlignment: {
      DEFAULT: 0,
      LEFT: 1,
      CENTER: 2,
      RIGHT: 3,
      DISTRIBUTED: 5
    },
    TokenType: {
      WORD: 1,
      STACK: 2,
      SPACE: 3,
      NBSP: 4,
      TABULATOR: 5,
      NEW_PARAGRAPH: 6,
      NEW_COLUMN: 7,
      WRAP_AT_DIMLINE: 8,
      PROPERTIES_CHANGED: 9
    }
  }
})

vi.mock('../../src/font', () => {
  return {
    FontManager: class FontManager {}
  }
})

import {
  MTextFormatOptions,
  MTextProcessor
} from '../../src/renderer/mtextProcessor'
import {
  CharBoxType,
  MTextFlowDirection,
  STACK_DIVIDER_CHAR,
  TextStyle
} from '../../src/renderer/types'

const TOKEN_WORD = 1
const TOKEN_STACK = 2
const TOKEN_SPACE = 3
const TOKEN_TABULATOR = 5
const TOKEN_NEW_PARAGRAPH = 6
const TOKEN_PROPERTIES_CHANGED = 9

type FakeFontType = 'mesh' | 'shx'

function createProcessor(
  fontType: FakeFontType = 'mesh',
  optionsOverride: Partial<MTextFormatOptions> = {},
  fontScaleFactor = 1,
  /**
   * When set, `getCharShape(' ')` returns a space whose width is
   * `fontSize * spaceWidthFactor` instead of falling back to the type default.
   */
  spaceWidthFactor?: number
) {
  const style: TextStyle = {
    name: 'default',
    standardFlag: 0,
    fixedTextHeight: 0,
    widthFactor: 1,
    obliqueAngle: 0,
    textGenerationFlag: 0,
    lastHeight: 24,
    font: 'simkai',
    bigFont: ''
  }

  const options: MTextFormatOptions = {
    fontSize: 24,
    widthFactor: 1,
    lineSpaceFactor: 1.0,
    horizontalAlignment: 1,
    maxWidth: 0,
    flowDirection: MTextFlowDirection.LEFT_TO_RIGHT,
    byBlockColor: 0x123456,
    byLayerColor: 0xabcdef,
    removeFontExtension: true,
    collectCharBoxes: false,
    ...optionsOverride
  }

  const colorSettings = {
    byBlockColor: options.byBlockColor,
    byLayerColor: options.byLayerColor,
    layer: '0',
    color: new MTextColor(256)
  }

  const fontManager = {
    getFontScaleFactor: (name?: string) =>
      typeof name === 'string' && name.toLowerCase() === 'romans'
        ? 1.2
        : fontScaleFactor,
    getFontType: (name?: string) =>
      typeof name === 'string' && name.toLowerCase() === 'romans'
        ? ('shx' as const)
        : fontType,
    findAndReplaceFont: (name: string) => name,
    getCharShape: (char: string, _font?: string, fontSize = 24) => {
      if (!char) return undefined
      if (char === ' ') {
        if (spaceWidthFactor == null) return undefined
        return {
          width: fontSize * spaceWidthFactor,
          toGeometry: () => new THREE.ShapeGeometry(new THREE.Shape())
        }
      }
      return {
        width: 1,
        toGeometry: () => {
          const shape = new THREE.Shape()
          shape.moveTo(0, 0)
          shape.lineTo(1, 0)
          shape.lineTo(1, 1)
          shape.lineTo(0, 1)
          shape.lineTo(0, 0)
          return new THREE.ShapeGeometry(shape)
        }
      }
    },
    getCharShapeFromDefaults: () => undefined,
    getCodeShapeFromSymbolFonts: () => undefined,
    getNotFoundTextShape: () => undefined
  }

  const styleManager = {
    getMeshBasicMaterial: vi
      .fn()
      .mockReturnValue(new THREE.MeshBasicMaterial({ color: 0xffffff })),
    getLineBasicMaterial: vi
      .fn()
      .mockReturnValue(new THREE.LineBasicMaterial({ color: 0xffffff }))
  }

  const processor = new MTextProcessor(
    style,
    colorSettings as any,
    styleManager as any,
    fontManager as any,
    options
  )

  return { processor, style, options, fontManager }
}

function getCurrentContext(processor: MTextProcessor) {
  return (processor as any)._currentContext
}

function getContextStackSize(processor: MTextProcessor) {
  return ((processor as any)._contextStack as unknown[]).length
}

function getInternalLineCount(processor: MTextProcessor) {
  return (processor as any)._lineCount as number
}

function getAllCharBoxes(object: THREE.Object3D) {
  const out: Array<{ type: CharBoxType; char: string; box: THREE.Box3 }> = []
  object.traverse(node => {
    const boxes = node.userData?.layout?.chars as
      | Array<{ type: CharBoxType; char: string; box: THREE.Box3 }>
      | undefined
    if (boxes) {
      out.push(...boxes)
    }
  })
  return out
}

function getCharBoxTypes(object: THREE.Object3D) {
  const out: string[] = []
  object.traverse(node => {
    if (node.userData?.charBoxType) {
      out.push(String(node.userData.charBoxType))
    }
  })
  return out
}

function getLineLayouts(object: THREE.Object3D) {
  return (
    (object.userData?.lineLayouts as
      | Array<{ y: number; height: number; breakIndex?: number }>
      | undefined) ?? []
  )
}

describe('MTextProcessor format state', () => {
  it('uses by-block and by-layer colors for ACI 0/256', () => {
    const { processor } = createProcessor()

    processor.processFormat({
      command: 'C',
      changes: { aci: 0 },
      depth: 0
    } as any)
    expect(getCurrentContext(processor).color.aci).toBe(0)

    processor.processFormat({
      command: 'C',
      changes: { aci: 256 },
      depth: 0
    } as any)
    expect(getCurrentContext(processor).color.aci).toBe(256)
  })

  it('applies rgb color overrides', () => {
    const { processor } = createProcessor()

    processor.processFormat({
      command: 'c',
      changes: { rgb: [17, 34, 51] },
      depth: 0
    } as any)

    expect(getCurrentContext(processor).getColorAsHex()).toBe(0x112233)
  })

  it('restores context after a grouped color+font change', () => {
    const { processor } = createProcessor('mesh')

    const tokens = [
      {
        type: TOKEN_PROPERTIES_CHANGED,
        ctx: null,
        data: { command: 'C', changes: { aci: 10 }, depth: 1 }
      },
      {
        type: TOKEN_PROPERTIES_CHANGED,
        ctx: null,
        data: {
          command: 'F',
          changes: {
            fontFace: { family: 'Arial', style: 'Italic', weight: 700 }
          },
          depth: 1
        }
      },
      {
        type: TOKEN_PROPERTIES_CHANGED,
        ctx: null,
        data: {
          command: undefined,
          changes: {
            aci: 256,
            fontFace: { family: '', style: 'Regular', weight: 400 }
          },
          depth: 0
        }
      }
    ]

    processor.processText(tokens as any)

    const context = getCurrentContext(processor)
    expect(context.color.aci).toBe(256)
    expect(getContextStackSize(processor)).toBe(0)
  })

  it('sets italic and bold for mesh fonts from \\F command style/weight', () => {
    const { processor } = createProcessor('mesh')

    processor.processFormat({
      command: 'F',
      changes: {
        fontFace: { family: 'Arial', style: 'Italic', weight: 700 }
      },
      depth: 0
    } as any)

    const context = getCurrentContext(processor)
    expect(context.italic).toBe(true)
    expect(context.bold).toBe(true)
    expect(context.oblique).toBe(0)
  })

  it('maps italic to oblique for shx fonts and keeps mesh flags off', () => {
    const { processor } = createProcessor('shx')

    processor.processFormat({
      command: 'F',
      changes: {
        fontFace: { family: 'txt.shx', style: 'Italic', weight: 700 }
      },
      depth: 0
    } as any)

    const context = getCurrentContext(processor)
    expect(context.italic).toBe(false)
    expect(context.bold).toBe(false)
    expect(context.oblique).toBe(15)
  })

  it('creates STACK char-box groups and divider marker for fraction stack', () => {
    const { processor } = createProcessor('mesh')
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      {
        type: TOKEN_STACK,
        ctx: null,
        data: ['1', '2', '/']
      }
    ] as any)

    const types = getCharBoxTypes(obj)
    expect(types).toContain(CharBoxType.STACK)

    const chars = getAllCharBoxes(obj).map(entry => entry.char)
    expect(chars).toContain('1')
    expect(chars).toContain('2')
    expect(chars).toContain(STACK_DIVIDER_CHAR)
  })

  it('positions stack divider with scaled font metrics', () => {
    const { processor } = createProcessor('mesh', {}, 2)
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      {
        type: TOKEN_STACK,
        ctx: null,
        data: ['1', '2', '/']
      }
    ] as any)

    const divider = getAllCharBoxes(obj).find(
      entry => entry.char === STACK_DIVIDER_CHAR
    )

    expect(divider).toBeDefined()
    expect(divider?.box.min.y).toBeCloseTo(-31.2, 3)
    expect(divider?.box.max.y).toBeCloseTo(-31.2, 3)
  })

  it('treats superscript stack as CHAR and does not add divider marker', () => {
    const { processor } = createProcessor('mesh')
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      {
        type: TOKEN_STACK,
        ctx: null,
        data: ['2', '', '^']
      }
    ] as any)

    const types = getCharBoxTypes(obj)
    expect(types).toContain(CharBoxType.CHAR)
    expect(types).not.toContain(CharBoxType.STACK)

    const chars = getAllCharBoxes(obj).map(entry => entry.char)
    expect(chars).toContain('2')
    expect(chars).not.toContain(STACK_DIVIDER_CHAR)
  })

  it('renders caret stack with both upper and lower parts (tolerance notation)', () => {
    const { processor } = createProcessor('mesh')
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      {
        type: TOKEN_STACK,
        ctx: null,
        data: ['+0.021', '0', '^']
      }
    ] as any)

    const chars = getAllCharBoxes(obj).map(entry => entry.char)
    expect(chars).toContain('+')
    expect(chars).toContain('0')
    expect(chars).toContain('2')
    expect(chars).toContain('1')
    expect(chars).not.toContain(STACK_DIVIDER_CHAR)
  })

  it('left-aligns caret tolerance stack with lower element bottom aligned to text bottom', () => {
    const { processor, options } = createProcessor('mesh')
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'X' },
      {
        type: TOKEN_STACK,
        ctx: null,
        data: ['+0.021', '0', '^']
      }
    ] as any)

    const boxes = getAllCharBoxes(obj)
    const mainX = boxes.find(entry => entry.char === 'X')!
    const lowerZero = [...boxes]
      .filter(entry => entry.char === '0')
      .sort((a, b) => a.box.min.y - b.box.min.y)[0]!
    const upperPlus = boxes.find(entry => entry.char === '+')!

    const mainFontSize = options.fontSize!
    const stackFontSize = mainFontSize * 0.7

    // Main text bottom and scaled text bottom should align
    const mainBottom = mainX.box.min.y
    const scaledBottom = lowerZero.box.min.y
    expect(mainBottom).toBeCloseTo(scaledBottom, 0)

    // Upper and lower parts should be left-aligned
    expect(upperPlus.box.min.x).toBeCloseTo(lowerZero.box.min.x, 1)
    expect(upperPlus.box.min.y).toBeGreaterThan(lowerZero.box.max.y - 0.01)
  })

  it('aligns caret tolerance stack after explicit height scaling (H0.7x)', () => {
    const fontSize = 24
    const fontManager = {
      getFontScaleFactor: () => 1,
      getFontType: () => 'mesh' as const,
      findAndReplaceFont: (name: string) => name,
      getCharShape: (char: string, _font: string, size: number) => {
        if (!char || char === ' ') return undefined
        const height = size
        return {
          width: height * 0.6,
          toGeometry: () => {
            const shape = new THREE.Shape()
            shape.moveTo(0, 0)
            shape.lineTo(height * 0.6, 0)
            shape.lineTo(height * 0.6, height)
            shape.lineTo(0, height)
            shape.lineTo(0, 0)
            return new THREE.ShapeGeometry(shape)
          }
        }
      },
      getCharShapeFromDefaults: () => undefined,
      getCodeShapeFromSymbolFonts: () => undefined,
      getNotFoundTextShape: () => undefined
    }

    const style: TextStyle = {
      name: 'default',
      standardFlag: 0,
      fixedTextHeight: 0,
      widthFactor: 1,
      obliqueAngle: 0,
      textGenerationFlag: 0,
      lastHeight: fontSize,
      font: 'simkai',
      bigFont: ''
    }

    const options: MTextFormatOptions = {
      fontSize,
      widthFactor: 1,
      lineSpaceFactor: 1.0,
      horizontalAlignment: 1,
      maxWidth: 0,
      flowDirection: MTextFlowDirection.LEFT_TO_RIGHT,
      byBlockColor: 0x123456,
      byLayerColor: 0xabcdef,
      removeFontExtension: true,
      collectCharBoxes: true
    }

    const processor = new MTextProcessor(
      style,
      {
        byBlockColor: options.byBlockColor,
        byLayerColor: options.byLayerColor,
        layer: '0',
        color: new MTextColor(256)
      } as any,
      {
        getMeshBasicMaterial: vi
          .fn()
          .mockReturnValue(new THREE.MeshBasicMaterial({ color: 0xffffff })),
        getLineBasicMaterial: vi
          .fn()
          .mockReturnValue(new THREE.LineBasicMaterial({ color: 0xffffff }))
      } as any,
      fontManager as any,
      options
    )

    ;(processor as any)._currentContext.fontSizeScaleFactor = 0.7
    ;(processor as any).calcuateLineParams()

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: '30' },
      {
        type: TOKEN_STACK,
        ctx: null,
        data: ['+0.021', '  0', '^']
      }
    ] as any)

    const boxes = getAllCharBoxes(obj)
    const mainThree = boxes.find(entry => entry.char === '3')!
    const lowerZero = [...boxes]
      .filter(entry => entry.char === '0')
      .sort((a, b) => a.box.min.y - b.box.min.y)[0]!

    expect(mainThree.box.min.y).toBeCloseTo(lowerZero.box.min.y, 0)
  })

  it('does not store paragraph-break char boxes on paragraph break', () => {
    const { processor } = createProcessor('mesh')
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null }
    ] as any)

    const chars = getAllCharBoxes(obj).map(entry => entry.char)
    expect(chars).toContain('A')
    expect(chars).not.toContain('\n')
  })

  it('advances offset by blank width when processing SPACE token', () => {
    const { processor } = createProcessor('mesh')

    processor.processText([{ type: TOKEN_SPACE, ctx: null, data: null }] as any)

    expect(processor.hOffset).toBeCloseTo(24 * 0.3, 6)
  })

  it('measures blankWidth at scaled glyph size (fontScaleFactor included)', () => {
    const scale = 0.75
    const spaceFactor = 0.4
    const { processor, options } = createProcessor(
      'mesh',
      {},
      scale,
      spaceFactor
    )

    const expected = options.fontSize! * scale * spaceFactor
    expect(getCurrentContext(processor).blankWidth).toBeCloseTo(expected, 6)

    processor.processText([{ type: TOKEN_SPACE, ctx: null, data: null }] as any)
    expect(processor.hOffset).toBeCloseTo(expected, 6)
  })

  it('remeasures blankWidth when \\f switches to a font with a different scale', () => {
    const scale = 0.75
    const spaceFactor = 0.4
    const { processor, options } = createProcessor(
      'mesh',
      {},
      scale,
      spaceFactor
    )

    processor.processText([
      {
        type: TOKEN_PROPERTIES_CHANGED,
        ctx: null,
        data: {
          command: 'F',
          changes: {
            fontFace: { family: 'romans', style: 'Regular', weight: 400 }
          },
          depth: 1
        }
      },
      { type: TOKEN_SPACE, ctx: null, data: null }
    ] as any)

    // romans mock scale is 1.2; space width follows that scaled size
    const expected = options.fontSize! * 1.2 * spaceFactor
    expect(getCurrentContext(processor).blankWidth).toBeCloseTo(expected, 6)
    expect(processor.hOffset).toBeCloseTo(expected, 6)
  })

  it('accumulates vertical offset and height for consecutive empty lines', () => {
    const { processor } = createProcessor('mesh')

    processor.processText([
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null }
    ] as any)

    expect(processor.vOffset).toBeCloseTo(-80, 3)
    expect(getInternalLineCount(processor)).toBe(3)
    expect(processor.totalHeight).toBeCloseTo(80, 3)
  })

  it('does not add paragraph marker char boxes between words', () => {
    const { processor } = createProcessor('mesh')
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'B' }
    ] as any)

    const chars = getAllCharBoxes(obj).map(entry => entry.char)
    expect(chars).toContain('A')
    expect(chars).toContain('B')
    expect(chars).not.toContain('\n')
  })

  it('resets horizontal offset after explicit line break', () => {
    const { processor } = createProcessor('mesh')

    processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'B' }
    ] as any)

    expect(processor.hOffset).toBe(1)
    expect(getInternalLineCount(processor)).toBe(2)
  })

  it('counts a trailing empty line in total height', () => {
    const { processor } = createProcessor('mesh')

    processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null }
    ] as any)

    expect(processor.totalHeight).toBeCloseTo(64, 3)
    expect(getInternalLineCount(processor)).toBe(2)
  })

  it('keeps no trailing empty-line paragraph marker chars for "Unicode\\\\P"', () => {
    const { processor } = createProcessor('mesh')
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'Unicode' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null }
    ] as any)

    const chars = getAllCharBoxes(obj).map(entry => entry.char)
    expect(chars).toContain('U')
    expect(chars).not.toContain('\n')
  })

  it('keeps leading and trailing empty lines without paragraph marker chars', () => {
    const { processor } = createProcessor('mesh')
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'Unicode' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null }
    ] as any)

    const chars = getAllCharBoxes(obj).map(entry => entry.char)
    expect(chars).toContain('U')
    expect(chars).not.toContain('\n')
    expect(processor.totalHeight).toBeCloseTo(80, 3)
  })

  it('applies lineSpaceFactor to trailing empty lines without marker chars', () => {
    const { processor } = createProcessor('mesh', { lineSpaceFactor: 0.5 })
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'Unicode' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null }
    ] as any)

    const chars = getAllCharBoxes(obj).map(entry => entry.char)
    expect(chars).toContain('U')
    expect(chars).not.toContain('\n')
    const lines = getLineLayouts(obj)
    expect(lines).toHaveLength(2)
    // 0.5 × 5/3 × 24 = 20. At Least raises that to single spacing (5/3 × 24 = 40)
    // so a compact factor does not stack the empty line onto the text.
    expect(lines[0].height).toBeCloseTo(40, 3)
    expect(lines[1].height).toBeCloseTo(40, 3)
    expect(lines[0].y - lines[1].y).toBeCloseTo(40, 3)
  })

  it('stores one line layout entry for single-line text', () => {
    const { processor } = createProcessor('mesh')

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' }
    ] as any)
    const lines = getLineLayouts(obj)

    expect(lines).toHaveLength(1)
    expect(lines[0].height).toBeCloseTo(processor.currentLineHeight, 3)
    expect(lines[0].y).toBeCloseTo(-4, 3)
  })

  it('keeps glyph placement height separate from scaled line advance', () => {
    const { processor } = createProcessor('mesh', {}, 2)

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' }
    ] as any)
    const lines = getLineLayouts(obj)

    expect(processor.currentFontSize).toBeCloseTo(48, 3)
    expect(processor.currentLayoutFontSize).toBeCloseTo(24, 3)
    // Line advance uses layout font size (AutoCAD single spacing = 5/3 × height).
    expect(processor.currentLineHeight).toBeCloseTo(40, 3)
    expect(processor.totalHeight).toBeCloseTo(48, 3)
    expect(lines[0].height).toBeCloseTo(40, 3)
    expect(lines[0].y).toBeCloseTo(-4, 3)
  })

  it('preserves scaled line advance for multiline text', () => {
    const { processor } = createProcessor('mesh', {}, 2)

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'B' }
    ] as any)
    const lines = getLineLayouts(obj)

    expect(lines).toHaveLength(2)
    expect(lines[0].height).toBeCloseTo(40, 3)
    expect(lines[1].height).toBeCloseTo(40, 3)
    expect(lines[0].y - lines[1].y).toBeCloseTo(40, 3)
  })

  it('At Least style prevents compact factors from stacking characters', () => {
    const { processor } = createProcessor('mesh', {
      lineSpaceFactor: 0.25,
      lineSpaceStyle: 1
    })

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'B' }
    ] as any)
    const lines = getLineLayouts(obj)

    // Factor spacing would be 0.25 × 5/3 × 24 = 10; At Least raises to
    // single spacing of the line content (5/3 × 24 = 40).
    expect(lines).toHaveLength(2)
    expect(lines[0].height).toBeCloseTo(40, 3)
    expect(lines[1].height).toBeCloseTo(40, 3)
    expect(lines[0].y - lines[1].y).toBeCloseTo(40, 3)
  })

  it('Exact style keeps compact factor spacing even when characters would overlap', () => {
    const { processor } = createProcessor('mesh', {
      lineSpaceFactor: 0.25,
      lineSpaceStyle: 2
    })

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'B' }
    ] as any)
    const lines = getLineLayouts(obj)

    expect(lines).toHaveLength(2)
    expect(lines[0].height).toBeCloseTo(10, 3)
    expect(lines[1].height).toBeCloseTo(10, 3)
    expect(lines[0].y - lines[1].y).toBeCloseTo(10, 3)
  })

  it('treats omitted/zero lineSpaceStyle as At Least', () => {
    const { processor } = createProcessor('mesh', {
      lineSpaceFactor: 0.25,
      lineSpaceStyle: 0
    })

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'B' }
    ] as any)
    const lines = getLineLayouts(obj)

    expect(lines[0].y - lines[1].y).toBeCloseTo(40, 3)
  })

  it('At Least expands spacing only when a character is taller than the nominal height', () => {
    const tokens = [
      {
        type: TOKEN_PROPERTIES_CHANGED,
        ctx: null,
        data: {
          depth: 1,
          command: 'H',
          changes: { capHeight: { value: 2.5, isRelative: true } }
        }
      },
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'B' }
    ] as any

    const atLeast = createProcessor('mesh', {
      lineSpaceFactor: 2,
      lineSpaceStyle: 1
    }).processor
    const atLeastLines = getLineLayouts(atLeast.processText(tokens))

    // Nominal double spacing is 2 × 5/3 × 24 = 80. A 2.5× character needs
    // single spacing of its own height (2.5 × 5/3 × 24 = 100).
    expect(atLeastLines[0].height).toBeCloseTo(100, 3)
    expect(atLeastLines[0].y - atLeastLines[1].y).toBeCloseTo(100, 3)

    const exact = createProcessor('mesh', {
      lineSpaceFactor: 2,
      lineSpaceStyle: 2
    }).processor
    const exactLines = getLineLayouts(exact.processText(tokens))
    expect(exactLines[0].height).toBeCloseTo(80, 3)
    expect(exactLines[0].y - exactLines[1].y).toBeCloseTo(80, 3)
  })

  it('stores line layouts for explicit empty lines', () => {
    const { processor } = createProcessor('mesh')

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'B' }
    ] as any)
    const lines = getLineLayouts(obj)

    expect(lines).toHaveLength(3)
    expect(lines[0].height).toBeCloseTo(processor.currentLineHeight, 3)
    expect(lines[1].height).toBeCloseTo(processor.currentLineHeight, 3)
    expect(lines[2].height).toBeCloseTo(processor.currentLineHeight, 3)
    expect(lines[0].y - lines[1].y).toBeCloseTo(processor.currentLineHeight, 3)
    expect(lines[1].y - lines[2].y).toBeCloseTo(processor.currentLineHeight, 3)
  })

  it('stores per-line breakIndex on line layouts', () => {
    const { processor } = createProcessor('mesh')
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'B' }
    ] as any)

    const lines = getLineLayouts(obj)
    const charCount = getAllCharBoxes(obj).length

    expect(lines).toHaveLength(2)
    expect(lines[0].breakIndex).toBeDefined()
    expect(lines[0].breakIndex!).toBeGreaterThan(0)
    expect(lines[0].breakIndex!).toBeLessThanOrEqual(charCount)
    expect(lines[1].breakIndex).toBeUndefined()
  })

  it('stores non-decreasing breakIndex values with explicit empty lines', () => {
    const { processor } = createProcessor('mesh')
    ;(processor as any)._options.collectCharBoxes = true

    const obj = processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'A' },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_NEW_PARAGRAPH, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'B' }
    ] as any)

    const lines = getLineLayouts(obj)
    const breakIndices = lines
      .map(line => line.breakIndex)
      .filter((value): value is number => value !== undefined)

    expect(lines).toHaveLength(3)
    expect(breakIndices).toHaveLength(2)
    expect(breakIndices[0]).toBeLessThanOrEqual(breakIndices[1])
    expect(lines[2].breakIndex).toBeUndefined()
  })

  it('does not hyphenate a Latin part-number that is wider than the MTEXT box', () => {
    // Handle 148B/148C: "1157*25*1.5" / "900*25*1.5" with defined width
    // smaller than the unwrapped line. AutoCAD/GstarCAD keep one visual line.
    const { processor } = createProcessor('mesh', { maxWidth: 5 })

    processor.processText([
      { type: TOKEN_WORD, ctx: null, data: '1157*25*1.5' }
    ] as any)

    expect(getInternalLineCount(processor)).toBe(1)
  })

  it('moves a Latin token that cannot fit the remaining width onto the next line', () => {
    // Fake glyphs are 1 wide while fontSize is 24, so the short-overhang
    // exception (2× font size) must not apply: second token is wider than
    // the column and starts after existing content.
    const { processor } = createProcessor('mesh', { maxWidth: 5 })

    processor.processText([
      { type: TOKEN_WORD, ctx: null, data: 'aa' },
      { type: TOKEN_SPACE, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: '1234567890' }
    ] as any)

    expect(getInternalLineCount(processor)).toBe(2)
  })

  it('still soft-wraps CJK between characters inside the defined width', () => {
    const { processor } = createProcessor('mesh', { maxWidth: 3 })

    processor.processText([
      { type: TOKEN_WORD, ctx: null, data: '强制下料斗' }
    ] as any)

    expect(getInternalLineCount(processor)).toBeGreaterThan(1)
  })

  it('keeps a CJK glyph that starts inside the column even if advance overshoots', () => {
    // Fake glyphs are 1 wide. With maxWidth 3.5, four ideographs end at 4.
    // AutoCAD title-block cells often size to N advances within a fraction of
    // a percent; wrapping on end-past-width would wrongly push the last glyph.
    const { processor } = createProcessor('mesh', { maxWidth: 3.5 })

    processor.processText([
      { type: TOKEN_WORD, ctx: null, data: '上一版本' }
    ] as any)

    expect(getInternalLineCount(processor)).toBe(1)
  })

  it('resolves supplementary-plane characters as one glyph, not surrogate halves', () => {
    const { processor, fontManager } = createProcessor('mesh')
    const getCharShape = vi.spyOn(fontManager, 'getCharShape')

    processor.processText([
      { type: TOKEN_WORD, ctx: null, data: '😀' }
    ] as any)

    const lookedUp = getCharShape.mock.calls.map(call => call[0])
    expect(lookedUp.length).toBeGreaterThan(0)
    expect(lookedUp.every(char => char === '😀')).toBe(true)
    expect(lookedUp).not.toContain('\uD83D')
    expect(lookedUp).not.toContain('\uDE00')
  })
})

describe('MTextProcessor paragraph tabs / TABULATOR', () => {
  const paragraphToken = (paragraph: Record<string, unknown>) => ({
    type: TOKEN_PROPERTIES_CHANGED,
    ctx: null,
    data: {
      command: 'p',
      changes: { paragraph },
      depth: 1
    }
  })

  it('jumps to the default left stop at 4 × fontSize', () => {
    // Fake glyphs are 1 wide; defaultFontSize is 24 → first default stop = 96.
    const { processor } = createProcessor('mesh', { collectCharBoxes: true })

    const obj = processor.processText([
      { type: TOKEN_TABULATOR, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'A' }
    ] as any)

    const boxes = getAllCharBoxes(obj)
    const a = boxes.find(entry => entry.char === 'A')!
    expect(a.box.min.x).toBeCloseTo(96, 5)
    expect(processor.hOffset).toBeCloseTo(97, 5)
  })

  it('uses custom left tab stops from paragraph.tabs', () => {
    const { processor } = createProcessor('mesh', { collectCharBoxes: true })

    const obj = processor.processText([
      paragraphToken({ tabs: [2, 5] }),
      { type: TOKEN_WORD, ctx: null, data: 'ab' },
      { type: TOKEN_TABULATOR, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'X' },
      { type: TOKEN_TABULATOR, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'Y' }
    ] as any)

    const boxes = getAllCharBoxes(obj)
    const x = boxes.find(entry => entry.char === 'X')!
    const y = boxes.find(entry => entry.char === 'Y')!
    // tabs 2×24=48 and 5×24=120
    expect(x.box.min.x).toBeCloseTo(48, 5)
    expect(y.box.min.x).toBeCloseTo(120, 5)
  })

  it('hanging list: indent + left + tab aligns body under left margin', () => {
    // AutoCAD-style \pxi-3,l4t4;1.^Iitem — indent −3, left 4, left tab at 4×height.
    const { processor } = createProcessor('mesh', { collectCharBoxes: true })

    const obj = processor.processText([
      paragraphToken({ indent: -3, left: 4, tabs: [4] }),
      { type: TOKEN_WORD, ctx: null, data: '1.' },
      { type: TOKEN_TABULATOR, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'item' }
    ] as any)

    const boxes = getAllCharBoxes(obj)
    const one = boxes.find(entry => entry.char === '1')!
    const i = boxes.find(entry => entry.char === 'i')!
    // After left-align shift by leftMargin (96): label sits at indent (−72)+margin.
    expect(one.box.min.x).toBeCloseTo(24, 5)
    // Body starts at left margin after the tab.
    expect(i.box.min.x).toBeCloseTo(96, 5)
    expect(processor.hOffset).toBeCloseTo(4, 5)
  })

  it('right-aligns the following field to the tab stop', () => {
    // "r5" → stop at 120; field "abc" width 3 → pen at 117.
    const { processor } = createProcessor('mesh', { collectCharBoxes: true })

    const obj = processor.processText([
      paragraphToken({ tabs: ['r5'] }),
      { type: TOKEN_TABULATOR, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'abc' }
    ] as any)

    const boxes = getAllCharBoxes(obj)
    const a = boxes.find(entry => entry.char === 'a')!
    const c = boxes.find(entry => entry.char === 'c')!
    expect(a.box.min.x).toBeCloseTo(117, 5)
    expect(c.box.max.x).toBeCloseTo(120, 5)
    expect(processor.hOffset).toBeCloseTo(120, 5)
  })

  it('center-aligns the following field on the tab stop', () => {
    // "c5" → stop at 120; field "ab" width 2 → pen at 119.
    const { processor } = createProcessor('mesh', { collectCharBoxes: true })

    const obj = processor.processText([
      paragraphToken({ tabs: ['c5'] }),
      { type: TOKEN_TABULATOR, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'ab' }
    ] as any)

    const boxes = getAllCharBoxes(obj)
    const a = boxes.find(entry => entry.char === 'a')!
    const b = boxes.find(entry => entry.char === 'b')!
    expect(a.box.min.x).toBeCloseTo(119, 5)
    expect(b.box.max.x).toBeCloseTo(121, 5)
    expect(processor.hOffset).toBeCloseTo(121, 5)
  })

  it('right-aligns using inline width factor inside the tab field', () => {
    // Look-ahead must apply \W2 so field "ab" measures as 4, not 2.
    // "r5" → stop at 120; field width 4 → start at 116.
    const { processor } = createProcessor('mesh', { collectCharBoxes: true })

    const obj = processor.processText([
      paragraphToken({ tabs: ['r5'] }),
      { type: TOKEN_TABULATOR, ctx: null, data: null },
      {
        type: TOKEN_PROPERTIES_CHANGED,
        ctx: null,
        data: {
          command: 'W',
          changes: { widthFactor: { value: 2, isRelative: false } },
          depth: 1
        }
      },
      { type: TOKEN_WORD, ctx: null, data: 'ab' }
    ] as any)

    const boxes = getAllCharBoxes(obj)
    const a = boxes.find(entry => entry.char === 'a')!
    const b = boxes.find(entry => entry.char === 'b')!
    expect(a.box.min.x).toBeCloseTo(116, 5)
    expect(b.box.max.x).toBeCloseTo(120, 5)
    expect(processor.hOffset).toBeCloseTo(120, 5)
  })

  it('empty paragraph.tabs clears custom stops back to defaults', () => {
    const { processor } = createProcessor('mesh', { collectCharBoxes: true })

    const obj = processor.processText([
      paragraphToken({ tabs: [2] }),
      paragraphToken({ tabs: [] }),
      { type: TOKEN_TABULATOR, ctx: null, data: null },
      { type: TOKEN_WORD, ctx: null, data: 'Z' }
    ] as any)

    const boxes = getAllCharBoxes(obj)
    const z = boxes.find(entry => entry.char === 'Z')!
    expect(z.box.min.x).toBeCloseTo(96, 5)
  })
})
