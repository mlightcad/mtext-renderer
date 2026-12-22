import { MTextColor } from '@mlightcad/mtext-parser'
import * as THREE from 'three'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FontData } from '../../src/font/font'
import { FontFactory } from '../../src/font/fontFactory'
import { FontManager } from '../../src/font/fontManager'
import { MeshFont } from '../../src/font/meshFont'
import { MText } from '../../src/renderer/mtext'
import { MTextLayoutCache } from '../../src/renderer/mtextLayoutCache'
import {
  ColorSettings,
  createDefaultColorSettings,
  MTEXT_BACKGROUND_RENDER_ORDER,
  MTEXT_BACKGROUND_USERDATA,
  MTextAttachmentPoint,
  MTextData,
  MTextFlowDirection,
  TextStyle
} from '../../src/renderer/types'
import { WebWorkerRenderer } from '../../src/worker/webWorkerRenderer'
import { loadBenchmarkFontBuffer } from '../perf/helpers/loadBenchmarkFont'

const HEIGHT = 5
const FIELD_GRAY = 0xc0c0c0

const styleManager = {
  unsupportedTextStyles: {},
  getMeshBasicMaterial: vi.fn(
    (settings: ColorSettings) =>
      new THREE.MeshBasicMaterial({ color: settings.color.rgbValue ?? 0 })
  ),
  getLineBasicMaterial: vi.fn(() => new THREE.LineBasicMaterial())
}

async function loadAigdt(): Promise<void> {
  const fontData: FontData = {
    name: 'aigdt',
    type: 'mesh',
    data: await loadBenchmarkFontBuffer('AIGDT.ttf'),
    alias: ['aigdt']
  }
  const font = FontFactory.instance.createFont(fontData) as MeshFont
  font.names.add('aigdt')
  ;(
    FontManager.instance as unknown as { loadedFontMap: Map<string, unknown> }
  ).loadedFontMap.set('aigdt', font)
}

function textStyle(fixedTextHeight = 0): TextStyle {
  return {
    name: 'Standard',
    standardFlag: 0,
    fixedTextHeight,
    widthFactor: 1,
    obliqueAngle: 0,
    textGenerationFlag: 0,
    lastHeight: HEIGHT,
    font: 'aigdt',
    bigFont: ''
  }
}

/** TEXT/ATTRIB-style payload, as AcDbText draws it. */
function textData(text: string, extra: Partial<MTextData> = {}): MTextData {
  return {
    text,
    height: HEIGHT,
    width: Infinity,
    position: { x: 100, y: 200, z: 0 },
    drawingDirection: MTextFlowDirection.BOTTOM_TO_TOP,
    attachmentPoint: MTextAttachmentPoint.BaselineLeft,
    collectCharBoxes: false,
    ...extra
  }
}

function draw(data: MTextData, style: TextStyle = textStyle()): MText {
  const mtext = new MText(
    data,
    style,
    styleManager as never,
    FontManager.instance,
    createDefaultColorSettings()
  )
  mtext.syncDraw()
  mtext.updateMatrixWorld(true)
  return mtext
}

function renderRoot(mtext: MText): THREE.Object3D {
  return mtext.children[0]!
}

function isBackground(object: THREE.Object3D): boolean {
  return object.userData?.[MTEXT_BACKGROUND_USERDATA] === true
}

/** Root-local AABB of the glyph leaves (everything except the fill). */
function inkBox(root: THREE.Object3D): THREE.Box3 {
  const box = new THREE.Box3()
  for (const child of root.children) {
    if (!isBackground(child)) box.expandByObject(child)
  }
  return box.applyMatrix4(root.matrixWorld.clone().invert())
}

function localBox(mesh: THREE.Mesh): THREE.Box3 {
  mesh.geometry.computeBoundingBox()
  return mesh.geometry.boundingBox!.clone()
}

beforeEach(async () => {
  FontManager.instance.release()
  FontManager.instance.enableFontCache = false
  MTextLayoutCache.clear()
  styleManager.getMeshBasicMaterial.mockClear()
  await loadAigdt()
})

afterEach(() => {
  FontManager.instance.release()
  FontManager.instance.enableFontCache = false
  MTextLayoutCache.clear()
})

