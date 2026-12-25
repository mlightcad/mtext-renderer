import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'

import { MText } from '../../src/renderer/mtext'
import {
  createDefaultColorSettings,
  MESH_GLYPH_PLACEMENTS_USERDATA,
  MTextAttachmentPoint,
  MTextFlowDirection,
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
    if (!geometry.boundingBox) {
      geometry.computeBoundingBox()
    }
    if (!geometry.boundingBox) return

    child.updateWorldMatrix(true, false)
    childBox.copy(geometry.boundingBox).applyMatrix4(child.matrixWorld)
    box.union(childBox)
  })

  return box
}

function getGeometryPositionMaxAbs(object: THREE.Object3D) {
  let maxAbs = 0

  object.traverse(child => {
    if (!('geometry' in child)) return

    const position = (child.geometry as THREE.BufferGeometry).getAttribute(
      'position'
    )
    if (!position) return

    for (let i = 0; i < position.count; i++) {
      maxAbs = Math.max(
        maxAbs,
        Math.abs(position.getX(i)),
        Math.abs(position.getY(i)),
        Math.abs(position.getZ(i))
      )
    }
  })

  return maxAbs
}

function createTextFixture(
  overrides: Partial<{
    text: string
    height: number
    width: number
    widthFactor: number
    position: { x: number; y: number; z: number }
    rotation: number
    drawingDirection: MTextFlowDirection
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
      width: 10,
      toGeometry: () => createShapeGeometry(10, size)
    }),
    getNotFoundTextShape: () => undefined
  }

  return new MText(
    {
      text: overrides.text ?? 'A',
      height: textHeight,
      width: overrides.width ?? 100,
      widthFactor: overrides.widthFactor,
      position: overrides.position ?? { x: 0, y: 0, z: 0 },
      rotation: overrides.rotation,
      drawingDirection: overrides.drawingDirection,
      attachmentPoint: overrides.attachmentPoint
    },
    style,
    styleManager as any,
    fontManager as any,
    createDefaultColorSettings()
  )
}

