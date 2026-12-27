import type { DBSchema } from 'idb'

import { FontData, FontType } from '../font/font'

/**
 * Store name constants
 */
export const DB_STORES = {
  fonts: 'fonts',
  fontMeta: 'fontMeta'
} as const

/**
 * Metadata for a cached font, without the binary payload.
 * Kept in a separate store so catalog / alias / stats paths never load
 * megabytes of font data into the JS heap.
 */
export interface FontCacheMeta {
  /** Primary font file name (key, without extension) */
  name: string
  /** Alias names of the font */
  alias: string[]
  /** The type of font (shx or mesh) */
  type: FontType
  /**
   * Encoding used by character code. Please refer to the following link for encoding name.
   * https://developer.mozilla.org/en-US/docs/Web/API/Encoding_API/Encodings
   */
  encoding?: string
  /** Byte length of the cached font binary in the fonts store */
  byteLength: number
}

/**
 * Database schema interface for the font cache
 */
export interface DbFontCacheSchema extends DBSchema {
  [DB_STORES.fonts]: {
    key: string
    value: FontData
  }
  [DB_STORES.fontMeta]: {
    key: string
    value: FontCacheMeta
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
    version: 3,
    stores: [
      {
        name: DB_STORES.fonts,
        keyPath: 'name'
      },
      {
        name: DB_STORES.fontMeta,
        keyPath: 'name'
      }
    ]
  }
]
