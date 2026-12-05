import { MTextColor } from '@mlightcad/mtext-parser'
import * as THREE from 'three'
import { afterEach, describe, expect, it } from 'vitest'

import { serializeMTextColor } from '../../src/renderer/colorUtils'
import {
  cloneMTextLayoutTree,
  MTextLayoutCache,
  type MTextLayoutMaterialResolver
} from '../../src/renderer/mtextLayoutCache'
import {
  ColorSettings,
  MESH_GLYPH_PLACEMENTS_USERDATA
} from '../../src/renderer/types'

function createColorSettings(): ColorSettings {
  return {
    byLayerColor: 0xffffff,
    byBlockColor: 0x00ff00,
    layer: '0',
    color: new MTextColor(256)
  }
}

const resolver: MTextLayoutMaterialResolver = kind =>
  kind === 'mesh'
    ? new THREE.MeshBasicMaterial()
    : new THREE.LineBasicMaterial()

/**
 * One anchored layout as `MTextProcessor.toThreeObject` produces it: a group
 * holding a glyph mesh plus a line leaf, with layout sidecars in userData.
 */
function createLayout() {
  const group = new THREE.Group()
  group.userData.logicalBounds = { minX: 0, maxX: 10, minY: -2, maxY: 0 }

  const meshGeometry = new THREE.BufferGeometry()
  meshGeometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3)
  )
  meshGeometry.setIndex([0, 1, 2])
  meshGeometry.userData.meshGlyph = true
  const mesh = new THREE.Mesh(meshGeometry, new THREE.MeshBasicMaterial())
  mesh.userData.mtextColor = new MTextColor(256)
  mesh.userData.layout = {
    chars: [
      {
        type: 0,
        box: new THREE.Box3(
          new THREE.Vector3(0, 0, 0),
          new THREE.Vector3(1, 1, 0)
        ),
        char: 'A',
        children: []
      }
    ]
  }
  mesh.userData[MESH_GLYPH_PLACEMENTS_USERDATA] = [
    { geometry: meshGeometry, matrixElements: new Float32Array(16) }
  ]
  group.add(mesh)

  const lineGeometry = new THREE.BufferGeometry()
  lineGeometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([0, 0, 0, 10, 0, 0], 3)
  )
  const line = new THREE.LineSegments(
    lineGeometry,
    new THREE.LineBasicMaterial()
  )
  line.userData.mtextColor = new MTextColor(256)
  line.userData.lineLayouts = [{ y: -1, height: 2 }]
  group.add(line)

  return group
}

afterEach(() => {
  MTextLayoutCache.configure({ enabled: true, shareGeometry: false })
  MTextLayoutCache.clear()
})

