import * as THREE from 'three'
import { selectionOutlinePartIds } from './partSelection'

/**
 * O1 (lowpoly-modler-ncvw.5): membership reconciliation is separated from
 * pose refresh for selection/contact outline helpers.
 *
 * Reconcile runs on structural changes (selection/document/visibility):
 * entries are matched by part id AND actual Three object identity, retained
 * helpers keep their identity, removed/replaced entries are disposed exactly
 * once (only helper-owned geometry/material — never shared scene resources),
 * and new entries are created only for ids/objects that are genuinely new.
 *
 * Pose refresh runs per tick while membership is unchanged: retained
 * BoxHelpers get `update()`, retained Box3Helpers get recomputed bounds
 * copied into their existing box. It allocates no helpers, geometries,
 * materials or groups; on any identity/membership mismatch it falls back to
 * a full reconcile (the retained clear-and-rebuild behaviour).
 *
 * While masked (overlay selection hidden) pose refresh is skipped and the
 * reconciler is marked stale; reveal (`revealIfStale`) forces a fresh
 * reconciliation from the last inputs so no stale box shows. A reconcile
 * computes fresh bounds even while masked and is therefore never stale,
 * and a successful visible refresh clears any stale flag.
 */

export interface OutlineReconcilerStats {
  partHelpersCreated: number
  box3HelpersCreated: number
  groupsCreated: number
  helpersDisposed: number
  geometriesDisposed: number
  materialsDisposed: number
  groupsRemoved: number
}

export type ResolvePartObject = (partId: string) => THREE.Object3D | undefined

export interface GroupBoxComputeResult {
  partIds: readonly string[]
  objects: readonly THREE.Object3D[]
}

/** Fill `box` with the group's current world bounds; null = empty group. */
export type ComputeGroupBox = (
  box: THREE.Box3,
) => GroupBoxComputeResult | null

export interface SelectionReconcileInput {
  partIds: readonly string[]
  primaryPartId: string | null
  groupId: string | null
  resolve: ResolvePartObject
  computeGroupBox: ComputeGroupBox
  visible: boolean
}

export interface RefreshResult {
  /** True when the fast path handled the tick with zero helper churn. */
  refreshed: boolean
  partIds: readonly string[]
}

interface PartEntry {
  object: THREE.Object3D
  helper: THREE.BoxHelper
  disposed: boolean
}

interface Box3Entry {
  box: THREE.Box3
  helper: THREE.Box3Helper
  disposed: boolean
}

interface ContactEntry {
  object: THREE.Object3D
  box: THREE.Box3
  helper: THREE.Box3Helper
  disposed: boolean
}

interface GroupEntry extends Box3Entry {
  groupId: string
  memberIds: readonly string[]
  memberObjects: readonly THREE.Object3D[]
}

function styleHelper(
  helper: THREE.BoxHelper | THREE.Box3Helper,
  renderOrder: number,
): void {
  const material = helper.material as THREE.LineBasicMaterial
  material.depthTest = false
  material.transparent = true
  material.opacity = 0.95
  helper.renderOrder = renderOrder
}

function sameSequence(
  a: readonly string[],
  b: readonly string[],
): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i])
}

function sameObjects(
  a: readonly THREE.Object3D[],
  b: readonly THREE.Object3D[],
): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i])
}

class OutlineGroupHost {
  readonly stats: OutlineReconcilerStats = {
    partHelpersCreated: 0,
    box3HelpersCreated: 0,
    groupsCreated: 0,
    helpersDisposed: 0,
    geometriesDisposed: 0,
    materialsDisposed: 0,
    groupsRemoved: 0,
  }
  protected group: THREE.Group | null = null
  protected visible = true
  /** Pose moved while masked; a fresh reconcile is owed before reveal. */
  protected stale = false

  constructor(
    private readonly host: THREE.Object3D,
    private readonly groupName: string,
  ) {}

  protected ensureGroup(): THREE.Group {
    if (this.group === null) {
      this.group = new THREE.Group()
      this.group.name = this.groupName
      this.group.visible = this.visible
      this.host.add(this.group)
      this.stats.groupsCreated += 1
    }
    return this.group
  }

  /** Drop the group from the host once it holds no helpers. */
  protected releaseGroupIfEmpty(): void {
    if (this.group !== null && this.group.children.length === 0) {
      this.host.remove(this.group)
      this.group = null
      this.stats.groupsRemoved += 1
    }
  }