describe('MText attachment anchoring', () => {
  it('preserves leading spaces under TopLeft with a finite wrap width', () => {
    // Fake font: every glyph (including space) advances 10. Two leading
    // spaces before "14" must keep the digits 20 units right of the
    // insertion — ink-based LEFT alignment used to cancel that offset.
    const mtext = createTextFixture({
      text: '  14',
      height: 24,
      width: 2856,
      position: { x: 100, y: 200, z: 0 },
      attachmentPoint: MTextAttachmentPoint.TopLeft
    })

    mtext.syncDraw()
    const box = createGeometryBox(mtext)

    expect(box.min.x).toBeCloseTo(120, 4)
    expect(box.max.x).toBeCloseTo(140, 4)
  })

  it('preserves first-line indent under TopLeft with a finite wrap width', () => {
    // `\pxi1` → indent = 1 * height (24). Digits must sit at insertion+indent,
    // not be snapped back to the insertion by LEFT alignment.
    const mtext = createTextFixture({
      text: '\\pxi1;14',
      height: 24,
      width: 2856,
      position: { x: 100, y: 200, z: 0 },
      attachmentPoint: MTextAttachmentPoint.TopLeft
    })

    mtext.syncDraw()
    const box = createGeometryBox(mtext)

    expect(box.min.x).toBeCloseTo(124, 4)
    expect(box.max.x).toBeCloseTo(144, 4)
  })

  it('stacks first-line indent with leading spaces under TopLeft', () => {
    // indent 24 + two spaces (20) → digits start at insertion + 44.
    const mtext = createTextFixture({
      text: '\\pxi1;  14',
      height: 24,
      width: 2856,
      position: { x: 100, y: 200, z: 0 },
      attachmentPoint: MTextAttachmentPoint.TopLeft
    })

    mtext.syncDraw()
    const box = createGeometryBox(mtext)

    expect(box.min.x).toBeCloseTo(144, 4)
    expect(box.max.x).toBeCloseTo(164, 4)
  })

  it('keeps \\pxql across \\P inside a TopCenter defined-width frame', () => {
    const mtext = createTextFixture({
      text: '\\pxql;AA\\PBB',
      height: 24,
      width: 100,
      attachmentPoint: MTextAttachmentPoint.TopCenter
    })

    mtext.syncDraw()
    const box = createGeometryBox(mtext)

    // TopCenter pins the 100-wide frame at [-50, 50]; `\pxql` left-aligns
    // every paragraph inside that frame, including after `\P`.
    expect(box.min.x).toBeCloseTo(-50, 4)
    expect(box.max.x).toBeCloseTo(-30, 4)
  })

  it('centers each line when width is 0 and attachment is MiddleCenter', () => {
    // Fake font: every glyph is 10 wide, so "AA" = 20 and "AAAA" = 40.
    // With width=0 AutoCAD still centers shorter lines over longer ones.
    const mtext = createTextFixture({
      text: 'AA\\PAAAA',
      height: 24,
      width: 0,
      attachmentPoint: MTextAttachmentPoint.MiddleCenter
    })

    mtext.syncDraw()
    const box = createGeometryBox(mtext)

    // Longest line spans [-20, 20] after MiddleCenter anchoring.
    expect(box.min.x).toBeCloseTo(-20, 4)
    expect(box.max.x).toBeCloseTo(20, 4)

    // Regression: left-only layout then center-anchoring put the short line
    // at [-20, 0]. Centered paragraph alignment puts it at [-10, 10].
    const childBoxes: Array<{ minX: number; maxX: number }> = []
    mtext.traverse(child => {
      if (!('geometry' in child)) return
      const geometry = child.geometry as THREE.BufferGeometry
      if (!geometry.boundingBox) {
        geometry.computeBoundingBox()
      }
      if (!geometry.boundingBox) return
      child.updateWorldMatrix(true, false)
      const world = geometry.boundingBox.clone().applyMatrix4(child.matrixWorld)
      childBoxes.push({ minX: world.min.x, maxX: world.max.x })
    })
    expect(
      childBoxes.some(
        child =>
          Math.abs(child.minX - -10) < 1e-3 && Math.abs(child.maxX - 10) < 1e-3
      )
    ).toBe(true)
    expect(
      childBoxes.some(
        child =>
          Math.abs(child.minX - -20) < 1e-3 && Math.abs(child.maxX - 20) < 1e-3
      )
    ).toBe(true)
  })

  it('centers visible glyph geometry instead of line-layout leading', () => {
    const fontScaleFactor = 2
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
      getLineBasicMaterial: vi
        .fn()
        .mockReturnValue(new THREE.LineBasicMaterial())
    }
    const fontManager = {
      getFontScaleFactor: () => fontScaleFactor,
      getFontType: () => 'mesh',
      findAndReplaceFont: (name: string) => name,
      getCharShape: (_char: string, _fontName: string, size: number) => ({
        width: 10,
        toGeometry: () => createShapeGeometry(10, size / fontScaleFactor)
      }),
      getNotFoundTextShape: () => undefined
    }

    const mtext = new MText(
      {
        text: 'A',
        height: textHeight,
        width: 100,
        position: { x: 0, y: 0, z: 0 },
        attachmentPoint: MTextAttachmentPoint.MiddleCenter
      },
      style,
      styleManager as any,
      fontManager as any,
      createDefaultColorSettings()
    )

    mtext.syncDraw()
    const box = createGeometryBox(mtext)

    expect(mtext.box.min.x).toBeCloseTo(-50, 4)
    expect(mtext.box.max.x).toBeCloseTo(50, 4)
    expect(mtext.box.min.y).toBeCloseTo(-12, 4)
    expect(mtext.box.max.y).toBeCloseTo(12, 4)
    expect(box.min.y).toBeCloseTo(-12, 4)
    expect(box.max.y).toBeCloseTo(12, 4)
  })

  it('centers a flat glyph stroke on the insertion point under MiddleCenter', () => {
    // GDT straightness (`{\Fgdt;u}`) is one horizontal stroke at half the cap
    // height. Its zero-height ink must not fall back to the layout height,
    // which lifted the stroke by half a line inside FCF frames (handle 1E2C).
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
      getLineBasicMaterial: vi
        .fn()
        .mockReturnValue(new THREE.LineBasicMaterial())
    }
    const fontManager = {
      getFontScaleFactor: () => 1,
      getFontType: () => 'mesh',
      findAndReplaceFont: (name: string) => name,
      getCharShape: (_char: string, _fontName: string, size: number) => ({
        width: 10,
        toGeometry: () => {
          const geometry = new THREE.BufferGeometry()
          geometry.setAttribute(
            'position',
            new THREE.Float32BufferAttribute(
              [0, size / 2, 0, 10, size / 2, 0, 5, size / 2, 0],
              3
            )
          )
          return geometry
        }
      }),
      getNotFoundTextShape: () => undefined
    }

    const mtext = new MText(
      {
        text: 'u',
        height: textHeight,
        width: 0,
        position: { x: 0, y: 0, z: 0 },
        attachmentPoint: MTextAttachmentPoint.MiddleCenter
      },
      style,
      styleManager as any,
      fontManager as any,
      createDefaultColorSettings()
    )

    mtext.syncDraw()
    const box = createGeometryBox(mtext)

    expect(box.isEmpty()).toBe(false)
    expect(box.min.y).toBeCloseTo(0, 4)
    expect(box.max.y).toBeCloseTo(0, 4)
  })

  it.each([
    [MTextAttachmentPoint.TopLeft, 0, 100, -24, 0],
    [MTextAttachmentPoint.TopCenter, -50, 50, -24, 0],
    [MTextAttachmentPoint.TopRight, -100, 0, -24, 0],
    [MTextAttachmentPoint.MiddleLeft, 0, 100, -12, 12],
    [MTextAttachmentPoint.MiddleCenter, -50, 50, -12, 12],
    [MTextAttachmentPoint.MiddleRight, -100, 0, -12, 12],
    [MTextAttachmentPoint.BottomLeft, 0, 100, 0, 24],
    [MTextAttachmentPoint.BottomCenter, -50, 50, 0, 24],
    [MTextAttachmentPoint.BottomRight, -100, 0, 0, 24],
    [MTextAttachmentPoint.BaselineLeft, 0, 100, 0, 24],
    [MTextAttachmentPoint.BaselineCenter, -50, 50, 0, 24],
    [MTextAttachmentPoint.BaselineRight, -100, 0, 0, 24]
  ])(
    'anchors attachment point %i to the insertion point',
    (attachmentPoint, minX, maxX, minY, maxY) => {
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
        getLineBasicMaterial: vi
          .fn()
          .mockReturnValue(new THREE.LineBasicMaterial())
      }
      const fontManager = {
        getFontScaleFactor: () => 1,
        getFontType: () => 'mesh',
        findAndReplaceFont: (name: string) => name,
        getCharShape: (_char: string, _fontName: string, size: number) => ({
          width: 10,
          toGeometry: () => createShapeGeometry(10, size)
        }),
        getNotFoundTextShape: () => undefined
      }

      const mtext = new MText(
        {
          text: 'A',
          height: textHeight,
          width: 100,
          position: { x: 0, y: 0, z: 0 },
          attachmentPoint
        },
        style,
        styleManager as any,
        fontManager as any,
        createDefaultColorSettings()
      )

      mtext.syncDraw()

      expect(mtext.box.min.x).toBeCloseTo(minX, 4)
      expect(mtext.box.max.x).toBeCloseTo(maxX, 4)
      expect(mtext.box.min.y).toBeCloseTo(minY, 4)
      expect(mtext.box.max.y).toBeCloseTo(maxY, 4)
    }
  )

  it('keeps char-box layout aligned with anchored geometry', () => {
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
      getLineBasicMaterial: vi
        .fn()
        .mockReturnValue(new THREE.LineBasicMaterial())
    }
    const fontManager = {
      getFontScaleFactor: () => 1,
      getFontType: () => 'mesh',
      findAndReplaceFont: (name: string) => name,
      getCharShape: (_char: string, _fontName: string, size: number) => ({
        width: 10,
        toGeometry: () => createShapeGeometry(10, size)
      }),
      getNotFoundTextShape: () => undefined
    }

    const mtext = new MText(
      {
        text: 'A',
        height: textHeight,
        width: 100,
        position: { x: 0, y: 0, z: 0 },
        attachmentPoint: MTextAttachmentPoint.MiddleCenter
      },
      style,
      styleManager as any,
      fontManager as any,
      createDefaultColorSettings()
    )

    mtext.syncDraw()
    const geometryBox = createGeometryBox(mtext)
    const layout = mtext.createLayoutData()

    expect(layout.chars).toHaveLength(1)
    expect(layout.chars[0].box.min.x).toBeCloseTo(geometryBox.min.x, 6)
    expect(layout.chars[0].box.max.x).toBeCloseTo(geometryBox.max.x, 6)
    expect(layout.chars[0].box.min.y).toBeCloseTo(geometryBox.min.y, 6)
    expect(layout.chars[0].box.max.y).toBeCloseTo(geometryBox.max.y, 6)
  })

  it('re-pins left attachment to ink when width 0 and paragraph center shifts left of pen', () => {
    // Default TopLeft alignment is left, but `\pqc` still centers each line in
    // the width-0 column (negative X). Logical advance must not win here —
    // otherwise the centered block hangs left of the insertion point.
    const mtext = createTextFixture({
      text: '\\pqc;AA\\PAAAA',
      height: 24,
      width: 0,
      attachmentPoint: MTextAttachmentPoint.TopLeft
    })

    mtext.syncDraw()
    const box = createGeometryBox(mtext)

    expect(box.min.x).toBeCloseTo(0, 4)
    expect(box.max.x).toBeCloseTo(40, 4)
  })

  it.each([Number.POSITIVE_INFINITY, 0])(
    'keeps baseline-left insertion at the logical pen origin for side-bearing glyphs (width=%s)',
    width => {
      const textHeight = 12
      const sideBearing = 3
      const position = { x: 38425192.41436505, y: 4069213.352858167, z: 0 }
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
        getLineBasicMaterial: vi
          .fn()
          .mockReturnValue(new THREE.LineBasicMaterial())
      }
      const fontManager = {
        getFontScaleFactor: () => 1,
        getFontType: () => 'mesh',
        findAndReplaceFont: (name: string) => name,
        getCharShape: (_char: string, _fontName: string, size: number) => ({
          width: 10,
          toGeometry: () => createOffsetShapeGeometry(10, size, sideBearing)
        }),
        getNotFoundTextShape: () => undefined
      }

      const mtext = new MText(
        {
          text: 'A',
          height: textHeight,
          width,
          position,
          drawingDirection: MTextFlowDirection.BOTTOM_TO_TOP,
          attachmentPoint: MTextAttachmentPoint.BaselineLeft
        },
        style,
        styleManager as any,
        fontManager as any,
        createDefaultColorSettings()
      )

      mtext.syncDraw()

      const renderRoot = mtext.children[0]
      const geometryBox = createGeometryBox(renderRoot)
      expect(renderRoot.position.x).toBeCloseTo(position.x, 6)
      expect(renderRoot.position.y).toBeCloseTo(position.y, 6)
      // Ink starts at the side bearing; insertion stays at the pen origin.
      // Width 0 (editor / DXF no-wrap) must match Infinity (AcDbText draw).
      expect(geometryBox.min.x).toBeCloseTo(position.x + sideBearing, 6)
    }
  )

  it('applies insertion on the render root so glyph world positions include it', () => {
    const position = { x: 38425192.41436505, y: 4069213.352858167, z: 0 }
    const mtext = createTextFixture({
      text: 'ABC',
      height: 12,
      width: Number.POSITIVE_INFINITY,
      position,
      attachmentPoint: MTextAttachmentPoint.BaselineLeft
    })

    mtext.syncDraw()

    const renderRoot = mtext.children[0]
    expect(renderRoot).toBeDefined()

    const worldPoint = new THREE.Vector3()
    renderRoot.updateWorldMatrix(true, true)
    renderRoot.getWorldPosition(worldPoint)
    expect(worldPoint.x).toBeCloseTo(position.x, 3)
    expect(worldPoint.y).toBeCloseTo(position.y, 3)

    const geometryBox = createGeometryBox(renderRoot)
    expect(geometryBox.min.x).toBeGreaterThan(position.x - 100)
    expect(geometryBox.max.x).toBeLessThan(position.x + 100)
  })

  it('keeps glyph geometry local when anchoring text at large drawing coordinates', () => {
    const position = { x: 38425192.41436505, y: 4069213.352858167, z: 0 }
    const mtext = createTextFixture({
      text: '1501采区2号水仓',
      height: 13.60447212599999,
      width: Number.POSITIVE_INFINITY,
      widthFactor: 0.9,
      position,
      rotation: 2.519494460842435,
      drawingDirection: MTextFlowDirection.BOTTOM_TO_TOP,
      attachmentPoint: MTextAttachmentPoint.BaselineLeft
    })

    mtext.syncDraw()

    expect(getGeometryPositionMaxAbs(mtext)).toBeLessThan(100)
    expect(mtext.box.min.x).toBeGreaterThan(position.x - 100)
    expect(mtext.box.max.x).toBeLessThan(position.x + 100)
    expect(mtext.box.min.y).toBeGreaterThan(position.y - 100)
    expect(mtext.box.max.y).toBeLessThan(position.y + 100)
  })

  it('TopLeft anchors against mesh placements when setFromObject only sees lower SHX ink', () => {
    // Regression for handle 81E966: SimSun mesh glyphs lived in placement
    // userdata while a later missing `\fYouYuan` fell back to hztxt SHX line
    // geometry. setFromObject then reported only the lower half, and TopLeft
    // pinned that subset — shifting the whole block up by ~½ height.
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
      getLineBasicMaterial: vi
        .fn()
        .mockReturnValue(new THREE.LineBasicMaterial())
    }
    const fontManager = {
      getFontScaleFactor: () => 1,
      getFontType: () => 'mesh',
      findAndReplaceFont: (name: string) => name,
      getCharShape: (_char: string, _fontName: string, size: number) => ({
        width: 10,
        toGeometry: () => createShapeGeometry(10, size)
      }),
      getNotFoundTextShape: () => undefined
    }

    const mtext = new MText(
      {
        text: 'A',
        height: textHeight,
        width: 100,
        position: { x: 0, y: 0, z: 0 },
        attachmentPoint: MTextAttachmentPoint.TopLeft
      },
      style,
      styleManager as any,
      fontManager as any,
      createDefaultColorSettings()
    )

    mtext.syncDraw()
    const renderRoot = mtext.children[0] as THREE.Object3D
    expect(renderRoot).toBeDefined()

    // Replace drawn content with: lower-half SHX-like mesh + upper-half mesh
    // placement (invisible to setFromObject) — the pre-fix failure mode.
    const upperGeom = createShapeGeometry(10, textHeight)
    const lowerGeom = createShapeGeometry(10, textHeight)
    lowerGeom.translate(0, -textHeight * 2, 0)

    const survivors: THREE.Object3D[] = []
    renderRoot.traverse(child => {
      if (child !== renderRoot) survivors.push(child)
    })
    for (const child of survivors) {
      child.removeFromParent()
    }

    const lowerMesh = new THREE.Mesh(lowerGeom, new THREE.MeshBasicMaterial())
    renderRoot.add(lowerMesh)

    const placementOwner = new THREE.Object3D()
    const matrix = new THREE.Matrix4().makeTranslation(0, -textHeight, 0)
    placementOwner.userData[MESH_GLYPH_PLACEMENTS_USERDATA] = [
      {
        geometry: upperGeom,
        matrixElements: new Float32Array(matrix.elements)
      }
    ]
    renderRoot.add(placementOwner)
    ;(mtext as any).anchorLayout(
      renderRoot,
      {
        text: 'A',
        height: textHeight,
        width: 100,
        position: { x: 0, y: 0, z: 0 },
        attachmentPoint: MTextAttachmentPoint.TopLeft
      },
      textHeight * 2
    )

    // createGeometryBox only sees Mesh geometry (the lower SHX stand-in). With
    // the fix it must stay at [-48,-24]; the old bug translated it up by +24.
    const box = createGeometryBox(renderRoot)
    expect(box.min.y).toBeCloseTo(-2 * textHeight, 1)
    expect(box.max.y).toBeCloseTo(-textHeight, 1)

    const placements = placementOwner.userData[
      MESH_GLYPH_PLACEMENTS_USERDATA
    ] as Array<{ matrixElements: Float32Array }>
    const placed = new THREE.Matrix4().fromArray(placements[0].matrixElements)
    const origin = new THREE.Vector3().setFromMatrixPosition(placed)
    // Upper placement top was at y=0; TopLeft must not shift it above insertion.
    expect(origin.y).toBeCloseTo(-textHeight, 1)
  })
})
