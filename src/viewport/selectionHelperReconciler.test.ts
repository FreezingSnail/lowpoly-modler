import * as THREE from 'three'
import { describe, expect, it, vi } from 'vitest'
import {
  ContactOutlineReconciler,
  SelectionOutlineReconciler,
  type ComputeGroupBox,
  type SelectionReconcileInput,
} from './selectionHelperReconciler'

function makeMesh(x = 0): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 1))
  mesh.position.x = x
  return mesh
}

function freshBoxPositions(object: THREE.Object3D): number[] {
  const fresh = new THREE.BoxHelper(object)
  const positions = Array.from(
    (fresh.geometry.getAttribute('position') as THREE.BufferAttribute).array,
  )
  fresh.geometry.dispose()
  ;(fresh.material as THREE.Material).dispose()
  return positions
}

function helperPositions(helper: THREE.BoxHelper): number[] {
  return Array.from(
    (helper.geometry.getAttribute('position') as THREE.BufferAttribute).array,
  )
}

function groupFor(scene: THREE.Scene, name: string): THREE.Group | undefined {
  return scene.children.find(
    (child): child is THREE.Group =>
      child instanceof THREE.Group && child.name === name,
  )
}

function selectionInput(
  partial: Partial<SelectionReconcileInput> & { resolve: SelectionReconcileInput['resolve'] },
): SelectionReconcileInput {
  return {
    partIds: [],
    primaryPartId: null,
    groupId: null,
    computeGroupBox: () => null,
    visible: true,
    ...partial,
  }
}