describe('cloneMTextLayoutTree', () => {
  it('copies objects, geometry and mutable userData', () => {
    const source = createLayout()
    const clone = cloneMTextLayoutTree(source, resolver, createColorSettings())

    expect(clone).not.toBe(source)
    expect(clone.children[0]).not.toBe(source.children[0])
    expect((clone.children[0] as THREE.Mesh).geometry).not.toBe(
      (source.children[0] as THREE.Mesh).geometry
    )
    // Attribute buffers are copied, never aliased.
    expect(
      (clone.children[0] as THREE.Mesh).geometry.getAttribute('position').array
    ).not.toBe(
      (source.children[0] as THREE.Mesh).geometry.getAttribute('position').array
    )
    // Geometry userData is shared, as in BufferGeometry.copy.
    expect((clone.children[0] as THREE.Mesh).geometry.userData).toBe(
      (source.children[0] as THREE.Mesh).geometry.userData
    )

    const sourceChars = (
      source.children[0].userData.layout as {
        chars: Array<{ box: THREE.Box3 }>
      }
    ).chars
    const cloneChars = (
      clone.children[0].userData.layout as {
        chars: Array<{ box: THREE.Box3 }>
      }
    ).chars
    expect(cloneChars[0]).not.toBe(sourceChars[0])
    expect(cloneChars[0].box).not.toBe(sourceChars[0].box)
    expect(cloneChars[0].box.min.equals(sourceChars[0].box.min)).toBe(true)

    const sourcePlacements = source.children[0].userData[
      MESH_GLYPH_PLACEMENTS_USERDATA
    ] as Array<{ geometry: THREE.BufferGeometry; matrixElements: Float32Array }>
    const clonePlacements = clone.children[0].userData[
      MESH_GLYPH_PLACEMENTS_USERDATA
    ] as Array<{ geometry: THREE.BufferGeometry; matrixElements: Float32Array }>
    expect(clonePlacements[0]).not.toBe(sourcePlacements[0])
    expect(clonePlacements[0].matrixElements).not.toBe(
      sourcePlacements[0].matrixElements
    )
    // Unit glyph geometry is shared by design.
    expect(clonePlacements[0].geometry).toBe(sourcePlacements[0].geometry)
  })

  it('does not modify the source userData', () => {
    const source = createLayout()
    const before = Object.keys(source.userData).sort()
    const childKeysBefore = Object.keys(source.children[0].userData).sort()
    cloneMTextLayoutTree(source, resolver, createColorSettings())
    expect(Object.keys(source.userData).sort()).toEqual(before)
    expect(Object.keys(source.children[0].userData).sort()).toEqual(
      childKeysBefore
    )
  })

  it('shares geometry when asked to', () => {
    const source = createLayout()
    const clone = cloneMTextLayoutTree(
      source,
      resolver,
      createColorSettings(),
      true
    )
    expect((clone.children[0] as THREE.Mesh).geometry).toBe(
      (source.children[0] as THREE.Mesh).geometry
    )
    expect((clone.children[1] as THREE.LineSegments).geometry).toBe(
      (source.children[1] as THREE.LineSegments).geometry
    )
  })

  it('resolves leaf materials from each leaf segment color', () => {
    const source = createLayout()
    const meshMaterial = new THREE.MeshBasicMaterial()
    const lineMaterial = new THREE.LineBasicMaterial()
    const seen: string[] = []
    const clone = cloneMTextLayoutTree(
      source,
      (kind, settings) => {
        seen.push(`${kind}:${settings.color.aci}`)
        return kind === 'mesh' ? meshMaterial : lineMaterial
      },
      createColorSettings()
    )
    expect(seen).toEqual(['mesh:256', 'line:256'])
    expect((clone.children[0] as THREE.Mesh).material).toBe(meshMaterial)
    expect((clone.children[1] as THREE.LineSegments).material).toBe(
      lineMaterial
    )
  })
})

