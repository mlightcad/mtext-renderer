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
 * Database schema interface for the font cache
 */
/**
 * One cached payload of a sliced mesh face: its metrics manifest
 * (`index` -1) or one glyph slice.
 */
export interface CachedFontSlice {
  /** `${fontName}:${buildId}:${index}` */
  key: string
  /** Face name (file stem, lower case). */
  fontName: string
  /** Build id from `fonts.json`; a rebuilt face gets new cache entries. */
  buildId: string
  /** Slice index, or -1 for the manifest. */
  index: number
  /** Gunzipped manifest or gunzipped slice bytes, as downloaded. */
  data: ArrayBuffer
}

export interface DbFontCacheSchema extends DBSchema {
  [DB_STORES.fonts]: {
    key: string
    value: FontData
  }
  [DB_STORES.fontSlices]: {
    key: string
    value: CachedFontSlice
  }
}

/**
 * Database schema versions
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
  },
  {
    // Sliced faces cache their manifest and each glyph slice separately so a
    // later open only downloads slices it has never needed before.
    version: 3,
    stores: [
      {
        name: DB_STORES.fonts,
        keyPath: 'name'
      },
      {
        name: DB_STORES.fontSlices,
        keyPath: 'key'
      }
    ]
  }
]
