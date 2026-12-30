import * as THREE from 'three'

import { StyleManager } from './styleManager'
import {
  CharBox,
  ColorSettings,
  LineLayout,
  MESH_GLYPH_PLACEMENTS_USERDATA,
  type MeshGlyphPlacement
} from './types'

/**
 * Options for the placement-independent MText layout cache.
 *
 * @see {@link MTextLayoutCache.configure}
 */
export interface MTextLayoutCacheOptions {
  /** Turns the cache on or off. Disabling also drops cached templates. */
  enabled?: boolean
  /**
   * Upper bound on vertex/index bytes retained by cached templates, per
   * {@link StyleManager}. Least recently used templates are evicted first.
   */
  maxBytes?: number
  /** Layouts larger than this are never cached (long one-off notes). */
  maxEntryBytes?: number
  /**
   * Hand out cached glyph geometry by reference instead of copying it on
   * every hit. Only for hosts that treat rendered geometry as read-only and
   * never transfer its buffers (e.g. a headless exporter that copies glyphs
   * into its own batches). Off by default: the worker transfers buffers and
   * other callers may translate geometry in place.
   */
  shareGeometry?: boolean
}

/**
 * Counters reported by {@link MTextLayoutCache.getStats}.
 */
export interface MTextLayoutCacheStats {
  /** Draws served by cloning a cached template. */
  hits: number
  /** Draws that ran parse + layout. */
  misses: number
  /** Templates currently retained across all style managers. */
  entries: number
  /** Geometry bytes currently retained across all style managers. */
  bytes: number
}

/**
 * Resolves the material for one cached leaf from its segment color, so a hit
 * picks up the style manager's current material (e.g. after a background
 * change) instead of the one captured when the template was built.
 */
export type MTextLayoutMaterialResolver = (
  kind: 'mesh' | 'line',
  colorSettings: ColorSettings
) => THREE.Material

interface CacheEntry {
  object: THREE.Object3D
  layoutHeight: number
  bytes: number
}

/**
 * Keys seen once but not yet cached. A layout is only kept once it repeats,
 * so drawings full of unique notes do not fill the cache with dead templates.
 */
const MAX_PENDING_KEYS = 65536

/**
 * Per-{@link StyleManager} cache of anchored MText layouts, without insertion
 * point or rotation.
 *
 * Drawings repeat the same label many times: the same block text under every
 * INSERT, dimension values, grid bubbles. Parsing, layout and glyph merging
 * are identical for each copy; only the root transform differs. The cache
 * stores one pristine template per layout key and hands out deep copies
 * (cloned geometry, fresh userData, re-resolved materials), so callers may
 * still mutate what they receive.
 */
export class MTextLayoutCache {
  private static _enabled = true
  private static _maxBytes = 32 * 1024 * 1024
  private static _maxEntryBytes = 1024 * 1024
  private static _shareGeometry = false
  private static _caches = new WeakMap<StyleManager, MTextLayoutCache>()
  /**
   * Weak refs so a dropped {@link StyleManager} can release its cache (and
   * retained template geometries) without waiting for an explicit clear.
   */
  private static _live = new Set<WeakRef<MTextLayoutCache>>()
  private static _registry = new FinalizationRegistry<
    WeakRef<MTextLayoutCache>
  >(ref => {
    MTextLayoutCache._live.delete(ref)
  })
  private static _hits = 0
  private static _misses = 0

  private readonly _entries = new Map<string, CacheEntry>()
  private _pending = new Set<string>()
  private _bytes = 0

