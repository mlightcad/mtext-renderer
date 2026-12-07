import type { DBSchema } from 'idb'

import { FontData } from '../font/font'

/**
 * Store name constant
 */
export const DB_STORES = {
  fonts: 'fonts',
  fontSlices: 'fontSlices'
} as const

/**
 * One cached glyph slice of a sliced mesh face.
 *
 * Manifests live in the `fonts` store (`FontData.data` + `FontData.sliced`),
 * not here — this store only holds gunzipped TrueType slice payloads.
 */
export interface CachedFontSlice {
  /** `${fontName}:${buildId}:${index}` */
  key: string
  /** Face name (file stem, lower case). */
  fontName: string
  /** Build id from `fonts.json`; a rebuilt face gets new cache entries. */
  buildId: string
  /** Slice index within the face. */
  index: number
  /** Gunzipped slice bytes. */
  data: ArrayBuffer
}

/**
 * Main font-cache database (`mlightcad`). Kept at version 2 so older clients
 * that share this origin can still open it after sliced caching ships.
 */
export interface DbFontCacheSchema extends DBSchema {
  [DB_STORES.fonts]: {
    key: string
    value: FontData
  }
}

/**
 * Separate slices database (`mlightcad-font-slices`). Using a second DB avoids
 * bumping the main `mlightcad` version, which would `VersionError` any older
 * tab / package still opening the shared font cache.
 */
export interface DbFontSlicesSchema extends DBSchema {
  [DB_STORES.fontSlices]: {
    key: string
    value: CachedFontSlice
    indexes: { fontName: string }
  }
}

/**
 * Database schema versions for the main `mlightcad` font cache.
 */
export const dbSchema = [
  {
    version: 1,
    stores: [
      {
        name: DB_STORES.fonts,
        keyPath: 'name'
      }
    ]
  },
  {
    version: 2,
    stores: [
      {
        name: DB_STORES.fonts,
        keyPath: 'name'
      }
    ]
  }
]

/**
 * Schema for the dedicated slices database. Independent versioning so sliced
 * cache can evolve without locking out older main-DB clients.
 */
export const slicesDbSchema = [
  {
    version: 1,
    stores: [
      {
        name: DB_STORES.fontSlices,
        keyPath: 'key',
        indexes: [{ name: 'fontName', keyPath: 'fontName', unique: false }]
      }
    ]
  }
]