  /** Reorder existing children to `desired` without disposing anything. */
  protected orderChildren(desired: readonly THREE.Object3D[]): void {
    if (this.group === null) return
    const current = this.group.children
    const already =
      current.length === desired.length &&
      current.every((child, i) => child === desired[i])
    if (already) return
    for (const child of [...current]) this.group.remove(child)
    for (const child of desired) this.group.add(child)
  }

  protected disposeHelper(
    entry: { helper: THREE.BoxHelper | THREE.Box3Helper; disposed: boolean },
  ): void {
    if (entry.disposed) return
    entry.disposed = true
    // Per-resource isolation: a throwing dispose must not skip the other
    // resource, the stats, or (via clearEntries) the remaining entries.
    // Errors are swallowed per entry so teardown always completes.
    try {
      this.group?.remove(entry.helper)
    } catch {
      // Detach failure must not block resource disposal.
    }
    try {
      entry.helper.geometry.dispose()
    } catch {
      // Continue to material disposal and stats below.
    } finally {
      this.stats.geometriesDisposed += 1
    }
    try {
      const material = entry.helper.material as THREE.Material
      material.dispose()
    } catch {
      // Continue to stats below.
    } finally {
      this.stats.materialsDisposed += 1
    }
    this.stats.helpersDisposed += 1
  }

  /** Set group visibility without touching bounds; see revealIfStale. */
  setGroupVisible(visible: boolean): void {
    this.visible = visible
    if (this.group !== null) this.group.visible = visible
  }

  get isStale(): boolean {
    return this.stale
  }

  /** Dispose every helper exactly once and detach the group. */
  clearEntries(entries: Iterable<{ disposed: boolean; helper: THREE.BoxHelper | THREE.Box3Helper }>): void {
    try {
      for (const entry of [...entries]) {
        try {
          this.disposeHelper(entry)
        } catch {
          // disposeHelper already isolates per-resource failures; this
          // guards any unexpected throw so remaining entries still clear.
        }
      }
    } finally {
      this.releaseGroupIfEmpty()
      this.stale = false
    }
  }
}

export class SelectionOutlineReconciler extends OutlineGroupHost {
  private readonly parts = new Map<string, PartEntry>()
  private groupEntry: GroupEntry | null = null
  private outlined: readonly string[] = []
  private lastInput: SelectionReconcileInput | null = null

  constructor(
    host: THREE.Object3D,
    private readonly options: { color: number; renderOrder: number },
  ) {
    super(host, 'SelectionOutline')
  }

  get outlinedPartIds(): readonly string[] {
    return this.outlined
  }

