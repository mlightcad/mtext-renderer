import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'

import { MText } from '../../src/renderer/mtext'
import {
  createDefaultColorSettings,
  MTextAttachmentPoint,
  MTextData,
  MTextFlowDirection,
  TextStyle
} from '../../src/renderer/types'

/** Glyph advance (pen step) — the logical frame is [0, 10] per character. */
const GLYPH_ADVANCE = 10
/** Left side bearing: ink starts at x=1, ends at x=8 (right bearing = 2). */
const INK_LEFT = 1
const INK_WIDTH = 7
const INK_RIGHT = INK_LEFT + INK_WIDTH
const INK_CENTER = (INK_LEFT + INK_RIGHT) / 2
const TEXT_HEIGHT = 24
const MOCK_DESCENT = 4

function createOffsetShapeGeometry(
  width: number,
  height: number,
  offsetX = 0,
  offsetY = 0
) {
  const shape = new THREE.Shape()
  shape.moveTo(offsetX, offsetY)
  shape.lineTo(offsetX + width, offsetY)
  shape.lineTo(offsetX + width, offsetY + height)
  shape.lineTo(offsetX, offsetY + height)
  shape.lineTo(offsetX, offsetY)
  return new THREE.ShapeGeometry(shape)
}

function createGeometryBox(object: THREE.Object3D) {
  const box = new THREE.Box3()
  const childBox = new THREE.Box3()

  object.updateWorldMatrix(true, true)
  object.traverse(child => {
    if (!('geometry' in child)) return

    const geometry = child.geometry as THREE.BufferGeometry
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    if (!geometry.boundingBox) return

    child.updateWorldMatrix(true, false)
    childBox.copy(geometry.boundingBox).applyMatrix4(child.matrixWorld)
    box.union(childBox)
  })

  return box
}

function createMText(overrides: Partial<MTextData> = {}) {
  const style: TextStyle = {
    name: 'default',
    standardFlag: 0,
    fixedTextHeight: 0,
    widthFactor: 1,
    obliqueAngle: 0,
    textGenerationFlag: 0,
    lastHeight: TEXT_HEIGHT,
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
    getFontVerticalMetrics: (_name: string, size: number) => ({
      ascent: size,
      descent: MOCK_DESCENT
    }),
    getCharShape: (char: string, _fontName: string, size: number) => {
      if (char === ' ') {
        return {
          width: GLYPH_ADVANCE,
          toGeometry: () => createOffsetShapeGeometry(0, 0)
        }
      }
      if (char === 'g') {
        return {
          width: GLYPH_ADVANCE,
          toGeometry: () =>
            createOffsetShapeGeometry(
              INK_WIDTH,
              size + MOCK_DESCENT,
              INK_LEFT,
              -MOCK_DESCENT
            )
        }
      }
      return {
        width: GLYPH_ADVANCE,
        toGeometry: () => createOffsetShapeGeometry(INK_WIDTH, size, INK_LEFT)
      }
    },
    getNotFoundTextShape: () => undefined
  }

  return new MText(
    {
      text: 'A',
      height: TEXT_HEIGHT,
      width: Number.POSITIVE_INFINITY,
      position: { x: 0, y: 0, z: 0 },
      drawingDirection: MTextFlowDirection.BOTTOM_TO_TOP,
      attachmentPoint: MTextAttachmentPoint.MiddleCenter,
      ...overrides
    },
    style,
    styleManager as never,
    fontManager as never,
    createDefaultColorSettings()
  )
}

