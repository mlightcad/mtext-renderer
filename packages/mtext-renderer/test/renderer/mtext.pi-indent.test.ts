import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'

import { MText } from '../../src/renderer/mtext'
import { detectMTextParagraphValuesScalable } from '../../src/renderer/mtextProcessor'
import {
  createDefaultColorSettings,
  MTextAttachmentPoint,
  TextStyle
} from '../../src/renderer/types'

function createShapeGeometry(width: number, height: number) {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0)
  shape.lineTo(width, 0)
  shape.lineTo(width, height)
  shape.lineTo(0, height)
  shape.lineTo(0, 0)
  return new THREE.ShapeGeometry(shape)
}

function createTextFixture(
  overrides: Partial<{
    text: string
    height: number
    width: number
    position: { x: number; y: number; z: number }
    attachmentPoint: MTextAttachmentPoint
  }> = {}
) {
  const textHeight = overrides.height ?? 24
  const style: TextStyle = {
    name: 'default',
    standardFlag: 0,
    fixedTextHeight: 0,
    widthFactor: 1,
    obliqueAngle: 0,
    textGenerationFlag: 0,
    lastHeight: textHeight,
    font: 'fake',
    bigFont: ''
  }
  const styleManager = {
    unsupportedTextStyles: {},
    getMeshBasicMaterial: vi
      .fn()
      .mockReturnValue(new THREE.MeshBasicMaterial()),
    getLineBasicMaterial: vi.fn().mockReturnValue(new THREE.LineBasicMaterial())
  }
  const fontManager = {
    getFontScaleFactor: () => 1,
    getFontType: () => 'mesh',
    findAndReplaceFont: (name: string) => name,
    getCharShape: (_char: string, _fontName: string, size: number) => ({
      // Narrow glyphs so the makeall DF sample stays on two lines in a width-7 box.
      width: size * 0.2,
      toGeometry: () => createShapeGeometry(size * 0.2, size)
    }),
    getNotFoundTextShape: () => undefined
  }

  return new MText(
    {
      text: overrides.text ?? 'A',
      height: textHeight,
      width: overrides.width ?? 100,
      position: overrides.position ?? { x: 0, y: 0, z: 0 },
      attachmentPoint: overrides.attachmentPoint ?? MTextAttachmentPoint.TopLeft,
      collectCharBoxes: true
    },
    style,
    styleManager as any,
    fontManager as any,
    createDefaultColorSettings()
  )
}

function lineMinXs(mtext: THREE.Object3D) {
  const chars: Array<{ char: string; x: number; y: number }> = []
  mtext.traverse(obj => {
    const layout = obj.userData?.layout?.chars as
      | Array<{ char: string; box: THREE.Box3 }>
      | undefined
    if (!layout) return
    for (const c of layout) {
      if (!c.box || !c.char || !c.char.trim()) continue
      chars.push({ char: c.char, x: c.box.min.x, y: c.box.min.y })
    }
  })
  const ys = [...new Set(chars.map(c => +c.y.toFixed(5)))].sort((a, b) => b - a)
  return ys.map(y => {
    const line = chars.filter(c => +c.y.toFixed(5) === y)
    return {
      y,
      minX: Math.min(...line.map(c => c.x)),
      chars: line.map(c => c.char).join('')
    }
  })
}

describe('detectMTextParagraphValuesScalable', () => {
  it('treats \\pi without x as absolute drawing units', () => {
    expect(detectMTextParagraphValuesScalable('\\pi1;Hello\\P\\pi0;World')).toBe(
      false
    )
  })

  it('treats \\px as sticky height-scaled values', () => {
    expect(detectMTextParagraphValuesScalable('\\pxi1;Hello')).toBe(true)
    expect(detectMTextParagraphValuesScalable('\\pi1;A\\P\\pxql;B')).toBe(true)
  })

  it('ignores uppercase \\P paragraph breaks', () => {
    expect(detectMTextParagraphValuesScalable('\\Pextra text')).toBe(false)
  })

  it('does not treat path-like \\p…x fragments as \\px', () => {
    expect(detectMTextParagraphValuesScalable('C:\\prefix\\file\\pi1;A')).toBe(
      false
    )
    expect(detectMTextParagraphValuesScalable('\\proxies\\pi1;A')).toBe(false)
  })
})

describe('MTEXT \\pi indent (makeall DF)', () => {
  it('applies \\pi1 as drawing-unit indent and \\pi0 clears it after \\P', () => {
    const height = 0.33333333333333304
    const text =
      '\\pi1;This is {\\C3;part }of an {\\C3;MTEXT }object.\\P\\pi0;A Tab after: \t An identity symbol: ≡'
    const mtext = createTextFixture({
      text,
      height,
      width: 7
    })
    mtext.syncDraw()
    const lines = lineMinXs(mtext)
    expect(lines.length).toBe(2)
    // AutoCAD: `\pi1` without `x` => 1 drawing unit; `\pi0` clears the next paragraph.
    expect(lines[0].minX).toBeCloseTo(1, 2)
    expect(lines[1].minX).toBeCloseTo(0, 2)
  })

  it('applies \\pxi1 as height-scaled indent', () => {
    const height = 24
    const mtext = createTextFixture({
      text: '\\pxi1;AB\\PCD',
      height,
      width: 100
    })
    mtext.syncDraw()
    const lines = lineMinXs(mtext)
    expect(lines[0].minX).toBeCloseTo(height, 2)
    // Indent persists across `\P` until the next `\p` command.
    expect(lines[1].minX).toBeCloseTo(height, 2)
  })
})