  reconcile(input: SelectionReconcileInput): readonly string[] {
    this.lastInput = input
    this.visible = input.visible
    const outlineIds = selectionOutlinePartIds({
      selectedPartIds: input.partIds,
      primaryPartId: input.primaryPartId,
    })

    if (outlineIds.length > 0) {
      if (this.groupEntry !== null) {
        this.disposeHelper(this.groupEntry)
        this.groupEntry = null
      }
      const desired: THREE.Object3D[] = []
      const outlined: string[] = []
      const wanted = new Set(outlineIds)
      for (const partId of [...this.parts.keys()]) {
        if (!wanted.has(partId)) {
          const entry = this.parts.get(partId)!
          this.parts.delete(partId)
          this.disposeHelper(entry)
        }
      }
      for (const partId of outlineIds) {
        const object = input.resolve(partId)
        if (object === undefined) {
          const stale = this.parts.get(partId)
          if (stale !== undefined) {
            this.parts.delete(partId)
            this.disposeHelper(stale)
          }
          continue
        }
        let entry = this.parts.get(partId)
        if (entry !== undefined && entry.object !== object) {
          // Same id, replaced Three object (undo/import/replacement):
          // the retained helper tracks the dead object, so rebuild it.
          this.parts.delete(partId)
          this.disposeHelper(entry)
          entry = undefined
        }
        if (entry === undefined) {
          const helper = new THREE.BoxHelper(object, this.options.color)
          styleHelper(helper, this.options.renderOrder)
          entry = { object, helper, disposed: false }
          this.parts.set(partId, entry)
          this.stats.partHelpersCreated += 1
        } else {
          entry.helper.update()
        }
        desired.push(entry.helper)
        outlined.push(partId)
      }
      if (desired.length > 0) {
        this.ensureGroup()
        this.orderChildren(desired)
      }
      this.releaseGroupIfEmpty()
      this.outlined = outlined
    } else if (input.groupId !== null) {
      for (const [partId, entry] of [...this.parts]) {
        this.parts.delete(partId)
        this.disposeHelper(entry)
      }
      const box = this.groupEntry?.box ?? new THREE.Box3()
      const computed = input.computeGroupBox(box)
      if (computed === null) {
        if (this.groupEntry !== null) {
          this.disposeHelper(this.groupEntry)
          this.groupEntry = null
        }
        this.releaseGroupIfEmpty()
        this.outlined = []
      } else if (
        this.groupEntry !== null &&
        this.groupEntry.groupId === input.groupId &&
        sameSequence(this.groupEntry.memberIds, computed.partIds) &&
        sameObjects(this.groupEntry.memberObjects, computed.objects)
      ) {
        this.groupEntry.helper.updateMatrixWorld(true)
        this.outlined = computed.partIds
      } else {
        if (this.groupEntry !== null) this.disposeHelper(this.groupEntry)
        const helper = new THREE.Box3Helper(box, this.options.color)
        styleHelper(helper, this.options.renderOrder)
        this.groupEntry = {
          groupId: input.groupId,
          memberIds: [...computed.partIds],
          memberObjects: [...computed.objects],
          box,
          helper,
          disposed: false,
        }
        this.stats.box3HelpersCreated += 1
        this.ensureGroup().add(helper)
        this.outlined = computed.partIds
      }
    } else {
      this.clear()
    }
    // Reconcile just computed fresh bounds (masked or not), so no
    // reveal-reconcile is owed; only a masked refresh that skips work
    // (below) may set stale.
    this.stale = false
    return this.outlined
  }

  /**
   * Steady-pose fast path. Masked ticks only mark stale. Any membership or
   * object-identity drift falls back to `reconcile` (clear-and-rebuild for
   * that entry) and reports `refreshed: false`.
   */
  refresh(input: SelectionReconcileInput): RefreshResult {
    this.lastInput = input
    if (!input.visible) {
      if (this.parts.size > 0 || this.groupEntry !== null) this.stale = true
      return { refreshed: false, partIds: this.outlined }
    }
    const outlineIds = selectionOutlinePartIds({
      selectedPartIds: input.partIds,
      primaryPartId: input.primaryPartId,
    })
    if (outlineIds.length > 0) {
      if (this.groupEntry !== null || this.parts.size !== outlineIds.length) {
        return { refreshed: false, partIds: this.reconcile(input) }
      }
      const desired: THREE.Object3D[] = []
      for (const partId of outlineIds) {
        const entry = this.parts.get(partId)
        const object = input.resolve(partId)
        if (entry === undefined || object === undefined || entry.object !== object) {
          return { refreshed: false, partIds: this.reconcile(input) }
        }
        entry.helper.update()
        desired.push(entry.helper)
      }
      this.orderChildren(desired)
      this.outlined = outlineIds
      this.stale = false
      return { refreshed: true, partIds: this.outlined }
    }
    if (input.groupId !== null) {
      // Group bounds depend on every member object; recompute into the
      // retained box and rebuild only if membership/identity drifted.
      const entry = this.groupEntry
      if (entry === null || entry.groupId !== input.groupId) {
        return { refreshed: false, partIds: this.reconcile(input) }
      }
      const computed = input.computeGroupBox(entry.box)
      if (
        computed === null ||
        !sameSequence(entry.memberIds, computed.partIds) ||
        !sameObjects(entry.memberObjects, computed.objects)
      ) {
        return { refreshed: false, partIds: this.reconcile(input) }
      }
      entry.helper.updateMatrixWorld(true)
      this.outlined = computed.partIds
      this.stale = false
      return { refreshed: true, partIds: this.outlined }
    }
    if (this.parts.size > 0 || this.groupEntry !== null) {
      return { refreshed: false, partIds: this.reconcile(input) }
    }
    this.outlined = []
    this.stale = false
    return { refreshed: true, partIds: this.outlined }
  }

  /** Reveal hook: fresh reconcile from the last inputs when stale. */
  revealIfStale(): boolean {
    if (!this.stale || this.lastInput === null) return false
    this.stale = false
    this.reconcile({ ...this.lastInput, visible: true })
    return true
  }