  /**
   * Updates cache options. Applies to every style manager.
   *
   * @param options - Options to change; omitted fields keep their value.
   */
  static configure(options: MTextLayoutCacheOptions) {
    if (options.maxBytes != null) {
      MTextLayoutCache._maxBytes = Math.max(0, options.maxBytes)
    }
    if (options.maxEntryBytes != null) {
      MTextLayoutCache._maxEntryBytes = Math.max(0, options.maxEntryBytes)
    }
    if (options.enabled != null) {
      MTextLayoutCache._enabled = options.enabled
    }
    if (
      options.shareGeometry != null &&
      options.shareGeometry !== MTextLayoutCache._shareGeometry
    ) {
      MTextLayoutCache._shareGeometry = options.shareGeometry
      // Templates built under the other mode may alias caller geometry.
      MTextLayoutCache.clear()
    }
    if (!MTextLayoutCache._enabled) {
      MTextLayoutCache.clear()
    } else {
      for (const cache of MTextLayoutCache.liveCaches()) cache.evict()
    }
  }

  /** Whether layouts are cached. */
  static get enabled() {
    return MTextLayoutCache._enabled
  }

  /** Whether hits share geometry with the template (see `shareGeometry`). */
  static get shareGeometry() {
    return MTextLayoutCache._shareGeometry
  }

  /** Drops all cached templates and resets the hit/miss counters. */
  static clear() {
    for (const cache of MTextLayoutCache.liveCaches()) {
      cache._entries.clear()
      cache._pending.clear()
      cache._bytes = 0
    }
    MTextLayoutCache._live.clear()
    MTextLayoutCache._caches = new WeakMap()
    MTextLayoutCache._hits = 0
    MTextLayoutCache._misses = 0
  }

  /** Returns hit/miss counters and current occupancy. */
  static getStats(): MTextLayoutCacheStats {
    let entries = 0
    let bytes = 0
    for (const cache of MTextLayoutCache.liveCaches()) {
      entries += cache._entries.size
      bytes += cache._bytes
    }
    return {
      hits: MTextLayoutCache._hits,
      misses: MTextLayoutCache._misses,
      entries,
      bytes
    }
  }

  /**
   * Returns the cache bound to `styleManager`, creating it on first use.
   * Templates hold materials from one style manager, so caches are not shared.
   */
  static forStyleManager(styleManager: StyleManager): MTextLayoutCache {
    let cache = MTextLayoutCache._caches.get(styleManager)
    if (!cache) {
      cache = new MTextLayoutCache()
      MTextLayoutCache._caches.set(styleManager, cache)
      const ref = new WeakRef(cache)
      MTextLayoutCache._live.add(ref)
      // When the style manager is collected, drop the weak ref so stats/clear
      // stop retaining a dead cache handle (the cache itself is already free
      // once the WeakMap entry and this ref are gone).
      MTextLayoutCache._registry.register(styleManager, ref)
    }
    return cache
  }

  /** Yields caches still reachable via a live style manager. */
  private static *liveCaches(): Generator<MTextLayoutCache> {
    for (const ref of MTextLayoutCache._live) {
      const cache = ref.deref()
      if (!cache) {
        MTextLayoutCache._live.delete(ref)
        continue
      }
      yield cache
    }
  }

  /**
   * Returns a deep copy of the cached layout for `key`, or `undefined` on a
   * miss.
   */
  acquire(
    key: string,
    resolveMaterial: MTextLayoutMaterialResolver,
    colorSettings: ColorSettings
  ): { object: THREE.Object3D; layoutHeight: number } | undefined {
    const entry = this._entries.get(key)
    if (!entry) {
      MTextLayoutCache._misses++
      return undefined
    }
    // Refresh LRU position.
    this._entries.delete(key)
    this._entries.set(key, entry)
    MTextLayoutCache._hits++
    return {
      object: cloneMTextLayoutTree(
        entry.object,
        resolveMaterial,
        colorSettings,
        MTextLayoutCache._shareGeometry
      ),
      layoutHeight: entry.layoutHeight
    }
  }