describe('MTextData.background', () => {
  it('adds no fill when background is omitted', () => {
    const mtext = draw(textData('abc'))
    expect(renderRoot(mtext).children.some(isBackground)).toBe(false)
    mtext.dispose()
  })

  it('draws the fill first, behind the ink and around the line box', () => {
    const mtext = draw(textData('abc', { background: { color: FIELD_GRAY } }))
    const root = renderRoot(mtext)
    const fill = root.children[0] as THREE.Mesh
    expect(isBackground(fill)).toBe(true)
    expect(root.children.slice(1).some(isBackground)).toBe(false)
    expect(fill.renderOrder).toBe(MTEXT_BACKGROUND_RENDER_ORDER)
    expect(
      root.children
        .slice(1)
        .every(child => child.renderOrder > fill.renderOrder)
    ).toBe(true)
    expect(fill.geometry.userData.isDecoration).toBe(true)
    expect((fill.userData.mtextColor as MTextColor).rgbValue).toBe(FIELD_GRAY)
    expect((fill.material as THREE.MeshBasicMaterial).color.getHex()).toBe(
      FIELD_GRAY
    )

    const ink = inkBox(root)
    const box = localBox(fill)
    const margin = HEIGHT / 16
    expect(box.min.x).toBeCloseTo(ink.min.x - margin, 5)
    expect(box.max.x).toBeCloseTo(ink.max.x + margin, 5)
    // BaselineLeft puts the baseline at local y = 0.
    expect(box.min.y).toBeLessThanOrEqual(
      Math.min(ink.min.y, -HEIGHT / 3) + 1e-6
    )
    expect(box.max.y).toBeGreaterThanOrEqual(
      Math.max(ink.max.y, (HEIGHT * 4) / 3) - 1e-6
    )
    mtext.dispose()
  })

  it('keeps the fill out of the MText box', () => {
    const plain = draw(textData('abc'))
    const shaded = draw(textData('abc', { background: { color: FIELD_GRAY } }))
    expect(shaded.box.min.x).toBeCloseTo(plain.box.min.x, 6)
    expect(shaded.box.max.x).toBeCloseTo(plain.box.max.x, 6)
    expect(shaded.box.min.y).toBeCloseTo(plain.box.min.y, 6)
    expect(shaded.box.max.y).toBeCloseTo(plain.box.max.y, 6)
    plain.dispose()
    shaded.dispose()
  })

  it('falls back to the style height when the entity height is 0', () => {
    const mtext = draw(
      textData('abc', { height: 0, background: { color: FIELD_GRAY } }),
      textStyle(HEIGHT)
    )
    const root = renderRoot(mtext)
    const fill = root.children[0] as THREE.Mesh
    expect(isBackground(fill)).toBe(true)
    const ink = inkBox(root)
    const box = localBox(fill)
    expect(box.min.x).toBeCloseTo(ink.min.x - HEIGHT / 16, 5)
    expect(box.max.y).toBeGreaterThanOrEqual((HEIGHT * 4) / 3 - 1e-6)
    mtext.dispose()
  })

  it('skips the fill when there is no ink', () => {
    const mtext = draw(textData('   ', { background: { color: FIELD_GRAY } }))
    const root = renderRoot(mtext)
    expect(root?.children.some(isBackground) ?? false).toBe(false)
    mtext.dispose()
  })

  it('keeps the fill first on layout cache hits', () => {
    const data = textData('abc', { background: { color: FIELD_GRAY } })
    // The cache keeps a layout once its key repeats; the third draw is a hit.
    draw(data).dispose()
    draw(data).dispose()
    const before = MTextLayoutCache.getStats().hits
    const mtext = draw(data)
    expect(MTextLayoutCache.getStats().hits).toBe(before + 1)
    const root = renderRoot(mtext)
    expect(isBackground(root.children[0]!)).toBe(true)
    expect(root.children[0]!.renderOrder).toBe(MTEXT_BACKGROUND_RENDER_ORDER)
    expect(root.children.filter(isBackground)).toHaveLength(1)
    mtext.dispose()
  })
})

describe('WebWorkerRenderer background reconstruct', () => {
  it('restores the fill flag and decoration geometry', () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0])
    const renderer = new WebWorkerRenderer({ poolSize: 0 })
    const object = renderer.reconstructMText(
      {
        type: 'MText',
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        box: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 0 } },
        children: [
          {
            type: 'mesh',
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 1, y: 1, z: 1 },
            geometry: {
              attributes: {
                position: {
                  arrayBuffer: positions.buffer,
                  byteOffset: 0,
                  length: positions.length,
                  itemSize: 3,
                  normalized: false
                }
              },
              index: null
            },
            material: {
              type: 'MeshBasicMaterial',
              color: FIELD_GRAY,
              transparent: false,
              opacity: 1,
              mtextColor: { rgbValue: FIELD_GRAY }
            },
            background: true
          }
        ]
      },
      createDefaultColorSettings()
    )
    const fill = object.children[0] as THREE.Mesh
    expect(isBackground(fill)).toBe(true)
    expect(fill.renderOrder).toBe(MTEXT_BACKGROUND_RENDER_ORDER)
    expect(fill.geometry.userData.isDecoration).toBe(true)
    expect((fill.userData.mtextColor as MTextColor).rgbValue).toBe(FIELD_GRAY)
  })
})
