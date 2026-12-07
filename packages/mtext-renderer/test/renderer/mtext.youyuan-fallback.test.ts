import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import { MTextProcessor } from '../../src/renderer/mtextProcessor'
import {
  createDefaultColorSettings,
  MTextFlowDirection,
  TextStyle
} from '../../src/renderer/types'

describe('inline \\fYouYuan with style Big Font', () => {
  it('asks FontManager for a mesh replacement instead of the style Big Font SHX hint', () => {
    const findAndReplaceFont = vi.fn((name: string) => name.toLowerCase())
    const textStyle: TextStyle = {
      name: 'HZ',
      standardFlag: 0,
      fixedTextHeight: 0,
      widthFactor: 0.8,
      obliqueAngle: 0,
      textGenerationFlag: 0,
      lastHeight: 9.244922,
      font: 'txt',
      bigFont: 'hztxt'
    }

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
      } as any,
      {
        getFontScaleFactor: () => 1,
        getFontType: () => 'mesh',
        inferFontTypeFromName: () => undefined,
        findAndReplaceFont,
        getCharShape: () => undefined,
        getNotFoundTextShape: () => undefined
      } as any,
      {
        fontSize: 9.244922,
        widthFactor: 0.8,
        lineSpaceFactor: 1,
        horizontalAlignment: 1,
        maxWidth: 511,
        flowDirection: MTextFlowDirection.BY_STYLE,
        byBlockColor: 0xffffff,
        byLayerColor: 0xffffff,
        removeFontExtension: true
      }
    )

    findAndReplaceFont.mockClear()
    ;(processor as any).changeFont('YouYuan')

    expect(findAndReplaceFont).toHaveBeenCalledWith('YouYuan', {
      preferredType: 'mesh',
      hasBigFont: false
    })
    expect((processor as any).currentFont).toBe('youyuan')
  })

  it('keeps the Big Font SHX hint for extension-stripped SHX face names', () => {
    const findAndReplaceFont = vi.fn((name: string) => name.toLowerCase())
    const textStyle: TextStyle = {
      name: 'HZ',
      standardFlag: 0,
      fixedTextHeight: 0,
      widthFactor: 1,
      obliqueAngle: 0,
      textGenerationFlag: 0,
      lastHeight: 10,
      font: 'txt',
      bigFont: 'hztxt'
    }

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
      } as any,
      {
        getFontScaleFactor: () => 1,
        getFontType: () => 'shx',
        inferFontTypeFromName: () => 'shx',
        findAndReplaceFont,
        getCharShape: () => undefined,
        getNotFoundTextShape: () => undefined
      } as any,
      {
        fontSize: 10,
        widthFactor: 1,
        lineSpaceFactor: 1,
        horizontalAlignment: 1,
        maxWidth: 0,
        flowDirection: MTextFlowDirection.LEFT_TO_RIGHT,
        byBlockColor: 0xffffff,
        byLayerColor: 0xffffff,
        removeFontExtension: true
      }
    )

    findAndReplaceFont.mockClear()
    ;(processor as any).changeFont('txt8.shx')

    expect(findAndReplaceFont).toHaveBeenCalledWith('txt8', {
      preferredType: 'shx',
      hasBigFont: true
    })
  })
})
