import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import { MTextProcessor } from '../../src/renderer/mtextProcessor'
import {
  createDefaultColorSettings,
  MTextFlowDirection,
  type TextStyle
} from '../../src/renderer/types'

function makeProcessor(textStyle: TextStyle) {
  const findAndReplaceFont = vi.fn((name: string) =>
    name.replace(/\.shx$/i, '').toLowerCase()
  )
  const processor = new MTextProcessor(
    textStyle,
    createDefaultColorSettings(),
    {
      unsupportedTextStyles: {},
      getMeshBasicMaterial: vi
        .fn()
        .mockReturnValue(new THREE.MeshBasicMaterial()),
      getLineBasicMaterial: vi
        .fn()
        .mockReturnValue(new THREE.LineBasicMaterial())
    } as never,
    {
      getFontScaleFactor: () => 1,
      getFontType: () => 'shx',
      inferFontTypeFromName: () => 'shx',
      findAndReplaceFont,
      getCharShape: () => undefined,
      getNotFoundTextShape: () => undefined
    } as never,
    {
      fontSize: 3.5,
      widthFactor: textStyle.widthFactor,
      lineSpaceFactor: 1,
      horizontalAlignment: 1,
      maxWidth: 0,
      flowDirection: MTextFlowDirection.LEFT_TO_RIGHT,
      byBlockColor: 0xffffff,
      byLayerColor: 0xffffff,
      removeFontExtension: true
    }
  )
  return { processor, findAndReplaceFont }
}

describe('inline \\f that restates the style primary font', () => {
  const textStyle: TextStyle = {
    name: 'HZ',
    standardFlag: 0,
    fixedTextHeight: 0,
    widthFactor: 0.7,
    obliqueAngle: 0,
    textGenerationFlag: 0,
    lastHeight: 3.5,
    font: 'txt',
    bigFont: 'hztxt'
  }

  it('keeps the style big font when \\f names the style primary', () => {
    const { processor } = makeProcessor(textStyle)
    ;(processor as any).applyFontFaceChange({
      family: 'txt',
      style: 'Regular',
      weight: 400
    })
    // undefined => resolveCharShape falls through to textStyle.bigFont
    expect((processor as any)._currentContext.bigFont).toBeUndefined()
  })

  it('clears the style big font for a different single-face \\f', () => {
    const { processor } = makeProcessor(textStyle)
    ;(processor as any).applyFontFaceChange({
      family: 'SJQY',
      style: 'Regular',
      weight: 400
    })
    expect((processor as any)._currentContext.bigFont).toBe('')
  })

  it('matches the style primary after find-and-replace (.shx)', () => {
    const { processor } = makeProcessor(textStyle)
    ;(processor as any).applyFontFaceChange({
      family: 'txt.shx',
      style: 'Regular',
      weight: 400
    })
    expect((processor as any)._currentContext.bigFont).toBeUndefined()
  })
})
