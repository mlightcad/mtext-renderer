import { type IDBPDatabase, openDB } from 'idb'

import { getFileNameWithoutExtension } from '../common'
import { FontData } from '../font'
import { getSourceByteLength } from '../memory/estimateGeometryBytes'
import type { IndexedDbFontCacheStats } from '../memory/types'
import { DB_STORES, DbFontCacheSchema, dbSchema, FontCacheMeta } from './schema'

/**
 * A simple font cache interface that provides map-like operations for font data.
 *
 * Font binaries live in the `fonts` store. A parallel `fontMeta` store holds
 * only names, aliases, type, encoding, and byte length so catalog / alias /
 * stats paths never load every cached font into the JS heap.
 *
 * Schema upgrades only create `fontMeta`. Existing rows are backfilled after
 * open, one font at a time with an event-loop yield between each, so a large
 * cache does not freeze the tab during versionchange.
 */
export class FontCacheManager {
  private static readonly DATABASE_NAME = 'mlightcad'
  private static readonly DATABASE_VERSION =
    dbSchema[dbSchema.length - 1].version
  private static _instance: FontCacheManager | undefined
  private db: IDBPDatabase<DbFontCacheSchema> | undefined
  private isClosing: boolean = false
  /** Shared in-flight meta backfill / heal. */
  private metaBackfillPromise: Promise<void> | undefined