  /**
   * Offers a freshly built, anchored layout (root still at the identity
   * transform). A copy is kept when the key has been seen before and the
   * layout fits the size limits; `object` itself is never retained.
   */
  offer(
    key: string,
    object: THREE.Object3D,
    layoutHeight: number,
    resolveMaterial: MTextLayoutMaterialResolver,
    colorSettings: ColorSettings
  ) {
    if (!MTextLayoutCache._enabled || this._entries.has(key)) return
    if (!this._pending.has(key)) {
      if (this._pending.size >= MAX_PENDING_KEYS) {
        this._pending = new Set()
      }
      this._pending.add(key)
      return
    }
    this._pending.delete(key)

    const bytes = measureGeometryBytes(object)
    if (
      bytes > MTextLayoutCache._maxEntryBytes ||
      bytes > MTextLayoutCache._maxBytes
    ) {
      return
    }
    this._entries.set(key, {
      object: cloneMTextLayoutTree(
        object,
        resolveMaterial,
        colorSettings,
        MTextLayoutCache._shareGeometry
      ),
      layoutHeight,
      bytes
    })
    this._bytes += bytes
    this.evict()
  }

  private evict() {
    const maxBytes = MTextLayoutCache._maxBytes
    for (const [key, entry] of this._entries) {
      if (this._bytes <= maxBytes) break
      this._entries.delete(key)
      this._bytes -= entry.bytes
    }
  }
}

/**
 * Sums vertex attribute and index bytes under `root`.
 */
function measureGeometryBytes(root: THREE.Object3D): number {
  let bytes = 0
  root.traverse(object => {
    const geometry = (object as THREE.Mesh).geometry as
      | THREE.BufferGeometry
      | undefined
    if (!geometry || !geometry.isBufferGeometry) return
    for (const name in geometry.attributes) {
      bytes += geometry.attributes[name].array.byteLength
    }
    if (geometry.index) bytes += geometry.index.array.byteLength
  })
  return bytes
}

function cloneAttribute(
  attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute
): THREE.BufferAttribute | THREE.InterleavedBufferAttribute {
  if (
    (attribute as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute
  ) {
    return attribute.clone()
  }
  const source = attribute as THREE.BufferAttribute
  const cloned = new THREE.BufferAttribute(
    source.array.slice(),
    source.itemSize,
    source.normalized
  )
  cloned.usage = source.usage
  cloned.name = source.name
  return cloned
}

/**
 * Copies a glyph geometry's buffers. `BufferGeometry.clone()` also walks
 * morph targets and clones bounds through generic paths; layout output has
 * none of that, and this copy runs once per cache hit.
 *
 * Buffers are always copied, never shared: callers mutate them (anchor
 * translate, batch rebase) and the worker transfers (detaches) them.
 */
function cloneGeometry(source: THREE.BufferGeometry): THREE.BufferGeometry {
  if (Object.keys(source.morphAttributes).length > 0) {
    return source.clone()
  }
  const target = new THREE.BufferGeometry()
  target.name = source.name
  for (const name of Object.keys(source.attributes)) {
    target.setAttribute(name, cloneAttribute(source.getAttribute(name)))
  }
  if (source.index) {
    target.setIndex(cloneAttribute(source.index) as THREE.BufferAttribute)
  }
  for (const group of source.groups) {
    target.addGroup(group.start, group.count, group.materialIndex)
  }
  if (source.boundingBox) target.boundingBox = source.boundingBox.clone()
  if (source.boundingSphere) {
    target.boundingSphere = source.boundingSphere.clone()
  }
  target.drawRange.start = source.drawRange.start
  target.drawRange.count = source.drawRange.count
  // Same as BufferGeometry.copy: userData holds flags such as the mesh-glyph
  // marker and is shared, not copied.
  target.userData = source.userData
  return target
}

function cloneCharBox(entry: CharBox): CharBox {
  return {
    ...entry,
    box: entry.box?.clone(),
    children: entry.children?.map(cloneCharBox)
  }
}

/**
 * Copies MText layout userData. Values that later stages mutate in place
 * (char boxes, line layouts, placement matrices, colors) get their own copy.
 */
function cloneLayoutUserData(
  source: Record<string, unknown>,
  resolveMaterial: MTextLayoutMaterialResolver,
  colorSettings: ColorSettings
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...source }
  const color = source.mtextColor as ColorSettings['color'] | undefined
  if (color && typeof color.copy === 'function') {
    out.mtextColor = color.copy()
  }
  const placements = source[MESH_GLYPH_PLACEMENTS_USERDATA] as
    | MeshGlyphPlacement[]
    | undefined
  if (Array.isArray(placements)) {
    // Unit glyph geometry is shared by design; only matrices are per draw.
    out[MESH_GLYPH_PLACEMENTS_USERDATA] = placements.map(placement => ({
      ...placement,
      matrixElements: new Float32Array(placement.matrixElements)
    }))
    if (source.meshGlyphMaterial && color) {
      out.meshGlyphMaterial = resolveMaterial('mesh', {
        ...colorSettings,
        color: color.copy()
      })
    }
  }
  const layout = source.layout as { chars?: CharBox[] } | undefined
  if (layout && Array.isArray(layout.chars)) {
    out.layout = { ...layout, chars: layout.chars.map(cloneCharBox) }
  }
  const lineLayouts = source.lineLayouts as LineLayout[] | undefined
  if (Array.isArray(lineLayouts)) {
    out.lineLayouts = lineLayouts.map(line => ({ ...line }))
  }
  const logicalBounds = source.logicalBounds as object | undefined
  if (logicalBounds && typeof logicalBounds === 'object') {
    out.logicalBounds = { ...logicalBounds }
  }
  const justificationBox = source.textJustificationBox as object | undefined
  if (justificationBox && typeof justificationBox === 'object') {
    out.textJustificationBox = { ...justificationBox }
  }
  return out
}

