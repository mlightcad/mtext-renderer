import * as THREE from 'three'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FontData } from '../../src/font/font'
import { FontFactory } from '../../src/font/fontFactory'
import { FontManager } from '../../src/font/fontManager'
import { MeshFont } from '../../src/font/meshFont'
import { MText } from '../../src/renderer/mtext'
import { createDefaultColorSettings, TextStyle } from '../../src/renderer/types'
import { loadBenchmarkFontBuffer } from '../perf/helpers/loadBenchmarkFont'

const styleManager = {
  unsupportedTextStyles: {},
  getMeshBasicMaterial: vi.fn().mockReturnValue(new THREE.MeshBasicMaterial()),
  getLineBasicMaterial: vi.fn().mockReturnValue(new THREE.LineBasicMaterial())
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

function textStyle(): TextStyle {
  return {
    name: 'Standard',
    standardFlag: 0,
    fixedTextHeight: 5,
    widthFactor: 1,
    obliqueAngle: 0,
    textGenerationFlag: 0,
    lastHeight: 5,
    font: 'aigdt',
    bigFont: ''
  }
}

/** Collects decoration segments as `[minX, maxX]` intervals, sorted by `minX`. */
function collectSegments(mtext: MText): Array<[number, number]> {
  mtext.updateMatrixWorld(true)
  const segments: Array<[number, number]> = []
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  mtext.traverse(node => {
    if (!(node instanceof THREE.LineSegments)) return
    const position = node.geometry.getAttribute('position')
    const index = node.geometry.getIndex()
    const count = index ? index.count : position.count
    for (let i = 0; i + 1 < count; i += 2) {
      const i0 = index ? index.getX(i) : i
      const i1 = index ? index.getX(i + 1) : i + 1
      a.fromBufferAttribute(position, i0).applyMatrix4(node.matrixWorld)
      b.fromBufferAttribute(position, i1).applyMatrix4(node.matrixWorld)
      segments.push([Math.min(a.x, b.x), Math.max(a.x, b.x)])
    }
  })
  return segments.sort((s, t) => s[0] - t[0])
}

afterEach(() => {
  FontManager.instance.release()
  FontManager.instance.enableFontCache = false
})

describe('text decorations across blanks', () => {
  it.each([
    ['underline', '\\Lnn nn  nn'],
    ['overline', '\\Onn nn  nn'],
    ['strike-through', '\\Knn nn  nn']
  ])(
    'draws %s continuously through spaces',
    async (_name, text) => {
      FontManager.instance.release()
      FontManager.instance.enableFontCache = false
      await loadAigdt()

      const mtext = new MText(
        {
          text,
          height: 5,
          width: 10_000,
          collectCharBoxes: false,
          meshGlyphOutputMode: 'placement'
        },
        textStyle(),
        styleManager as never,
        FontManager.instance,
        createDefaultColorSettings()
      )
      mtext.syncDraw()

      const segments = collectSegments(mtext)
      expect(segments.length).toBeGreaterThan(0)
      let coveredUntil = segments[0]![0]
      for (const [minX, maxX] of segments) {
        expect(minX).toBeLessThanOrEqual(coveredUntil + 1e-4)
        coveredUntil = Math.max(coveredUntil, maxX)
      }
      mtext.dispose()
    },
    120_000
  )
})