  private constructor() {
    // Close IndexedDB on page leave. Prefer pagehide over unload — Chrome
    // deprecates unload via Permissions-Policy and logs a violation.
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', event => {
        if (!event.persisted) {
          this.close()
        }
      })
    }
  }

  /**
   * Returns the singleton instance of the FontCacheManager
   */
  public static get instance(): FontCacheManager {
    if (!FontCacheManager._instance) {
      FontCacheManager._instance = new FontCacheManager()
    }
    return FontCacheManager._instance
  }

  /**
   * Sets a font in the cache (binary + metadata in one transaction).
   * @param fileName The font file name (key)
   * @param fontData The font data to store
   */
  public async set(fileName: string, fontData: FontData): Promise<void> {
    const db = await this.getDatabase()
    const record = { ...fontData, name: fileName }
    const tx = db.transaction(
      [DB_STORES.fonts, DB_STORES.fontMeta],
      'readwrite'
    )
    await Promise.all([
      tx.objectStore(DB_STORES.fonts).put(record),
      tx.objectStore(DB_STORES.fontMeta).put(this.toMeta(record)),
      tx.done
    ])
  }

  /**
   * Gets a font from the cache
   * @param fileName The font file name (key)
   * @returns The font data if found, undefined otherwise
   */
  public async get(fileName: string): Promise<FontData | undefined> {
    const db = await this.getDatabase()
    return await db.get(DB_STORES.fonts, fileName)
  }

  /**
   * Gets metadata for a single cached font without loading its binary.
   */
  public async getMeta(fileName: string): Promise<FontCacheMeta | undefined> {
    const db = await this.getDatabase()
    return await db.get(DB_STORES.fontMeta, fileName)
  }

  /**
   * Finds a font in the cache by primary name or alias.
   * Font names may include or omit a file extension (e.g. `romans` or `romans.shx`).
   * Alias lookups scan metadata only; the binary is loaded for the match.
   * @param fontName The font name or alias to look up
   * @returns The font data if found, undefined otherwise
   */
  public async find(fontName: string): Promise<FontData | undefined> {
    const normalized = getFileNameWithoutExtension(fontName).toLowerCase()
    const direct = await this.get(normalized)
    if (direct) {
      return direct
    }

    const allMeta = await this.getAllMeta()
    const match = allMeta.find(
      font =>
        font.name === normalized ||
        font.alias?.some(alias => alias.toLowerCase() === normalized)
    )
    if (!match) {
      return undefined
    }
    return this.get(match.name)
  }

  /**
   * Deletes a font from the cache (binary + metadata).
   * @param fileName The font file name (key)
   */
  public async delete(fileName: string): Promise<void> {
    const db = await this.getDatabase()
    const tx = db.transaction(
      [DB_STORES.fonts, DB_STORES.fontMeta],
      'readwrite'
    )
    await Promise.all([
      tx.objectStore(DB_STORES.fonts).delete(fileName),
      tx.objectStore(DB_STORES.fontMeta).delete(fileName),
      tx.done
    ])
  }

  /**
   * Gets all fonts from the cache (includes binary payloads).
   * Prefer {@link getAllMeta} when only names / aliases / sizes are needed.
   * @returns An array of all font data in the cache
   */
  public async getAll(): Promise<FontData[]> {
    const db = await this.getDatabase()
    return await db.getAll(DB_STORES.fonts)
  }

  /**
   * Gets metadata for every cached font without loading binary payloads.
   * Waits for any in-flight meta backfill so alias / catalog views are complete.
   */
  public async getAllMeta(): Promise<FontCacheMeta[]> {
    const db = await this.getDatabase()
    await this.ensureMetaBackfill(db)
    return await db.getAll(DB_STORES.fontMeta)
  }

  /**
   * Updates alias list for a cached font. Reads metadata first so unchanged
   * aliases never touch the binary store.
   * @returns True when aliases were written, false when unchanged or missing
   */
  public async updateAliases(
    fileName: string,
    alias: readonly string[]
  ): Promise<boolean> {
    const db = await this.getDatabase()
    const meta = await db.get(DB_STORES.fontMeta, fileName)
    const previous = meta?.alias ?? []
    const nextAlias = [...alias]
    if (
      meta &&
      nextAlias.length === previous.length &&
      nextAlias.every(name => previous.includes(name))
    ) {
      return false
    }

    const fontData = await db.get(DB_STORES.fonts, fileName)
    if (!fontData) {
      if (meta) {
        await db.delete(DB_STORES.fontMeta, fileName)
      }
      return false
    }

    // Missing meta (interrupted upgrade / partial write): keep aliases already
    // stored on the binary and heal fontMeta in the same write.
    const effectiveAlias = meta
      ? nextAlias
      : [...new Set([...(fontData.alias ?? []), ...nextAlias])]

    const updated: FontData = { ...fontData, alias: effectiveAlias }
    const tx = db.transaction(
      [DB_STORES.fonts, DB_STORES.fontMeta],
      'readwrite'
    )
    await Promise.all([
      tx.objectStore(DB_STORES.fonts).put(updated),
      tx.objectStore(DB_STORES.fontMeta).put(this.toMeta(updated)),
      tx.done
    ])
    return true
  }

  /**
   * Estimates IndexedDB font-blob storage size from metadata only.
   */
  public async getStorageStats(): Promise<IndexedDbFontCacheStats> {
    const all = await this.getAllMeta()
    const fonts = all.map(font => ({
      name: font.name,
      type: font.type,
      bytes: font.byteLength
    }))
    const totalBytes = fonts.reduce((sum, font) => sum + font.bytes, 0)
    return {
      fontCount: fonts.length,
      totalBytes,
      fonts
    }
  }

  /**
   * Clears all fonts from the cache (binary + metadata).
   */
  public async clear(): Promise<void> {
    const db = await this.getDatabase()
    const tx = db.transaction(
      [DB_STORES.fonts, DB_STORES.fontMeta],
      'readwrite'
    )
    await Promise.all([
      tx.objectStore(DB_STORES.fonts).clear(),
      tx.objectStore(DB_STORES.fontMeta).clear(),
      tx.done
    ])
  }

  /**
   * Checks if a font exists in the cache without loading its binary.
   * @param fileName The font file name (key)
   */
  public async has(fileName: string): Promise<boolean> {
    const db = await this.getDatabase()
    return (await db.getKey(DB_STORES.fonts, fileName)) !== undefined
  }

  /**
   * Closes the database connection and cleans up resources.
   * After calling this, any further operations will require reopening the database.
   */
  public close(): void {
    if (this.isClosing) return
    this.isClosing = true

    try {
      if (this.db) {
        this.db.close()
        this.db = undefined
      }
      this.metaBackfillPromise = undefined
    } finally {
      this.isClosing = false
    }
  }

  /**
   * Destroys the database instance and deletes all data.
   * Use with caution as this operation cannot be undone.
   */
  public async destroy(): Promise<void> {
    this.close()
    await indexedDB.deleteDatabase(FontCacheManager.DATABASE_NAME)
    FontCacheManager._instance = undefined
  }

  // Private methods for database management
  private async getDatabase(): Promise<IDBPDatabase<DbFontCacheSchema>> {
    if (this.isClosing) {
      throw new Error('Cannot perform operation while database is closing')
    }

    if (this.db) {
      return this.db
    }

    this.db = await openDB<DbFontCacheSchema>(
      FontCacheManager.DATABASE_NAME,
      FontCacheManager.DATABASE_VERSION,
      {
        upgrade: (db, oldVersion, newVersion) =>
          this.handleUpgrade(db, oldVersion, newVersion),
        blocked() {
          console.warn(
            'Database upgrade blocked - please close other tabs using the application'
          )
        },
        blocking() {
          console.warn('Database blocking newer version - closing connection')
          FontCacheManager.instance.close()
        }
      }
    )

    return this.db
  }

  /**
   * Applies schema versions greater than oldVersion. Data migration for
   * fontMeta is intentionally deferred to {@link ensureMetaBackfill} so the
   * versionchange transaction stays cheap.
   */
  private handleUpgrade(
    db: IDBPDatabase<DbFontCacheSchema>,
    oldVersion: number,
    newVersion: number | null
  ): void {
    const upgrades = dbSchema.filter(
      schema =>
        schema.version > oldVersion &&
        (!newVersion || schema.version <= newVersion)
    )

    for (const upgrade of upgrades) {
      this.applySchemaVersion(db, upgrade)
    }
  }

  /**
   * Applies a single schema version's changes to the database
   */
  private applySchemaVersion(
    db: IDBPDatabase<DbFontCacheSchema>,
    schema: (typeof dbSchema)[0]
  ): void {
    for (const store of schema.stores) {
      if (!db.objectStoreNames.contains(store.name)) {
        db.createObjectStore(store.name, { keyPath: store.keyPath })
      }
    }
  }

  /**
   * Ensures fontMeta matches fonts. Concurrent callers share one run.
   */
  private ensureMetaBackfill(
    db: IDBPDatabase<DbFontCacheSchema>
  ): Promise<void> {
    if (!this.metaBackfillPromise) {
      const run = this.healMetaStore(db).finally(() => {
        if (this.metaBackfillPromise === run) {
          this.metaBackfillPromise = undefined
        }
      })
      this.metaBackfillPromise = run
    }
    return this.metaBackfillPromise
  }

  /**
   * Heals drift between fonts and fontMeta (v2→v3 upgrade, partial write).
   *
   * Missing meta rows are filled one font at a time. Each binary is released
   * before the next read, and the event loop is yielded so the tab can paint.
   */
  private async healMetaStore(
    db: IDBPDatabase<DbFontCacheSchema>
  ): Promise<void> {
    const [fontKeys, metaKeys] = await Promise.all([
      db.getAllKeys(DB_STORES.fonts),
      db.getAllKeys(DB_STORES.fontMeta)
    ])
    const fontKeySet = new Set(fontKeys.map(String))
    const metaKeySet = new Set(metaKeys.map(String))

    const missingMeta = [...fontKeySet].filter(key => !metaKeySet.has(key))
    const orphanMeta = [...metaKeySet].filter(key => !fontKeySet.has(key))
    if (missingMeta.length === 0 && orphanMeta.length === 0) {
      return
    }

    // Orphan meta rows are tiny — clear them in one shot.
    if (orphanMeta.length > 0) {
      const tx = db.transaction(DB_STORES.fontMeta, 'readwrite')
      await Promise.all([
        ...orphanMeta.map(key => tx.store.delete(key)),
        tx.done
      ])
    }

    for (const key of missingMeta) {
      if (this.isClosing || this.db !== db) {
        return
      }
      const font = await db.get(DB_STORES.fonts, key)
      if (font) {
        await db.put(DB_STORES.fontMeta, this.toMeta(font))
      }
      // Let the renderer paint / handle input between large binary reads.
      await FontCacheManager.yieldToEventLoop()
    }
  }

  private static yieldToEventLoop(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 0))
  }

  private toMeta(fontData: FontData): FontCacheMeta {
    return {
      name: fontData.name,
      alias: fontData.alias ?? [],
      type: fontData.type,
      encoding: fontData.encoding,
      byteLength: getSourceByteLength(fontData.data)
    }
  }
}