describe('MTextLayoutCache', () => {
  function cacheKey(index: number) {
    return `label-${index}`
  }

  it('serves independent copies for repeated layouts', () => {
    const cache = MTextLayoutCache.forStyleManager({} as never)
    const colors = createColorSettings()
    const layout = createLayout()

    // First sight is only recorded; the second offers the template.
    cache.offer('k', layout, 2, resolver, colors)
    expect(cache.acquire('k', resolver, colors)).toBeUndefined()
    cache.offer('k', layout, 2, resolver, colors)

    const first = cache.acquire('k', resolver, colors)!
    const second = cache.acquire('k', resolver, colors)!
    expect(first).toBeDefined()
    expect(first.object).not.toBe(second.object)
    expect(first.object.children[0]).not.toBe(second.object.children[0])
    expect((first.object.children[0] as THREE.Mesh).geometry).not.toBe(
      (second.object.children[0] as THREE.Mesh).geometry
    )
    expect(first.layoutHeight).toBe(2)
    expect(MTextLayoutCache.getStats().hits).toBe(2)
  })

  it('never retains one-off layouts', () => {
    const cache = MTextLayoutCache.forStyleManager({} as never)
    const colors = createColorSettings()
    for (let i = 0; i < 10; i++) {
      cache.offer(cacheKey(i), createLayout(), 1, resolver, colors)
    }
    expect(MTextLayoutCache.getStats().entries).toBe(0)
  })

  it('skips caching when disabled', () => {
    const cache = MTextLayoutCache.forStyleManager({} as never)
    const colors = createColorSettings()
    MTextLayoutCache.configure({ enabled: false })
    cache.offer('k', createLayout(), 1, resolver, colors)
    cache.offer('k', createLayout(), 1, resolver, colors)
    expect(cache.acquire('k', resolver, colors)).toBeUndefined()
    expect(MTextLayoutCache.getStats().entries).toBe(0)
  })

  it('does not cache layouts larger than maxEntryBytes', () => {
    const cache = MTextLayoutCache.forStyleManager({} as never)
    const colors = createColorSettings()
    MTextLayoutCache.configure({ maxEntryBytes: 8 })
    cache.offer('k', createLayout(), 1, resolver, colors)
    cache.offer('k', createLayout(), 1, resolver, colors)
    expect(cache.acquire('k', resolver, colors)).toBeUndefined()
  })

  it('evicts least recently used templates past maxBytes', () => {
    const cache = MTextLayoutCache.forStyleManager({} as never)
    const colors = createColorSettings()
    MTextLayoutCache.configure({ maxEntryBytes: 4096, maxBytes: 1 << 20 })

    cache.offer('a', createLayout(), 1, resolver, colors)
    cache.offer('a', createLayout(), 1, resolver, colors)
    const oneEntryBytes = MTextLayoutCache.getStats().bytes
    expect(oneEntryBytes).toBeGreaterThan(0)

    // Room for one template and a half: adding 'b' evicts the older 'a'.
    MTextLayoutCache.configure({ maxBytes: oneEntryBytes * 1.5 })
    cache.offer('b', createLayout(), 1, resolver, colors)
    cache.offer('b', createLayout(), 1, resolver, colors)

    expect(MTextLayoutCache.getStats().entries).toBe(1)
    expect(cache.acquire('a', resolver, colors)).toBeUndefined()
    expect(cache.acquire('b', resolver, colors)).toBeDefined()
  })

  it('clears templates and counters', () => {
    const cache = MTextLayoutCache.forStyleManager({} as never)
    const colors = createColorSettings()
    cache.offer('k', createLayout(), 1, resolver, colors)
    cache.offer('k', createLayout(), 1, resolver, colors)
    expect(MTextLayoutCache.getStats().entries).toBe(1)

    MTextLayoutCache.clear()
    expect(MTextLayoutCache.getStats()).toMatchObject({
      hits: 0,
      misses: 0,
      entries: 0,
      bytes: 0
    })
    expect(cache.acquire('k', resolver, colors)).toBeUndefined()
  })

  it('keeps one cache per style manager', () => {
    const a = MTextLayoutCache.forStyleManager({} as never)
    const b = MTextLayoutCache.forStyleManager({} as never)
    expect(a).not.toBe(b)
  })

  it('returns the same cache instance for the same style manager', () => {
    const styleManager = {} as never
    const a = MTextLayoutCache.forStyleManager(styleManager)
    const b = MTextLayoutCache.forStyleManager(styleManager)
    expect(a).toBe(b)
  })

  it('keeps distinct keys for different entity colors', () => {
    const byAci = (aci: number) =>
      JSON.stringify([
        { text: 'A' },
        serializeMTextColor(new MTextColor(aci))
      ])
    expect(byAci(1)).not.toBe(byAci(2))
    expect(byAci(7)).not.toBe(
      JSON.stringify([{ text: 'A' }, serializeMTextColor(new MTextColor(255))])
    )
  })

  it('keeps Infinity width distinct from null in JSON keys', () => {
    const key = (width: number) =>
      JSON.stringify([{ width }], (_k, value) =>
        typeof value === 'number' && !Number.isFinite(value)
          ? String(value)
          : value
      )
    expect(key(Infinity)).toBe('[{"width":"Infinity"}]')
    expect(key(Infinity)).not.toBe(JSON.stringify([{ width: null }]))
  })
})