describe('SelectionOutlineReconciler pose refresh (O1 first failing case)', () => {
  it('successive poses with unchanged selection: stable identity, zero churn, fresh bounds', () => {
    const scene = new THREE.Scene()
    const a = makeMesh(0)
    const b = makeMesh(5)
    scene.add(a, b)
    const objects = new Map([
      ['a', a],
      ['b', b],
    ])
    const resolve = (id: string) => objects.get(id)
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    const input = () =>
      selectionInput({ partIds: ['a', 'b'], primaryPartId: 'b', resolve })

    expect(reconciler.reconcile(input())).toEqual(['a', 'b'])
    const group = groupFor(scene, 'SelectionOutline')!
    const [helperA, helperB] = group.children as THREE.BoxHelper[]
    const geoDisposeA = vi.spyOn(helperA.geometry, 'dispose')
    const matDisposeA = vi.spyOn(helperA.material as THREE.Material, 'dispose')
    const before = { ...reconciler.stats }

    a.position.x = 10
    b.position.x = -3
    const result = reconciler.refresh(input())

    expect(result.refreshed).toBe(true)
    expect(result.partIds).toEqual(['a', 'b'])
    // Zero helper/geometry/material/group churn on the steady tick.
    expect(reconciler.stats.partHelpersCreated).toBe(before.partHelpersCreated)
    expect(reconciler.stats.box3HelpersCreated).toBe(before.box3HelpersCreated)
    expect(reconciler.stats.groupsCreated).toBe(before.groupsCreated)
    expect(reconciler.stats.helpersDisposed).toBe(before.helpersDisposed)
    expect(geoDisposeA).not.toHaveBeenCalled()
    expect(matDisposeA).not.toHaveBeenCalled()
    // Stable identity, updated bounds matching a fresh helper.
    expect(group.children[0]).toBe(helperA)
    expect(group.children[1]).toBe(helperB)
    expect(helperPositions(helperA)).toEqual(freshBoxPositions(a))
    expect(helperPositions(helperB)).toEqual(freshBoxPositions(b))
    // Colors/render order preserved from creation.
    expect((helperA.material as THREE.LineBasicMaterial).color.getHex()).toBe(0xffc857)
    expect(helperA.renderOrder).toBe(10)
  })

  it('empty selection allocates no group, helpers, geometry or material', () => {
    const scene = new THREE.Scene()
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    const resolve = () => undefined
    expect(
      reconciler.reconcile(selectionInput({ resolve })),
    ).toEqual([])
    expect(reconciler.refresh(selectionInput({ resolve })).refreshed).toBe(true)
    expect(scene.children).toHaveLength(0)
    expect(reconciler.stats).toEqual({
      partHelpersCreated: 0,
      box3HelpersCreated: 0,
      groupsCreated: 0,
      helpersDisposed: 0,
      geometriesDisposed: 0,
      materialsDisposed: 0,
      groupsRemoved: 0,
    })
  })

  it('follows transformed parents and matches fresh helpers', () => {
    const scene = new THREE.Scene()
    const parent = new THREE.Group()
    parent.position.set(3, 2, 0)
    parent.rotation.z = Math.PI / 4
    const child = makeMesh(1)
    parent.add(child)
    scene.add(parent)
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    const resolve = () => child
    const input = () => selectionInput({ partIds: ['child'], resolve })
    reconciler.reconcile(input())
    const helper = groupFor(scene, 'SelectionOutline')!
      .children[0] as THREE.BoxHelper

    parent.position.x = 20
    parent.rotation.z = Math.PI / 2
    expect(reconciler.refresh(input()).refreshed).toBe(true)
    expect(helperPositions(helper)).toEqual(freshBoxPositions(child))
  })

  it('undo membership restore: removed entry disposed once, re-added entry rebuilt, others retained', () => {
    const scene = new THREE.Scene()
    const a = makeMesh()
    const b = makeMesh(4)
    scene.add(a, b)
    const objects = new Map([
      ['a', a],
      ['b', b],
    ])
    const resolve = (id: string) => objects.get(id)
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    const input = (ids: string[]) =>
      selectionInput({ partIds: ids, primaryPartId: ids.at(-1) ?? null, resolve })
    reconciler.reconcile(input(['a', 'b']))
    const group = groupFor(scene, 'SelectionOutline')!
    const [helperA, helperB] = group.children as THREE.BoxHelper[]
    const geoDisposeB = vi.spyOn(helperB.geometry, 'dispose')
    const matDisposeB = vi.spyOn(helperB.material as THREE.Material, 'dispose')

    // Undo removes b from the selection.
    expect(reconciler.reconcile(input(['a']))).toEqual(['a'])
    expect(geoDisposeB).toHaveBeenCalledTimes(1)
    expect(matDisposeB).toHaveBeenCalledTimes(1)
    expect(group.children).toEqual([helperA])

    // Redo restores membership: a is retained, b is a fresh helper.
    expect(reconciler.reconcile(input(['a', 'b']))).toEqual(['a', 'b'])
    expect(group.children[0]).toBe(helperA)
    expect(group.children[1]).not.toBe(helperB)
    expect(geoDisposeB).toHaveBeenCalledTimes(1)
  })

  it('same-ID replacement rebuilds only that entry and disposes the old helper once', () => {
    const scene = new THREE.Scene()
    const original = makeMesh(0)
    const other = makeMesh(5)
    scene.add(original, other)
    const objects = new Map<string, THREE.Object3D>([
      ['a', original],
      ['b', other],
    ])
    const resolve = (id: string) => objects.get(id)
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    const input = () =>
      selectionInput({ partIds: ['a', 'b'], primaryPartId: 'b', resolve })
    reconciler.reconcile(input())
    const group = groupFor(scene, 'SelectionOutline')!
    const [oldHelperA, helperB] = group.children as THREE.BoxHelper[]
    const geoDispose = vi.spyOn(oldHelperA.geometry, 'dispose')
    const matDispose = vi.spyOn(oldHelperA.material as THREE.Material, 'dispose')
    const before = { ...reconciler.stats }

    // Project replacement / undo swaps the Three object behind id 'a'.
    const replacement = makeMesh(100)
    scene.add(replacement)
    objects.set('a', replacement)
    const result = reconciler.refresh(input())

    expect(result.refreshed).toBe(false)
    expect(geoDispose).toHaveBeenCalledTimes(1)
    expect(matDispose).toHaveBeenCalledTimes(1)
    expect(reconciler.stats.partHelpersCreated).toBe(before.partHelpersCreated + 1)
    expect(group.children[1]).toBe(helperB)
    expect(group.children[0]).not.toBe(oldHelperA)
    expect(helperPositions(group.children[0] as THREE.BoxHelper)).toEqual(
      freshBoxPositions(replacement),
    )
  })

  it('masked refresh is skipped and reveal forces fresh bounds (no stale boxes)', () => {
    const scene = new THREE.Scene()
    const a = makeMesh(0)
    scene.add(a)
    const resolve = () => a
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    const input = (visible: boolean) =>
      selectionInput({ partIds: ['a'], resolve, visible })
    reconciler.reconcile(input(true))
    const helper = groupFor(scene, 'SelectionOutline')!
      .children[0] as THREE.BoxHelper
    const stalePositions = helperPositions(helper)

    reconciler.setGroupVisible(false)
    a.position.x = 50
    const masked = reconciler.refresh(input(false))
    expect(masked.refreshed).toBe(false)
    expect(helperPositions(helper)).toEqual(stalePositions)
    expect(reconciler.isStale).toBe(true)

    expect(reconciler.revealIfStale()).toBe(true)
    reconciler.setGroupVisible(true)
    expect(helperPositions(helper)).toEqual(freshBoxPositions(a))
    expect(helperPositions(helper)).not.toEqual(stalePositions)
  })

  it('O1 minor1: masked reconcile is fresh (not stale); visible refresh clears stale', () => {
    const scene = new THREE.Scene()
    const a = makeMesh(0)
    scene.add(a)
    const resolve = () => a
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    const input = (visible: boolean) =>
      selectionInput({ partIds: ['a'], resolve, visible })

    // Masked reconcile computes fresh bounds at reconcile time, so it must
    // NOT be marked stale: reveal owes no second reconcile.
    reconciler.reconcile(input(false))
    expect(reconciler.isStale).toBe(false)
    const helper = groupFor(scene, 'SelectionOutline')!
      .children[0] as THREE.BoxHelper
    expect(helperPositions(helper)).toEqual(freshBoxPositions(a))
    const updateSpy = vi.spyOn(helper, 'update')
    const before = { ...reconciler.stats }
    expect(reconciler.revealIfStale()).toBe(false)
    expect(updateSpy).not.toHaveBeenCalled()
    expect(reconciler.stats).toEqual(before)
    expect(groupFor(scene, 'SelectionOutline')!.children[0]).toBe(helper)

    // A masked refresh (skipped work) marks stale; a subsequent successful
    // visible refresh clears it, so reveal again owes nothing.
    a.position.x = 42
    reconciler.refresh(input(false))
    expect(reconciler.isStale).toBe(true)
    expect(reconciler.refresh(input(true)).refreshed).toBe(true)
    expect(reconciler.isStale).toBe(false)
    updateSpy.mockClear()
    const beforeReveal = { ...reconciler.stats }
    expect(reconciler.revealIfStale()).toBe(false)
    expect(updateSpy).not.toHaveBeenCalled()
    expect(reconciler.stats).toEqual(beforeReveal)
    expect(helperPositions(helper)).toEqual(freshBoxPositions(a))

    // Contact reconciler shares the semantics.
    const contact = new ContactOutlineReconciler(scene, {
      color: 0xff4d4d,
      renderOrder: 11,
    })
    contact.reconcile(['a', 'a'], resolve, false)
    expect(contact.isStale).toBe(false)
    expect(contact.revealIfStale()).toBe(false)
    contact.refresh(['a', 'a'], resolve, false)
    expect(contact.isStale).toBe(true)
    expect(contact.refresh(['a', 'a'], resolve, true).refreshed).toBe(true)
    expect(contact.isStale).toBe(false)
    expect(contact.revealIfStale()).toBe(false)
  })

  it('O1 minor2: a throwing geometry.dispose does not skip material, stats, or remaining entries', () => {
    const scene = new THREE.Scene()
    const a = makeMesh()
    const b = makeMesh(3)
    scene.add(a, b)
    const objects = new Map([
      ['a', a],
      ['b', b],
    ])
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    reconciler.reconcile(
      selectionInput({ partIds: ['a', 'b'], resolve: (id) => objects.get(id) }),
    )
    const helpers = groupFor(scene, 'SelectionOutline')!
      .children as THREE.BoxHelper[]
    const throwingGeo = vi
      .spyOn(helpers[0].geometry, 'dispose')
      .mockImplementationOnce(() => {
        throw new Error('geometry dispose boom')
      })
    const matA = vi.spyOn(helpers[0].material as THREE.Material, 'dispose')
    const geoB = vi.spyOn(helpers[1].geometry, 'dispose')
    const matB = vi.spyOn(helpers[1].material as THREE.Material, 'dispose')

    // Per-entry failures are swallowed: clear() completes all entries.
    expect(() => reconciler.clear()).not.toThrow()
    expect(throwingGeo).toHaveBeenCalledTimes(1)
    expect(matA).toHaveBeenCalledTimes(1)
    expect(geoB).toHaveBeenCalledTimes(1)
    expect(matB).toHaveBeenCalledTimes(1)
    expect(reconciler.stats.helpersDisposed).toBe(2)
    expect(reconciler.stats.geometriesDisposed).toBe(2)
    expect(reconciler.stats.materialsDisposed).toBe(2)
    expect(groupFor(scene, 'SelectionOutline')).toBeUndefined()
    // Idempotent even after the throwing entry.
    expect(() => reconciler.clear()).not.toThrow()
    expect(reconciler.stats.helpersDisposed).toBe(2)
  })

  it('O1 minor4: helper clear never disposes shared scene geometry/material', () => {
    const scene = new THREE.Scene()
    const sharedGeometry = new THREE.BoxGeometry(2, 1, 1)
    const sharedMaterial = new THREE.MeshBasicMaterial({ color: 0x336699 })
    const a = new THREE.Mesh(sharedGeometry, sharedMaterial)
    const b = new THREE.Mesh(sharedGeometry, sharedMaterial)
    b.position.x = 4
    scene.add(a, b)
    const sharedGeoDispose = vi.spyOn(sharedGeometry, 'dispose')
    const sharedMatDispose = vi.spyOn(sharedMaterial, 'dispose')

    const objects = new Map<string, THREE.Object3D>([
      ['a', a],
      ['b', b],
    ])
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    reconciler.reconcile(
      selectionInput({ partIds: ['a', 'b'], resolve: (id) => objects.get(id) }),
    )
    // Helpers own their own geometry/material, distinct from the scene's.
    for (const helper of groupFor(scene, 'SelectionOutline')!
      .children as THREE.BoxHelper[]) {
      expect(helper.geometry).not.toBe(sharedGeometry)
      expect(helper.material).not.toBe(sharedMaterial)
    }
    reconciler.clear()
    expect(sharedGeoDispose).not.toHaveBeenCalled()
    expect(sharedMatDispose).not.toHaveBeenCalled()
    // Shared resources remain usable after helper teardown.
    expect(sharedGeometry.boundingBox).toBeDefined()
    a.geometry.computeBoundingBox()
    expect(a.geometry.boundingBox).not.toBeNull()
  })

  it('group selection: retained Box3Helper refreshed in place; membership drift rebuilds', () => {
    const scene = new THREE.Scene()
    const a = makeMesh(0)
    const b = makeMesh(6)
    scene.add(a, b)
    const members = new Map([
      ['a', a],
      ['b', b],
    ])
    const computeGroupBox: ComputeGroupBox = (box) => {
      box.makeEmpty()
      const objects = [...members.values()]
      for (const object of objects) {
        object.updateMatrixWorld(true)
        box.expandByObject(object)
      }
      return { partIds: [...members.keys()], objects }
    }
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    const input = () =>
      selectionInput({
        groupId: 'g1',
        resolve: (id) => members.get(id),
        computeGroupBox,
      })
    expect(reconciler.reconcile(input())).toEqual(['a', 'b'])
    const group = groupFor(scene, 'SelectionOutline')!
    const helper = group.children[0] as THREE.Box3Helper
    const before = { ...reconciler.stats }

    b.position.x = 30
    expect(reconciler.refresh(input()).refreshed).toBe(true)
    expect(reconciler.stats.box3HelpersCreated).toBe(before.box3HelpersCreated)
    expect(reconciler.stats.helpersDisposed).toBe(before.helpersDisposed)
    expect(group.children[0]).toBe(helper)
    expect(helper.box).toEqual(new THREE.Box3().setFromObject(a).union(new THREE.Box3().setFromObject(b)))

    // Changed group membership rebuilds the single box helper.
    members.delete('b')
    expect(reconciler.refresh(input()).refreshed).toBe(false)
    expect(reconciler.outlinedPartIds).toEqual(['a'])
    expect(reconciler.stats.helpersDisposed).toBe(before.helpersDisposed + 1)
  })

  it('clear disposes every owned resource exactly once and is idempotent', () => {
    const scene = new THREE.Scene()
    const a = makeMesh()
    const b = makeMesh(3)
    scene.add(a, b)
    const objects = new Map([
      ['a', a],
      ['b', b],
    ])
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    reconciler.reconcile(
      selectionInput({
        partIds: ['a', 'b'],
        resolve: (id) => objects.get(id),
      }),
    )
    const helpers = groupFor(scene, 'SelectionOutline')!
      .children as THREE.BoxHelper[]
    const spies = helpers.map((h) => ({
      geo: vi.spyOn(h.geometry, 'dispose'),
      mat: vi.spyOn(h.material as THREE.Material, 'dispose'),
    }))

    reconciler.clear()
    reconciler.clear()
    for (const spy of spies) {
      expect(spy.geo).toHaveBeenCalledTimes(1)
      expect(spy.mat).toHaveBeenCalledTimes(1)
    }
    expect(groupFor(scene, 'SelectionOutline')).toBeUndefined()
    expect(reconciler.stats.helpersDisposed).toBe(2)
    // Shared scene geometry/materials are never disposed by the reconciler.
    expect(a.geometry).toBeDefined()
  })

  it('reorder-only refresh retains helpers and restores child order', () => {
    const scene = new THREE.Scene()
    const a = makeMesh()
    const b = makeMesh(3)
    scene.add(a, b)
    const objects = new Map([
      ['a', a],
      ['b', b],
    ])
    const resolve = (id: string) => objects.get(id)
    const reconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    reconciler.reconcile(
      selectionInput({ partIds: ['a', 'b'], resolve }),
    )
    const group = groupFor(scene, 'SelectionOutline')!
    const [helperA, helperB] = group.children as THREE.BoxHelper[]
    const before = { ...reconciler.stats }
    const result = reconciler.refresh(
      selectionInput({ partIds: ['b', 'a'], resolve }),
    )
    expect(result.refreshed).toBe(true)
    expect(reconciler.stats.partHelpersCreated).toBe(before.partHelpersCreated)
    expect(group.children).toEqual([helperB, helperA])
  })
})

