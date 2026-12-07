import { describe, expect, it } from 'vitest'

import { FontCacheManager } from '../../src/cache/fontCacheManager'
import { DB_STORES, dbSchema, slicesDbSchema } from '../../src/cache/schema'

describe('FontCacheManager.sliceKey', () => {
  it('builds keys as fontName:buildId:index', () => {
    expect(FontCacheManager.sliceKey('simsun', '2026-12-01', 3)).toBe(
      'simsun:2026-12-01:3'
    )
    expect(FontCacheManager.sliceKey('arial', 'b', 0)).toBe('arial:b:0')
  })

  it('keeps shorter face names from matching longer ones as string prefixes', () => {
    const arial = FontCacheManager.sliceKey('arial', 'a', 0)
    const arialuni = FontCacheManager.sliceKey('arialuni', 'a', 0)
    expect(arialuni.startsWith(`${'arial'}:`)).toBe(false)
    expect(arial.startsWith(`${'arial'}:`)).toBe(true)
  })
})

describe('font cache schema', () => {
  it('keeps the shared fonts DB at version 2', () => {
    expect(dbSchema[dbSchema.length - 1].version).toBe(2)
    expect(dbSchema[dbSchema.length - 1].stores.map(s => s.name)).toEqual([
      DB_STORES.fonts
    ])
  })

  it('puts glyph slices in a separately versioned store', () => {
    expect(DB_STORES.fontSlices).toBe('fontSlices')
    expect(slicesDbSchema[slicesDbSchema.length - 1].version).toBe(1)
    expect(slicesDbSchema[0].stores[0].indexes?.[0].name).toBe('fontName')
  })
})
