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

/** Glyph advance (pen step) — the logical frame is [0, 10]. */
const GLYPH_ADVANCE = 10
/** Left side bearing: ink starts at x=1, ends at x=8 (right bearing = 2). */
const INK_LEFT = 1
const INK_WIDTH = 7

function createOffsetShapeGeometry(width: number, height: number, offsetX = 0) {
  const shape = new THREE.Shape()
  shape.moveTo(offsetX, 0)
  shape.lineTo(offsetX + width, 0)
  shape.lineTo(offsetX + width, height)
  shape.lineTo(offsetX, height)
  shape.lineTo(offsetX, 0)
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
  const textHeight = 24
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
      width: GLYPH_ADVANCE,
      toGeometry: () => createOffsetShapeGeometry(INK_WIDTH, size, INK_LEFT)
    }),
    getNotFoundTextShape: () => undefined
  }

  return new MText(
    {
      text: 'A',
      height: textHeight,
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

describe('DXF 72=4 (Middle) single-line TEXT ink centering', () => {
  it('centers the ink midpoint on the alignment point for unbounded Middle TEXT', () => {
    const mtext = createMText({
      attachmentPoint: MTextAttachmentPoint.BaselineMid
    })
    mtext.syncDraw()

    const box = createGeometryBox(mtext)
    expect(box.isEmpty()).toBe(false)
    expect((box.min.x + box.max.x) / 2).toBeCloseTo(0, 6)
  })

  it('leaves ordinary unbounded MiddleCenter MTEXT on the advance frame', () => {
    // Control: MTEXT attachment 5 must keep the logical-advance-box centering.
    const mtext = createMText()
    mtext.syncDraw()

    const box = createGeometryBox(mtext)
    const logicalCenter = INK_LEFT + INK_WIDTH / 2 - GLYPH_ADVANCE / 2
    expect((box.min.x + box.max.x) / 2).toBeCloseTo(logicalCenter, 6)
  })

  it('keeps the attachment slot through structured-clone worker serialization', () => {
    const data: MTextData = {
      text: 'A',
      height: 24,
      width: Number.POSITIVE_INFINITY,
      position: { x: 0, y: 0, z: 0 },
      attachmentPoint: MTextAttachmentPoint.BaselineMid
    }
    expect(structuredClone(data).attachmentPoint).toBe(
      MTextAttachmentPoint.BaselineMid
    )
  })
})