  clear(): void {
    const entries: { disposed: boolean; helper: THREE.BoxHelper | THREE.Box3Helper }[] = [...this.parts.values()]
    this.parts.clear()
    if (this.groupEntry !== null) entries.push(this.groupEntry)
    this.groupEntry = null
    this.outlined = []
    this.clearEntries(entries)
  }
}

export class ContactOutlineReconciler extends OutlineGroupHost {
  private readonly entries = new Map<string, ContactEntry>()
  private lastPair: readonly [string, string] | null = null
  private lastResolve: ResolvePartObject | null = null

  constructor(
    host: THREE.Object3D,
    private readonly options: { color: number; renderOrder: number },
  ) {
    super(host, 'IntersectionHighlight')
  }

  private entryFor(
    partId: string,
    object: THREE.Object3D,
  ): ContactEntry {
    const existing = this.entries.get(partId)
    if (existing !== undefined && existing.object === object) return existing
    if (existing !== undefined) {
      this.entries.delete(partId)
      this.disposeHelper(existing)
    }
    object.updateMatrixWorld(true)
    const box = new THREE.Box3().setFromObject(object)
    const helper = new THREE.Box3Helper(box, this.options.color)
    styleHelper(helper, this.options.renderOrder)
    const entry: ContactEntry = { object, box, helper, disposed: false }
    this.entries.set(partId, entry)
    this.stats.box3HelpersCreated += 1
    return entry
  }

  reconcile(
    pair: readonly [string, string] | null,
    resolve: ResolvePartObject,
    visible: boolean,
  ): void {
    this.lastPair = pair
    this.lastResolve = resolve
    this.visible = visible
    if (pair === null) {
      this.clear()
      return
    }
    const wanted = new Set(pair)
    for (const [partId, entry] of [...this.entries]) {
      if (!wanted.has(partId)) {
        this.entries.delete(partId)
        this.disposeHelper(entry)
      }
    }
    const desired: THREE.Object3D[] = []
    for (const partId of pair) {
      const object = resolve(partId)
      if (object === undefined) {
        const entry = this.entries.get(partId)
        if (entry !== undefined) {
          this.entries.delete(partId)
          this.disposeHelper(entry)
        }
        continue
      }
      const entry = this.entryFor(partId, object)
      // Refresh bounds into the retained box (entryFor already did on create).
      entry.box.setFromObject(object)
      entry.helper.updateMatrixWorld(true)
      desired.push(entry.helper)
    }
    if (desired.length > 0) {
      this.ensureGroup()
      this.orderChildren(desired)
    }
    this.releaseGroupIfEmpty()
    // Fresh bounds were just computed above; see Selection reconcile.
    this.stale = false
  }

  refresh(
    pair: readonly [string, string] | null,
    resolve: ResolvePartObject,
    visible: boolean,
  ): RefreshResult {
    this.lastPair = pair
    this.lastResolve = resolve
    if (!visible) {
      if (this.entries.size > 0) this.stale = true
      return { refreshed: false, partIds: pair ?? [] }
    }
    if (pair === null) {
      if (this.entries.size > 0) {
        this.reconcile(pair, resolve, visible)
        return { refreshed: false, partIds: [] }
      }
      this.stale = false
      return { refreshed: true, partIds: [] }
    }
    if (this.entries.size !== new Set(pair).size) {
      this.reconcile(pair, resolve, visible)
      return { refreshed: false, partIds: pair }
    }
    const desired: THREE.Object3D[] = []
    for (const partId of pair) {
      const entry = this.entries.get(partId)
      const object = resolve(partId)
      if (entry === undefined || object === undefined || entry.object !== object) {
        this.reconcile(pair, resolve, visible)
        return { refreshed: false, partIds: pair }
      }
      entry.box.setFromObject(object)
      entry.helper.updateMatrixWorld(true)
      desired.push(entry.helper)
    }
    this.orderChildren(desired)
    this.stale = false
    return { refreshed: true, partIds: pair }
  }

  revealIfStale(): boolean {
    if (!this.stale || this.lastResolve === null) return false
    this.stale = false
    this.reconcile(this.lastPair, this.lastResolve, true)
    return true
  }

  clear(): void {
    const entries = [...this.entries.values()]
    this.entries.clear()
    this.clearEntries(entries)
  }
}
