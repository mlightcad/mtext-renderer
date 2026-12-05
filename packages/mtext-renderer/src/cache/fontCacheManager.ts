import { type IDBPDatabase, openDB } from 'idb'

import { getFileNameWithoutExtension } from '../common'
import { FontData } from '../font'
import { getSourceByteLength } from '../memory/estimateGeometryBytes'
import type { IndexedDbFontCacheStats } from '../memory/types'
import {
  CachedFontSlice,
  DB_STORES,
  DbFontCacheSchema,
  dbSchema
} from './schema'

/**
 * A simple font cache interface that provides map-like operations for font data
 */
export class FontCacheManager {
  private static readonly DATABASE_NAME = 'mlightcad'
  private static readonly DATABASE_VERSION =
    dbSchema[dbSchema.length - 1].version
  private static _instance: FontCacheManager | undefined
  private db: IDBPDatabase<DbFontCacheSchema> | undefined
  private isClosing: boolean = false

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
   * Sets a font in the cache
   * @param fileName The font file name (key)
   * @param fontData The font data to store
   */
  public async set(fileName: string, fontData: FontData): Promise<void> {
    const db = await this.getDatabase()
    await db.put(DB_STORES.fonts, { ...fontData, name: fileName })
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
   * Finds a font in the cache by primary name or alias.
   * Font names may include or omit a file extension (e.g. `romans` or `romans.shx`).
   * @param fontName The font name or alias to look up
   * @returns The font data if found, undefined otherwise
   */
  public async find(fontName: string): Promise<FontData | undefined> {
    const normalized = getFileNameWithoutExtension(fontName).toLowerCase()
    const direct = await this.get(normalized)
    if (direct) {
      return direct
    }

    const all = await this.getAll()
    return all.find(
      font =>
        font.name === normalized ||
        font.alias?.some(alias => alias.toLowerCase() === normalized)
    )
  }

  /**
   * Deletes a font from the cache
   * @param fileName The font file name (key)
   */
  public async delete(fileName: string): Promise<void> {
    const db = await this.getDatabase()
    await db.delete(DB_STORES.fonts, fileName)
  }

  /**
   * Reads a cached manifest (`index` -1) or glyph slice of a sliced face.
   * @param key - Key built by {@link sliceKey}
   * @returns The cached payload, or undefined when absent
   */
  public async getSlice(key: string): Promise<ArrayBuffer | undefined> {
    const db = await this.getDatabase()
    const record = await db.get(DB_STORES.fontSlices, key)
    return record?.data
  }

  /**
   * Stores a downloaded manifest or glyph slice of a sliced face.
   * @param record - Payload plus its face / build / slice identity
   */
  public async setSlice(record: CachedFontSlice): Promise<void> {
    const db = await this.getDatabase()
    await db.put(DB_STORES.fontSlices, record)
  }

  /**
   * Drops every cached manifest and slice of a face, e.g. after its build id
   * changed or the face must be evicted.
   * @param fontName - Face name (file stem, lower case)
   */
  public async deleteFontSlices(fontName: string): Promise<void> {
    const db = await this.getDatabase()
    const keys = await db.getAllKeys(DB_STORES.fontSlices)
    for (const key of keys) {
      if (String(key).startsWith(`${fontName}:`)) {
        await db.delete(DB_STORES.fontSlices, key)
      }
    }
  }

  /**
   * Builds the IndexedDB key of a sliced-face payload.
   */
  public static sliceKey(
    fontName: string,
    buildId: string,
    index: number
  ): string {
    return `${fontName}:${buildId}:${index}`
  }

  /**
   * Gets all fonts from the cache
   * @returns An array of all font data in the cache
   */
  public async getAll(): Promise<FontData[]> {
    const db = await this.getDatabase()
    return await db.getAll(DB_STORES.fonts)
  }

  /**
   * Estimates IndexedDB font-blob storage size.
   *
   * @remarks
   * This loads all cached font payloads into the JS heap temporarily via
   * {@link getAll}, then measures each `data` ArrayBuffer.
   */
  public async getStorageStats(): Promise<IndexedDbFontCacheStats> {
    const all = await this.getAll()
    const fonts = all.map(font => ({
      name: font.name,
      type: font.type,
      bytes: getSourceByteLength(font.data)
    }))
    const totalBytes = fonts.reduce((sum, font) => sum + font.bytes, 0)
    return {
      fontCount: fonts.length,
      totalBytes,
      fonts
    }
  }

  /**
   * Clears all fonts from the cache
   */
  public async clear(): Promise<void> {
    const db = await this.getDatabase()
    await db.clear(DB_STORES.fonts)
    await db.clear(DB_STORES.fontSlices)
  }

  /**
   * Checks if a font exists in the cache
   * @param fileName The font file name (key)
   */
  public async has(fileName: string): Promise<boolean> {
    const font = await this.get(fileName)
    return font !== undefined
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
   * Applies all schema versions that are greater than the old version and less than or equal to the new version
   * @param db The database instance
   * @param oldVersion The old version of the database
   * @param newVersion The new version of the database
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
   * @param db The database instance
   * @param schema The schema version to apply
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
}