describe('ContactOutlineReconciler pose refresh (O1)', () => {
  it('pair swap and successive poses retain Box3Helpers with fresh bounds', () => {
    const scene = new THREE.Scene()
    const a = makeMesh(0)
    const b = makeMesh(8)
    scene.add(a, b)
    const objects = new Map<string, THREE.Object3D>([
      ['a', a],
      ['b', b],
    ])
    const resolve = (id: string) => objects.get(id)
    const reconciler = new ContactOutlineReconciler(scene, {
      color: 0xff4d4d,
      renderOrder: 11,
    })
    reconciler.reconcile(['a', 'b'], resolve, true)
    const group = groupFor(scene, 'IntersectionHighlight')!
    const [helperA, helperB] = group.children as THREE.Box3Helper[]
    expect(helperA.renderOrder).toBe(11)
    const before = { ...reconciler.stats }

    a.position.x = 40
    expect(reconciler.refresh(['a', 'b'], resolve, true).refreshed).toBe(true)
    expect(reconciler.stats.box3HelpersCreated).toBe(before.box3HelpersCreated)
    expect(reconciler.stats.helpersDisposed).toBe(before.helpersDisposed)
    expect(helperA.box).toEqual(new THREE.Box3().setFromObject(a))

    // Pair swap: same helpers, swapped order, zero churn.
    expect(reconciler.refresh(['b', 'a'], resolve, true).refreshed).toBe(true)
    expect(group.children).toEqual([helperB, helperA])
    expect(reconciler.stats.box3HelpersCreated).toBe(before.box3HelpersCreated)

    // Same-ID replacement rebuilds only that entry.
    const replacement = makeMesh(-20)
    scene.add(replacement)
    objects.set('a', replacement)
    const geoDispose = vi.spyOn(helperA.geometry, 'dispose')
    expect(reconciler.refresh(['b', 'a'], resolve, true).refreshed).toBe(false)
    expect(geoDispose).toHaveBeenCalledTimes(1)
    expect(group.children[0]).toBe(helperB)
    expect(group.children[1]).not.toBe(helperA)
  })

  it('clearing the pair disposes exactly once; null pair allocates nothing', () => {
    const scene = new THREE.Scene()
    const a = makeMesh()
    scene.add(a)
    const reconciler = new ContactOutlineReconciler(scene, {
      color: 0xff4d4d,
      renderOrder: 11,
    })
    reconciler.reconcile(null, () => a, true)
    expect(reconciler.stats.groupsCreated).toBe(0)
    reconciler.reconcile(['a', 'a'], () => a, true)
    reconciler.clear()
    reconciler.clear()
    expect(reconciler.stats.helpersDisposed).toBe(1)
    expect(groupFor(scene, 'IntersectionHighlight')).toBeUndefined()
  })

  it('masked pair reveal recomputes bounds', () => {
    const scene = new THREE.Scene()
    const a = makeMesh(0)
    const b = makeMesh(2)
    scene.add(a, b)
    const objects = new Map<string, THREE.Object3D>([
      ['a', a],
      ['b', b],
    ])
    const resolve = (id: string) => objects.get(id)
    const reconciler = new ContactOutlineReconciler(scene, {
      color: 0xff4d4d,
      renderOrder: 11,
    })
    reconciler.reconcile(['a', 'b'], resolve, true)
    const helperA = groupFor(scene, 'IntersectionHighlight')!
      .children[0] as THREE.Box3Helper
    const stale = helperA.box.clone()
    reconciler.setGroupVisible(false)
    a.position.x = 99
    reconciler.refresh(['a', 'b'], resolve, false)
    expect(reconciler.revealIfStale()).toBe(true)
    expect(helperA.box).toEqual(new THREE.Box3().setFromObject(a))
    expect(helperA.box).not.toEqual(stale)
  })
})