describe('AutoCAD TEXT justification box', () => {
  it('centers Middle TEXT on the unslanted justification-box midpoint', () => {
    const mtext = createMText({
      attachmentPoint: MTextAttachmentPoint.BaselineMid
    })
    mtext.syncDraw()

    const box = createGeometryBox(mtext)
    expect(box.isEmpty()).toBe(false)
    expect((box.min.x + box.max.x) / 2).toBeCloseTo(0, 6)
    expect((box.min.y + box.max.y) / 2).toBeCloseTo(0, 6)
  })

  it('centers Center / MC TEXT on the same justification-box midpoint', () => {
    for (const attachmentPoint of [
      MTextAttachmentPoint.BaselineCenter,
      MTextAttachmentPoint.MiddleCenter
    ]) {
      const mtext = createMText({
        textJustification: true,
        attachmentPoint
      })
      mtext.syncDraw()

      const box = createGeometryBox(mtext)
      expect((box.min.x + box.max.x) / 2).toBeCloseTo(0, 6)
    }
  })

  it('pins Right TEXT to the justification-box right edge', () => {
    const mtext = createMText({
      textJustification: true,
      attachmentPoint: MTextAttachmentPoint.BaselineRight
    })
    mtext.syncDraw()

    const box = createGeometryBox(mtext)
    expect(box.max.x).toBeCloseTo(0, 6)
    expect(box.min.x).toBeCloseTo(INK_LEFT - INK_RIGHT, 6)
  })

  it('includes trailing spaces in the TEXT justification box', () => {
    const mtext = createMText({
      text: 'A ',
      textJustification: true,
      attachmentPoint: MTextAttachmentPoint.BaselineCenter
    })
    mtext.syncDraw()

    const box = createGeometryBox(mtext)
    // Glyph ink [1, 8] plus blank cell [10, 20] → box [1, 20], midpoint 10.5.
    expect((box.min.x + box.max.x) / 2).toBeCloseTo(INK_CENTER - 10.5, 6)
  })

  it('centers TEXT Middle vertically on the box including descenders', () => {
    const mtext = createMText({
      text: 'g',
      attachmentPoint: MTextAttachmentPoint.BaselineMid
    })
    mtext.syncDraw()

    const box = createGeometryBox(mtext)
    expect((box.min.y + box.max.y) / 2).toBeCloseTo(0, 6)
    expect(box.min.y).toBeLessThan(0)
  })

  it('places TEXT MC vertically at half the text height', () => {
    const mtext = createMText({
      textJustification: true,
      attachmentPoint: MTextAttachmentPoint.MiddleCenter
    })
    mtext.syncDraw()

    const box = createGeometryBox(mtext)
    expect(box.min.y).toBeCloseTo(-TEXT_HEIGHT / 2, 6)
    expect(box.max.y).toBeCloseTo(TEXT_HEIGHT / 2, 6)
  })

  it('places TEXT Bottom on the font descent', () => {
    const mtext = createMText({
      textJustification: true,
      attachmentPoint: MTextAttachmentPoint.BottomLeft
    })
    mtext.syncDraw()

    const box = createGeometryBox(mtext)
    expect(box.min.y).toBeCloseTo(MOCK_DESCENT, 6)
  })

  it('justifies Top / MC / Bottom TEXT against the baseline for LEFT_TO_RIGHT flow', () => {
    const top = createMText({
      drawingDirection: MTextFlowDirection.LEFT_TO_RIGHT,
      textJustification: true,
      attachmentPoint: MTextAttachmentPoint.TopLeft
    })
    top.syncDraw()
    const topBox = createGeometryBox(top)
    expect(topBox.max.y).toBeCloseTo(0, 6)
    expect(topBox.min.y).toBeCloseTo(-TEXT_HEIGHT, 6)

    const middle = createMText({
      drawingDirection: MTextFlowDirection.LEFT_TO_RIGHT,
      textJustification: true,
      attachmentPoint: MTextAttachmentPoint.MiddleCenter
    })
    middle.syncDraw()
    const middleBox = createGeometryBox(middle)
    expect(middleBox.min.y).toBeCloseTo(-TEXT_HEIGHT / 2, 6)
    expect(middleBox.max.y).toBeCloseTo(TEXT_HEIGHT / 2, 6)

    const bottom = createMText({
      drawingDirection: MTextFlowDirection.LEFT_TO_RIGHT,
      textJustification: true,
      attachmentPoint: MTextAttachmentPoint.BottomLeft
    })
    bottom.syncDraw()
    const bottomBox = createGeometryBox(bottom)
    expect(bottomBox.min.y).toBeCloseTo(MOCK_DESCENT, 6)
  })

  it('keeps TEXT justification when the wrap width is 0', () => {
    const centered = createMText({
      width: 0,
      textJustification: true,
      attachmentPoint: MTextAttachmentPoint.BaselineCenter
    })
    centered.syncDraw()
    const centeredBox = createGeometryBox(centered)
    expect((centeredBox.min.x + centeredBox.max.x) / 2).toBeCloseTo(0, 6)

    const right = createMText({
      width: 0,
      textJustification: true,
      attachmentPoint: MTextAttachmentPoint.BaselineRight
    })
    right.syncDraw()
    const rightBox = createGeometryBox(right)
    expect(rightBox.max.x).toBeCloseTo(0, 6)
    expect(rightBox.min.x).toBeCloseTo(INK_LEFT - INK_RIGHT, 6)

    const middle = createMText({
      width: 0,
      attachmentPoint: MTextAttachmentPoint.BaselineMid
    })
    middle.syncDraw()
    const middleBox = createGeometryBox(middle)
    expect((middleBox.min.x + middleBox.max.x) / 2).toBeCloseTo(0, 6)
    expect((middleBox.min.y + middleBox.max.y) / 2).toBeCloseTo(0, 6)
  })

  it('leaves ordinary unbounded MiddleCenter MTEXT on the advance frame', () => {
    const mtext = createMText()
    mtext.syncDraw()

    const box = createGeometryBox(mtext)
    const logicalCenter = INK_CENTER - GLYPH_ADVANCE / 2
    expect((box.min.x + box.max.x) / 2).toBeCloseTo(logicalCenter, 6)
  })

  it('keeps the attachment slot through structured-clone worker serialization', () => {
    const data: MTextData = {
      text: 'A',
      height: TEXT_HEIGHT,
      width: Number.POSITIVE_INFINITY,
      position: { x: 0, y: 0, z: 0 },
      attachmentPoint: MTextAttachmentPoint.BaselineMid,
      textJustification: true
    }
    expect(structuredClone(data).attachmentPoint).toBe(
      MTextAttachmentPoint.BaselineMid
    )
    expect(structuredClone(data).textJustification).toBe(true)
  })
})
