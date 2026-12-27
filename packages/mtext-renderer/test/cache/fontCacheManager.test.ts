import 'fake-indexeddb/auto'

import { openDB } from 'idb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FontCacheManager } from '../../src/cache/fontCacheManager'
import { DB_STORES } from '../../src/cache/schema'
import type { FontData } from '../../src/font'

const DATABASE_NAME = 'mlightcad'

function makeFont(name: string, overrides: Partial<FontData> = {}): FontData {
  const data = overrides.data ?? new ArrayBuffer(16)
  return {
    name,
    alias: overrides.alias ?? [name],
    type: overrides.type ?? 'shx',
    encoding: overrides.encoding,
    data
  }
}

describe('FontCacheManager metadata store', () => {
  beforeEach(async () => {
    await FontCacheManager.instance.destroy()
  })

  afterEach(async () => {
    await FontCacheManager.instance.destroy()
  })

  it('keeps fonts and fontMeta in sync on set, delete, and clear', async () => {
    const cache = FontCacheManager.instance
    await cache.set(
      'romans',
      makeFont('romans', { alias: ['romans', 'Romans'] })
    )
    await cache.set(
      'simkai',
      makeFont('simkai', {
        type: 'mesh',
        data: new ArrayBuffer(32),
        alias: ['simkai', '楷体']
      })
    )

    expect(await cache.getAllMeta()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'romans',
          alias: ['romans', 'Romans'],
          type: 'shx',
          byteLength: 16
        }),
        expect.objectContaining({
          name: 'simkai',
          alias: ['simkai', '楷体'],
          type: 'mesh',
          byteLength: 32
        })
      ])
    )

    await cache.delete('romans')
    expect(await cache.get('romans')).toBeUndefined()
    expect(await cache.getMeta('romans')).toBeUndefined()
    expect((await cache.getAllMeta()).map(m => m.name)).toEqual(['simkai'])

    await cache.clear()
    expect(await cache.getAll()).toEqual([])
    expect(await cache.getAllMeta()).toEqual([])
  })

  it('finds fonts by alias without requiring a primary-name hit first', async () => {
    const cache = FontCacheManager.instance
    await cache.set(
      'simkai',
      makeFont('simkai', {
        type: 'mesh',
        alias: ['simkai', '楷体']
      })
    )

    const found = await cache.find('楷体')
    expect(found?.name).toBe('simkai')
    expect(found?.data).toBeInstanceOf(ArrayBuffer)
  })

  it('reports storage stats from metadata byteLength', async () => {
    const cache = FontCacheManager.instance
    await cache.set('a', makeFont('a', { data: new ArrayBuffer(10) }))
    await cache.set(
      'b',
      makeFont('b', { type: 'mesh', data: new ArrayBuffer(20) })
    )

    await expect(cache.getStorageStats()).resolves.toEqual({
      fontCount: 2,
      totalBytes: 30,
      fonts: expect.arrayContaining([
        { name: 'a', type: 'shx', bytes: 10 },
        { name: 'b', type: 'mesh', bytes: 20 }
      ])
    })
  })

  it('updateAliases returns false when aliases are unchanged and writes when they change', async () => {
    const cache = FontCacheManager.instance
    await cache.set(
      'noto-sans-kr',
      makeFont('noto-sans-kr', {
        type: 'mesh',
        alias: ['noto-sans-kr', 'malgun']
      })
    )

    const db = await (
      cache as unknown as {
        getDatabase: () => Promise<{
          transaction: (...args: unknown[]) => unknown
        }>
      }
    ).getDatabase()
    const transactionSpy = vi.spyOn(db, 'transaction')
    const readwriteFontsCalls = () =>
      transactionSpy.mock.calls.filter(call => {
        const stores = call[0]
        const mode = call[1]
        const includesFonts =
          stores === DB_STORES.fonts ||
          (Array.isArray(stores) && stores.includes(DB_STORES.fonts))
        return includesFonts && mode === 'readwrite'
      })

    await expect(
      cache.updateAliases('noto-sans-kr', ['noto-sans-kr', 'malgun'])
    ).resolves.toBe(false)
    expect(readwriteFontsCalls()).toHaveLength(0)

    await expect(
      cache.updateAliases('noto-sans-kr', [
        'noto-sans-kr',
        'malgun',
        'Malgun Gothic'
      ])
    ).resolves.toBe(true)
    expect(readwriteFontsCalls().length).toBeGreaterThan(0)

    expect(await cache.getMeta('noto-sans-kr')).toEqual(
      expect.objectContaining({
        alias: ['noto-sans-kr', 'malgun', 'Malgun Gothic'],
        byteLength: 16
      })
    )
    expect((await cache.get('noto-sans-kr'))?.alias).toEqual([
      'noto-sans-kr',
      'malgun',
      'Malgun Gothic'
    ])
  })

  it('getAllMeta heals missing and orphan metadata rows', async () => {
    const cache = FontCacheManager.instance
    await cache.set('kept', makeFont('kept', { data: new ArrayBuffer(8) }))
    await cache.set('orphan-binary', makeFont('orphan-binary'))

    const db = await (
      cache as unknown as {
        getDatabase: () => Promise<{
          delete: (store: string, key: string) => Promise<void>
          put: (store: string, value: unknown) => Promise<string>
        }>
      }
    ).getDatabase()
    // Drop meta for one font and invent an orphan meta row.
    await db.delete(DB_STORES.fontMeta, 'orphan-binary')
    await db.put(DB_STORES.fontMeta, {
      name: 'ghost',
      alias: ['ghost'],
      type: 'shx',
      byteLength: 99
    })

    const metas = await cache.getAllMeta()
    const names = metas.map(m => m.name).sort()
    expect(names).toEqual(['kept', 'orphan-binary'])
    expect(metas.find(m => m.name === 'orphan-binary')?.byteLength).toBe(16)
    expect(await cache.getMeta('ghost')).toBeUndefined()
  })

  it('updateAliases keeps binary aliases when healing missing meta', async () => {
    const cache = FontCacheManager.instance
    await cache.set(
      'custom',
      makeFont('custom', { alias: ['custom', 'UploadedAlias'] })
    )

    const db = await (
      cache as unknown as {
        getDatabase: () => Promise<{
          delete: (store: string, key: string) => Promise<void>
        }>
      }
    ).getDatabase()
    await db.delete(DB_STORES.fontMeta, 'custom')

    await expect(
      cache.updateAliases('custom', ['custom', 'CatalogName'])
    ).resolves.toBe(true)

    expect(await cache.getMeta('custom')).toEqual(
      expect.objectContaining({
        alias: expect.arrayContaining([
          'custom',
          'UploadedAlias',
          'CatalogName'
        ])
      })
    )
    expect((await cache.get('custom'))?.alias).toEqual(
      expect.arrayContaining(['custom', 'UploadedAlias', 'CatalogName'])
    )
  })

  it('upgrades from v2 without reading binaries, then backfills meta on demand', async () => {
    // Seed a v2 database that only has the fonts store.
    const v2 = await openDB(DATABASE_NAME, 2, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(DB_STORES.fonts)) {
          db.createObjectStore(DB_STORES.fonts, { keyPath: 'name' })
        }
      }
    })
    for (let i = 0; i < 8; i++) {
      await v2.put(
        DB_STORES.fonts,
        makeFont(`legacy-${i}`, {
          alias: [`legacy-${i}`, `OldFace-${i}`],
          data: new ArrayBuffer(24 + i)
        })
      )
    }
    v2.close()

    const cache = FontCacheManager.instance
    const db = await (
      cache as unknown as {
        getDatabase: () => Promise<{
          getAll: (store: string) => Promise<unknown[]>
        }>
      }
    ).getDatabase()
    // Schema upgrade only creates an empty fontMeta store.
    expect(await db.getAll(DB_STORES.fontMeta)).toEqual([])

    const yieldSpy = vi.spyOn(
      FontCacheManager as unknown as {
        yieldToEventLoop: () => Promise<void>
      },
      'yieldToEventLoop'
    )

    const metas = await cache.getAllMeta()
    expect(metas).toHaveLength(8)
    expect(yieldSpy.mock.calls.length).toBeGreaterThanOrEqual(8)
    expect(metas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'legacy-0',
          alias: ['legacy-0', 'OldFace-0'],
          type: 'shx',
          byteLength: 24
        }),
        expect.objectContaining({
          name: 'legacy-7',
          byteLength: 31
        })
      ])
    )
    expect((await cache.get('legacy-0'))?.data).toBeInstanceOf(ArrayBuffer)
    yieldSpy.mockRestore()
  })
})
