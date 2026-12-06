import {
  Point,
  ShxFont as ShxFontInternal,
  ShxShape
} from '@mlightcad/shx-parser'
import { describe, expect, it } from 'vitest'

import { FontData } from '../../src/font/font'
import { FontFactory } from '../../src/font/fontFactory'
import { ShxFont } from '../../src/font/shxFont'
import { shxPenAdvanceStrategy } from '../../src/font/shxLayoutAdvance'

const FONT_BASE = 'https://cdn.jsdelivr.net/gh/mlightcad/cad-data@main/fonts/'

async function loadAehalf(): Promise<ShxFont> {
  const response = await fetch(FONT_BASE + 'aehalf.shx')
  if (!response.ok) throw new Error('Failed to fetch aehalf.shx')
  const fontData: FontData = {
    name: 'aehalf',
    type: 'shx',
    data: await response.arrayBuffer(),
    alias: ['aehalf']
  }
  return FontFactory.instance.createFont(fontData) as ShxFont
}

function expectedAdvance(shape: ShxShape, cellWidth: number): number {
  return shxPenAdvanceStrategy.resolve(shape, cellWidth)
}

describe('aehalf punctuation spacing in renderer', () => {
  it(
    'uses SHX pen advance for quote and tilde with moderate ink gaps',
    async () => {
      const font = await loadAehalf()
      const size = 30
      const cellWidth = font.getFontMetrics(size).cellWidth
      const rawFont = new ShxFontInternal(font.data)
      const codes = ['t'.charCodeAt(0), 34, 50, 48, 126, 50]

      const shapes = codes.map(code => font.getCodeShape(code, size)!)
      for (const shape of shapes) {
        expect(shape).toBeDefined()
      }

      for (const code of [34, 126]) {
        const shape = font.getCodeShape(code, size)!
        const raw = rawFont.getCharShape(code, size)!
        expect(shape.width).toBeCloseTo(expectedAdvance(raw, cellWidth))
      }
      rawFont.release()

      let cursor = 0
      const placed = shapes.map(shape => {
        const placedShape = shape.offset(new Point(cursor, 0))
        cursor += shape.width
        return placedShape
      })

      for (let i = 1; i < placed.length; i++) {
        const gap = placed[i].shape.bbox.minX - placed[i - 1].shape.bbox.maxX
        expect(gap).toBeGreaterThan(0)
        expect(gap).toBeLessThan(cellWidth)
      }
    },
    120_000
  )

  it(
    'uses SHX pen advance for each digit in 2180',
    async () => {
      const font = await loadAehalf()
      const size = 30
      const cellWidth = font.getFontMetrics(size).cellWidth
      const rawFont = new ShxFontInternal(font.data)

      for (const ch of '2180') {
        const shape = font.getCharShape(ch, size)!
        const raw = rawFont.getCharShape(ch.charCodeAt(0), size)!
        expect(shape.width).toBeCloseTo(expectedAdvance(raw, cellWidth))
      }
      rawFont.release()

      const placed = font.generateShapes('2180', size)
      expect(placed).toHaveLength(4)
      for (let i = 1; i < placed.length; i++) {
        const gap = placed[i].shape.bbox.minX - placed[i - 1].shape.bbox.maxX
        expect(gap).toBeLessThan(cellWidth)
      }
    },
    120_000
  )

  it(
    'maps aehalf glyphs using font metrics for advance and vertical placement',
    async () => {
      const font = await loadAehalf()
      const size = 30
      const metrics = font.getFontMetrics(size)
      const rawFont = new ShxFontInternal(font.data)

      for (const ch of [';', ':', '(', ')', ',', '.']) {
        const shape = font.getCharShape(ch, size)!
        const raw = rawFont.getCharShape(ch.charCodeAt(0), size)!
        expect(shape.width).toBeCloseTo(expectedAdvance(raw, metrics.cellWidth))
      }

      const letterA = font.getCharShape('A', size)!
      expect(letterA.shape.bbox.minY).toBeCloseTo(0, 0)
      expect(letterA.shape.bbox.maxY).toBeCloseTo(metrics.capHeight, 0)

      const quote = font.getCharShape('"', size)!
      const rawQuote = rawFont.getCharShape(34, size)!
      expect(quote.shape.bbox.minY).toBeCloseTo(rawQuote.bbox.minY, 0)

      for (const ch of 'gjpq') {
        const shape = font.getCharShape(ch, size)!
        expect(shape.shape.bbox.minY).toBeLessThanOrEqual(0)
      }

      const semicolon = font.getCharShape(';', size)!
      const placedA = font
        .getCharShape('A', size)!
        .offset(new Point(semicolon.width, 0))
      const gap = placedA.shape.bbox.minX - semicolon.shape.bbox.maxX
      expect(gap).toBeGreaterThan(0)
      expect(gap).toBeLessThan(metrics.cellWidth)
      rawFont.release()
    },
    120_000
  )

  it(
    'keeps a positive gap after semicolon, colon, and digit one',
    async () => {
      const font = await loadAehalf()
      const size = 30
      const cellWidth = font.getFontMetrics(size).cellWidth

      for (const [left, right] of [
        [';', 'E'],
        [':', 'D'],
        ['1', '0'],
      ] as const) {
        const leftShape = font.getCharShape(left, size)!
        const rightShape = font.getCharShape(right, size)!
        const placedRight = rightShape.offset(new Point(leftShape.width, 0))
        const gap = placedRight.shape.bbox.minX - leftShape.shape.bbox.maxX
        expect(gap).toBeGreaterThan(0)
        expect(gap).toBeLessThan(cellWidth)
      }
    },
    120_000
  )

  it(
    'does not overlap comma and the following letter in Aa,Bb',
    async () => {
      const font = await loadAehalf()
      const size = 30
      const placed = font.generateShapes('Aa,Bb', size)
      expect(placed).toHaveLength(5)

      const comma = placed[2]
      const letterB = placed[3]
      const gap = letterB.shape.bbox.minX - comma.shape.bbox.maxX
      expect(gap).toBeGreaterThan(0)
    },
    120_000
  )
})