describe('O1 steady-tick timing controls (0/1/100/305, group, pair)', () => {
  function median(values: number[]): number {
    const sorted = [...values].sort((x, y) => x - y)
    return sorted[Math.floor(sorted.length / 2)]
  }
  function p95(values: number[]): number {
    const sorted = [...values].sort((x, y) => x - y)
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]
  }
  function timeIt(fn: () => void, iterations = 31): { median: number; p95: number } {
    fn() // warmup
    const samples: number[] = []
    for (let i = 0; i < iterations; i++) {
      const start = performance.now()
      fn()
      samples.push(performance.now() - start)
    }
    return { median: median(samples), p95: p95(samples) }
  }

  it('reports median/p95 update vs clear-and-rebuild per selection size', () => {
    const scene = new THREE.Scene()
    const sharedGeometry = new THREE.BoxGeometry(1, 1, 1)
    const objects = new Map<string, THREE.Object3D>()
    for (let i = 0; i < 305; i++) {
      const mesh = new THREE.Mesh(sharedGeometry)
      mesh.position.set(i * 2, i % 7, 0)
      scene.add(mesh)
      objects.set(`p${i}`, mesh)
    }
    const resolve = (id: string) => objects.get(id)
    const report: Record<string, unknown> = {}

    for (const size of [0, 1, 100, 305]) {
      const ids = Array.from({ length: size }, (_, i) => `p${i}`)
      const reconciler = new SelectionOutlineReconciler(scene, {
        color: 0xffc857,
        renderOrder: 10,
      })
      const input = () => selectionInput({ partIds: ids, resolve })
      reconciler.reconcile(input())
      const before = { ...reconciler.stats }
      const update = timeIt(() => {
        for (const object of objects.values()) object.position.x += 0.001
        reconciler.refresh(input())
      })
      // Zero-alloc gate on every steady tick (checked across all samples).
      expect(reconciler.stats.partHelpersCreated).toBe(before.partHelpersCreated)
      expect(reconciler.stats.helpersDisposed).toBe(before.helpersDisposed)
      expect(reconciler.stats.groupsCreated).toBe(before.groupsCreated)

      // Clear-and-rebuild control: fresh BoxHelper per part per tick.
      const rebuild = timeIt(() => {
        const helpers = ids.map((id) => new THREE.BoxHelper(objects.get(id)!))
        for (const helper of helpers) {
          helper.geometry.dispose()
          ;(helper.material as THREE.Material).dispose()
        }
      })
      report[`sel${size}`] = { update, rebuild }
      if (size === 305) {
        expect(update.median).toBeLessThan(rebuild.median)
      }
      reconciler.clear()
    }

    // Group control: one retained Box3Helper vs rebuild per tick.
    const groupReconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    const allIds = [...objects.keys()]
    const computeGroupBox: ComputeGroupBox = (box) => {
      box.makeEmpty()
      const objs = allIds.map((id) => objects.get(id)!)
      for (const object of objs) {
        object.updateMatrixWorld(true)
        box.expandByObject(object)
      }
      return { partIds: allIds, objects: objs }
    }
    const groupInput = () =>
      selectionInput({ groupId: 'all', resolve, computeGroupBox })
    groupReconciler.reconcile(groupInput())
    const groupBefore = { ...groupReconciler.stats }
    const groupUpdate = timeIt(() => groupReconciler.refresh(groupInput()))
    expect(groupReconciler.stats.box3HelpersCreated).toBe(groupBefore.box3HelpersCreated)
    expect(groupReconciler.stats.helpersDisposed).toBe(groupBefore.helpersDisposed)
    const groupRebuild = timeIt(() => {
      const box = new THREE.Box3()
      computeGroupBox(box)
      const helper = new THREE.Box3Helper(box)
      helper.geometry.dispose()
      ;(helper.material as THREE.Material).dispose()
    })
    report.group305 = { update: groupUpdate, rebuild: groupRebuild }
    groupReconciler.clear()

    // Confirmed-pair control.
    const contact = new ContactOutlineReconciler(scene, {
      color: 0xff4d4d,
      renderOrder: 11,
    })
    contact.reconcile(['p0', 'p1'], resolve, true)
    const pairBefore = { ...contact.stats }
    const pairUpdate = timeIt(() => contact.refresh(['p0', 'p1'], resolve, true))
    expect(contact.stats.box3HelpersCreated).toBe(pairBefore.box3HelpersCreated)
    expect(contact.stats.helpersDisposed).toBe(pairBefore.helpersDisposed)
    const pairRebuild = timeIt(() => {
      for (const id of ['p0', 'p1']) {
        const helper = new THREE.Box3Helper(
          new THREE.Box3().setFromObject(objects.get(id)!),
        )
        helper.geometry.dispose()
        ;(helper.material as THREE.Material).dispose()
      }
    })
    report.pair = { update: pairUpdate, rebuild: pairRebuild }
    contact.clear()

    // eslint-disable-next-line no-console
    console.log(`O1-TIMING ${JSON.stringify(report)}`)
  }, 60_000)
})
