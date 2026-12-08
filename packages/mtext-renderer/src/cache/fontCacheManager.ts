import { type IDBPDatabase, openDB } from 'idb'

import { getFileNameWithoutExtension } from '../common'
import { FontData } from '../font'
import { getSourceByteLength } from '../memory/estimateGeometryBytes'
import type { IndexedDbFontCacheStats } from '../memory/types'
import {
  CachedFontSlice,
  DB_STORES,
  DbFontCacheSchema,
  DbFontSlicesSchema,
  dbSchema,
  slicesDbSchema
} from './schema'

function isVersionError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name: string }).name === 'VersionError'
  )
}

/**
 * A simple font cache interface that provides map-like operations for font data
 */
export class FontCacheManager {
  private static readonly DATABASE_NAME = 'mlightcad'
  private static readonly DATABASE_VERSION =
    dbSchema[dbSchema.length - 1].version
  /** Dedicated DB so sliced payloads do not bump the shared `mlightcad` version. */
  private static readonly SLICES_DATABASE_NAME = 'mlightcad-font-slices'
  private static readonly SLICES_DATABASE_VERSION =
    slicesDbSchema[slicesDbSchema.length - 1].version
  private static _instance: FontCacheManager | undefined
  private db: IDBPDatabase<DbFontCacheSchema> | undefined
  private slicesDb: IDBPDatabase<DbFontSlicesSchema> | undefined
  private isClosing: boolean = false
  /**
   * Set when IndexedDB cannot be opened (private mode, VersionError with no
   * recoverable connection, etc.). Callers then behave as if the cache is empty.
   */
  private unavailable = false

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
    if (!db) return
    await db.put(DB_STORES.fonts, { ...fontData, name: fileName })
  }

  /**
   * Gets a font from the cache
   * @param fileName The font file name (key)
   * @returns The font data if found, undefined otherwise
   */
  public async get(fileName: string): Promise<FontData | undefined> {
    const db = await this.getDatabase()
    if (!db) return undefined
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
   * Deletes a font from the cache and any glyph slices belonging to it.
   * @param fileName The font file name (key)
   */
  public async delete(fileName: string): Promise<void> {
    const db = await this.getDatabase()
    if (db) {
      await db.delete(DB_STORES.fonts, fileName)
    }
    await this.deleteFontSlices(fileName)
  }

  /**
   * Reads a cached glyph slice of a sliced face.
   * @param key - Key built by {@link sliceKey}
   * @returns The cached payload, or undefined when absent
   */
  public async getSlice(key: string): Promise<ArrayBuffer | undefined> {
    const db = await this.getSlicesDatabase()
    if (!db) return undefined
    const record = await db.get(DB_STORES.fontSlices, key)
    return record?.data
  }

  /**
   * Stores a downloaded glyph slice of a sliced face.
   * @param record - Payload plus its face / build / slice identity
   */
  public async setSlice(record: CachedFontSlice): Promise<void> {
    const db = await this.getSlicesDatabase()
    if (!db) return
    await db.put(DB_STORES.fontSlices, record)
  }

  /**
   * Drops every cached glyph slice of a face, e.g. after its build id changed
   * or the face must be evicted. Does not remove the `fonts` store entry.
   * @param fontName - Face name (file stem, lower case)
   */
  public async deleteFontSlices(fontName: string): Promise<void> {
    const db = await this.getSlicesDatabase()
    if (!db) return
    const index = db.transaction(DB_STORES.fontSlices, 'readwrite').store.index(
      'fontName'
    )
    let cursor = await index.openCursor(fontName)
    while (cursor) {
      await cursor.delete()
      cursor = await cursor.continue()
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
    if (!db) return []
    return await db.getAll(DB_STORES.fonts)
  }

  /**
   * Estimates IndexedDB font-blob storage size.
   *
   * @remarks
   * This loads cached font and slice payloads into the JS heap temporarily.
   */
  public async getStorageStats(): Promise<IndexedDbFontCacheStats> {
    const all = await this.getAll()
    const fonts = all.map(font => ({
      name: font.name,
      type: font.sliced ? 'mesh-sliced' : font.type,
      bytes: getSourceByteLength(font.data)
    }))

    let sliceCount = 0
    const slicesDb = await this.getSlicesDatabase()
    if (slicesDb) {
      const slices = await slicesDb.getAll(DB_STORES.fontSlices)
      sliceCount = slices.length
      for (const slice of slices) {
        fonts.push({
          name: `${slice.fontName}#${slice.index}`,
          type: 'mesh-slice',
          bytes: getSourceByteLength(slice.data)
        })
      }
    }

    const totalBytes = fonts.reduce((sum, font) => sum + font.bytes, 0)
    return {
      fontCount: all.length,
      sliceCount,
      totalBytes,
      fonts
    }
  }

  /**
   * Clears all fonts and slices from the cache
   */
  public async clear(): Promise<void> {
    const db = await this.getDatabase()
    if (db) {
      await db.clear(DB_STORES.fonts)
    }
    const slicesDb = await this.getSlicesDatabase()
    if (slicesDb) {
      await slicesDb.clear(DB_STORES.fontSlices)
    }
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
      if (this.slicesDb) {
        this.slicesDb.close()
        this.slicesDb = undefined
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
    await indexedDB.deleteDatabase(FontCacheManager.SLICES_DATABASE_NAME)
    FontCacheManager._instance = undefined
  }

  // Private methods for database management
  private async getDatabase(): Promise<
    IDBPDatabase<DbFontCacheSchema> | undefined
  > {
    if (this.unavailable) {
      return undefined
    }
    if (this.isClosing) {
      throw new Error('Cannot perform operation while database is closing')
    }

    if (this.db) {
      return this.db
    }

    try {
      this.db = await openDB<DbFontCacheSchema>(
        FontCacheManager.DATABASE_NAME,
        FontCacheManager.DATABASE_VERSION,
        {
          upgrade: (db, oldVersion, newVersion) =>
            this.handleUpgrade(db, oldVersion, newVersion, dbSchema),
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
    } catch (error) {
      if (isVersionError(error)) {
        // A newer build already bumped this shared DB. Attach at the existing
        // version so the fonts store remains usable; we never write unknown
        // stores, and slices live in a separate database.
        try {
          this.db = await openDB<DbFontCacheSchema>(
            FontCacheManager.DATABASE_NAME
          )
          console.warn(
            `Font cache opened at foreign IndexedDB version ${this.db.version}; expected ${FontCacheManager.DATABASE_VERSION}`
          )
          return this.db
        } catch (fallbackError) {
          console.warn(
            'Font cache unavailable after VersionError; continuing without IndexedDB',
            fallbackError
          )
          this.unavailable = true
          return undefined
        }
      }
      console.warn(
        'Font cache unavailable; continuing without IndexedDB',
        error
      )
      this.unavailable = true
      return undefined
    }
  }

  private async getSlicesDatabase(): Promise<
    IDBPDatabase<DbFontSlicesSchema> | undefined
  > {
    if (this.unavailable) {
      return undefined
    }
    if (this.isClosing) {
      throw new Error('Cannot perform operation while database is closing')
    }

    if (this.slicesDb) {
      return this.slicesDb
    }

    try {
      this.slicesDb = await openDB<DbFontSlicesSchema>(
        FontCacheManager.SLICES_DATABASE_NAME,
        FontCacheManager.SLICES_DATABASE_VERSION,
        {
          upgrade: (db, oldVersion, newVersion, transaction) => {
            this.handleSlicesUpgrade(db, oldVersion, newVersion, transaction as never)
          },
          blocked() {
            console.warn(
              'Font slices database upgrade blocked - please close other tabs using the application'
            )
          },
          blocking() {
            console.warn(
              'Font slices database blocking newer version - closing connection'
            )
            FontCacheManager.instance.close()
          }
        }
      )
      return this.slicesDb
    } catch (error) {
      if (isVersionError(error)) {
        try {
          this.slicesDb = await openDB<DbFontSlicesSchema>(
            FontCacheManager.SLICES_DATABASE_NAME
          )
          console.warn(
            `Font slices cache opened at foreign IndexedDB version ${this.slicesDb.version}; expected ${FontCacheManager.SLICES_DATABASE_VERSION}`
          )
          return this.slicesDb
        } catch (fallbackError) {
          console.warn(
            'Font slices cache unavailable after VersionError; continuing without slice cache',
            fallbackError
          )
          return undefined
        }
      }
      console.warn(
        'Font slices cache unavailable; continuing without slice cache',
        error
      )
      return undefined
    }
  }

  /**
   * Applies all schema versions that are greater than the old version and less than or equal to the new version
   */
  private handleUpgrade(
    db: IDBPDatabase<DbFontCacheSchema>,
    oldVersion: number,
    newVersion: number | null,
    schemas: typeof dbSchema
  ): void {
    const upgrades = schemas.filter(
      schema =>
        schema.version > oldVersion &&
        (!newVersion || schema.version <= newVersion)
    )

    for (const upgrade of upgrades) {
      for (const store of upgrade.stores) {
        if (!db.objectStoreNames.contains(store.name)) {
          db.createObjectStore(store.name, { keyPath: store.keyPath })
        }
      }
    }
  }

  private handleSlicesUpgrade(
    db: IDBPDatabase<DbFontSlicesSchema>,
    oldVersion: number,
    newVersion: number | null,
    transaction: {
      objectStore(name: typeof DB_STORES.fontSlices): unknown
    }
  ): void {
    const upgrades = slicesDbSchema.filter(
      schema =>
        schema.version > oldVersion &&
        (!newVersion || schema.version <= newVersion)
    )

    for (const upgrade of upgrades) {
      for (const store of upgrade.stores) {
        const objectStore = (
          db.objectStoreNames.contains(store.name)
            ? transaction.objectStore(DB_STORES.fontSlices)
            : db.createObjectStore(store.name, { keyPath: store.keyPath })
        ) as {
          indexNames: DOMStringList
          createIndex(
            name: string,
            keyPath: string,
            options?: IDBIndexParameters
          ): unknown
        }
        for (const index of store.indexes ?? []) {
          if (!objectStore.indexNames.contains(index.name)) {
            objectStore.createIndex(index.name, index.keyPath, {
              unique: index.unique
            })
          }
        }
      }
    }
  }
}