/**
 * Deep-copies an MText layout tree: new objects, cloned geometry (shared
 * when `shareGeometry` is set), copied userData, and leaf materials
 * re-resolved from their segment color.
 *
 * Avoids `Object3D.clone()`, which JSON-round-trips userData (turning
 * `Box3` / typed arrays into plain objects) and allocates a throwaway
 * default geometry and material for every Mesh/LineSegments it creates.
 */
export function cloneMTextLayoutTree(
  source: THREE.Object3D,
  resolveMaterial: MTextLayoutMaterialResolver,
  colorSettings: ColorSettings,
  shareGeometry = false
): THREE.Object3D {
  const sourceMesh = source as THREE.Mesh
  const geometry = sourceMesh.geometry?.isBufferGeometry
    ? shareGeometry
      ? sourceMesh.geometry
      : cloneGeometry(sourceMesh.geometry)
    : undefined
  const color = source.userData?.mtextColor as
    | ColorSettings['color']
    | undefined
  const leafColorSettings =
    color && typeof color.copy === 'function'
      ? { ...colorSettings, color: color.copy() }
      : undefined

  let target: THREE.Object3D
  if (sourceMesh.isMesh && geometry) {
    target = new THREE.Mesh(
      geometry,
      leafColorSettings
        ? resolveMaterial('mesh', leafColorSettings)
        : sourceMesh.material
    )
  } else if ((source as THREE.LineSegments).isLineSegments && geometry) {
    target = new THREE.LineSegments(
      geometry,
      leafColorSettings
        ? resolveMaterial('line', leafColorSettings)
        : (source as THREE.LineSegments).material
    )
  } else if ((source as THREE.Group).isGroup) {
    target = new THREE.Group()
  } else {
    target = new THREE.Object3D()
  }

  // Object3D.copy JSON-clones userData; swap it out around the copy.
  const userData = source.userData
  source.userData = {}
  try {
    THREE.Object3D.prototype.copy.call(target, source, false)
  } finally {
    source.userData = userData
  }
  target.userData = cloneLayoutUserData(
    userData,
    resolveMaterial,
    colorSettings
  )

  for (const child of source.children) {
    target.add(
      cloneMTextLayoutTree(child, resolveMaterial, colorSettings, shareGeometry)
    )
  }
  return target
}
