/**
 * Selected-socket docking model for modular construction (2qk.2).
 *
 * Resolves the moving assembly and socket pair from the current editor
 * selection, lists the candidate sockets the pickers can offer, turns numeric
 * text fields into validated fit options, and builds the transient preview
 * document from the shared `socket-fit` plan. Pure and DOM-free; the React
 * panel and App wiring stay thin, and the edit itself still goes through the
 * revision-pinned `snap-sockets` command.
 */

import {
  socketOf,
  type AssetSocketRole,
  type GroupRecord,
  type NodeRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { collectGroupPartIds } from '../editor/groupNodes'
import type { PartViewState } from '../editor/editability'

/** Current editor selection used to seed the socket pickers. */
export interface SocketDockSelection {
  partId: string | null
  groupId: string | null
}

/** One socket the target picker can offer. */
export interface SocketDockSocket {
  id: string
  name: string
  role: AssetSocketRole
  spanM: number | null
}

/** One assembly the moving-root picker can offer. */
export interface SocketDockRoot {
  id: string
  name: string
  /** Sockets authored inside this assembly, in document order. */
  socketIds: string[]
  /** Parts that ride along with the assembly (hidden ones included). */
  partCount: number
  hiddenPartCount: number
  lockedPartCount: number
}

/** Everything the pickers need from one committed document. */
export interface SocketDockInventory {
  roots: SocketDockRoot[]
  sockets: SocketDockSocket[]
}

/** Validated options for one socket-fit preview or snap command. */
export interface SocketDockOptions {
  movingRootId: string
  movingSocketId: string
  targetSocketId: string
  /** Roll about the moving socket local +Y, degrees. */
  rollDegrees: number
  /** Clearance along the target socket local +Y, meters. */
  clearanceM: number
}

/** Numeric text draft owned by the panel. */
export interface SocketDockDraft {
  movingRootId: string
  movingSocketId: string
  targetSocketId: string
  rollDegrees: string
  clearance: string
}

/** Result shown beneath the pickers after a preview, apply or refusal. */
export interface SocketDockFeedback {
  ok: boolean
  message: string
  code?: string
  field?: string
  /** World distance the moving socket travels to mate. */
  distanceM?: number
  /** Degrees the moving assembly rotates to mate. */
  angleDegrees?: number
  /** Authored socket spans; difference is moving minus target. */
  span?: {
    movingM: number | null
    targetM: number | null
    differenceM: number | null
  }
  /** Verified post-fit world residual. */
  residual?: { distanceM: number; angleDegrees: number }
  /** False when the solved pose equals the committed pose. */
  changed?: boolean
}

/** How the current selection maps to a docking candidate. */
export type SocketDockResolution =
  | {
      status: 'ready'
      inventory: SocketDockInventory
      options: SocketDockOptions
      /** Set when the selection itself was reusable but needs a note. */
      note: string | null
    }
  | {
      status: 'stale'
      inventory: SocketDockInventory
      message: string
      /** Best-effort picker defaults; null when no assembly exists. */
      fallbackOptions: SocketDockOptions | null
    }
  | {
      status: 'no-sockets'
      inventory: SocketDockInventory
    }
  | {
      status: 'no-target'
      inventory: SocketDockInventory
      movingRootId: string
      movingSocketId: string
    }

/** Group ancestor ids of `nodeId`, nearest parent first (cycle-safe). */
function groupAncestorIds(
  document: ProjectDocument,
  nodeId: string,
): string[] {
  const groupsById = new Map(
    document.groups.map((group) => [group.id, group] as const),
  )
  const ids: string[] = []
  const seen = new Set<string>([nodeId])
  let current =
    groupsById.get(nodeId)?.parentGroupId ??
    document.parts.find((part) => part.id === nodeId)?.parentGroupId ??
    null
  while (current !== null && !seen.has(current)) {
    seen.add(current)
    ids.push(current)
    current = groupsById.get(current)?.parentGroupId ?? null
  }
  return ids
}

/** Every group and part id inside `rootId`, including the root. */
function subtreeNodeIds(
  document: ProjectDocument,
  rootId: string,
): Set<string> {
  const ids = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const group of document.groups) {
      if (group.parentGroupId === current && !ids.has(group.id)) {
        ids.add(group.id)
        queue.push(group.id)
      }
    }
    for (const part of document.parts) {
      if (part.parentGroupId === current && !ids.has(part.id)) {
        ids.add(part.id)
      }
    }
  }
  return ids
}

/** Read-only picker inventory: assemblies that carry sockets and every socket. */
export function socketDockInventory(
  document: ProjectDocument,
  viewState: PartViewState,
): SocketDockInventory {
  const sockets: SocketDockSocket[] = []
  for (const group of document.groups) {
    const socket = socketOf(group)
    if (socket === null) continue
    sockets.push({
      id: group.id,
      name: group.name,
      role: socket.role,
      spanM: socket.spanM ?? null,
    })
  }
  const roots: SocketDockRoot[] = []
  for (const group of document.groups) {
    if (socketOf(group) !== null) continue
    const subtree = subtreeNodeIds(document, group.id)
    const socketIds = sockets
      .filter((socket) => subtree.has(socket.id))
      .map((socket) => socket.id)
    if (socketIds.length === 0) continue
    const partIds = collectGroupPartIds(document, group.id)
    roots.push({
      id: group.id,
      name: group.name,
      socketIds,
      partCount: partIds.length,
      hiddenPartCount: partIds.filter((partId) =>
        viewState.hiddenPartIds.has(partId),
      ).length,
      lockedPartCount: partIds.filter((partId) =>
        viewState.lockedPartIds.has(partId),
      ).length,
    })
  }
  return { roots, sockets }
}

function rootById(
  inventory: SocketDockInventory,
  rootId: string,
): SocketDockRoot | null {
  return inventory.roots.find((root) => root.id === rootId) ?? null
}

/**
 * First target socket that does not travel with `rootId`, so an assembly never
 * docks to itself.
 */
export function socketDockTargetForRoot(
  document: ProjectDocument,
  inventory: SocketDockInventory,
  rootId: string,
  preferredTargetId?: string,
): SocketDockSocket | null {
  const moving = new Set(subtreeNodeIds(document, rootId))
  const outside = inventory.sockets.filter((socket) => !moving.has(socket.id))
  if (preferredTargetId !== undefined) {
    const preferred = outside.find(
      (socket) => socket.id === preferredTargetId,
    )
    if (preferred !== undefined) return preferred
  }
  return outside[0] ?? null
}

/** Default fit options for one assembly, or null when it cannot dock. */
export function socketDockOptionsForRoot(
  document: ProjectDocument,
  inventory: SocketDockInventory,
  rootId: string,
  preferredMovingSocketId?: string,
  preferredTargetId?: string,
): SocketDockOptions | null {
  const root = rootById(inventory, rootId)
  if (root === null) return null
  const movingSocketId =
    preferredMovingSocketId !== undefined &&
    root.socketIds.includes(preferredMovingSocketId)
      ? preferredMovingSocketId
      : root.socketIds[0]
  if (movingSocketId === undefined) return null
  const target = socketDockTargetForRoot(
    document,
    inventory,
    rootId,
    preferredTargetId,
  )
  if (target === null) return null
  return {
    movingRootId: rootId,
    movingSocketId,
    targetSocketId: target.id,
    rollDegrees: 0,
    clearanceM: 0,
  }
}

function firstDockableOptions(
  document: ProjectDocument,
  inventory: SocketDockInventory,
): SocketDockOptions | null {
  for (const root of inventory.roots) {
    const options = socketDockOptionsForRoot(document, inventory, root.id)
    if (options !== null) return options
  }
  return null
}

/**
 * Map the current selection to docking candidates. A selected socket seeds the
 * moving socket and its nearest assembly ancestor; a selected assembly group
 * seeds the moving root. Stale selections (parts, socket groups without an
 * assembly, socket-free groups) keep the pickers usable but never preview
 * automatically.
 */
export function resolveSocketDockSelection(
  document: ProjectDocument,
  selection: SocketDockSelection,
  viewState: PartViewState,
): SocketDockResolution {
  const inventory = socketDockInventory(document, viewState)
  if (inventory.sockets.length === 0 || inventory.roots.length === 0) {
    return { status: 'no-sockets', inventory }
  }
  const fallbackOptions = firstDockableOptions(document, inventory)

  const selectedNode: NodeRecord | undefined =
    selection.groupId !== null
      ? document.groups.find((group) => group.id === selection.groupId)
      : selection.partId !== null
        ? document.parts.find((part) => part.id === selection.partId)
        : undefined
  if (selection.groupId === null && selection.partId === null) {
    return fallbackOptions === null
      ? { status: 'no-target', inventory, movingRootId: '', movingSocketId: '' }
      : {
          status: 'ready',
          inventory,
          options: fallbackOptions,
          note: 'Select an assembly or socket to seed the dock',
        }
  }
  if (selectedNode === undefined) {
    return {
      status: 'stale',
      inventory,
      message: 'The selected node no longer exists · select an assembly or socket',
      fallbackOptions,
    }
  }

  let selectedGroup: GroupRecord | null = null
  if (selection.groupId !== null) {
    selectedGroup =
      document.groups.find((group) => group.id === selection.groupId) ?? null
  }
  if (selectedGroup !== null && socketOf(selectedGroup) !== null) {
    for (const ancestorId of groupAncestorIds(document, selectedGroup.id)) {
      const ancestor = document.groups.find((group) => group.id === ancestorId)
      if (ancestor === undefined || socketOf(ancestor) !== null) continue
      const options = socketDockOptionsForRoot(
        document,
        inventory,
        ancestor.id,
        selectedGroup.id,
      )
      if (options !== null) {
        return {
          status: 'ready',
          inventory,
          options,
          note:
            options.movingRootId === ancestor.id
              ? `Moving assembly: ${ancestor.name}`
              : null,
        }
      }
    }
    return {
      status: 'stale',
      inventory,
      message: `Socket "${selectedGroup.name}" has no ancestor assembly · select an assembly group`,
      fallbackOptions,
    }
  }

  if (selectedGroup !== null) {
    if (rootById(inventory, selectedGroup.id) !== null) {
      const options = socketDockOptionsForRoot(
        document,
        inventory,
        selectedGroup.id,
      )
      if (options !== null) {
        return { status: 'ready', inventory, options, note: null }
      }
      return {
        status: 'no-target',
        inventory,
        movingRootId: selectedGroup.id,
        movingSocketId:
          rootById(inventory, selectedGroup.id)?.socketIds[0] ?? '',
      }
    }
    return {
      status: 'stale',
      inventory,
      message: `Group "${selectedGroup.name}" has no sockets · select an assembly or socket`,
      fallbackOptions,
    }
  }

  return {
    status: 'stale',
    inventory,
    message: 'Parts cannot carry sockets · select an assembly or socket group',
    fallbackOptions,
  }
}

/** Draft seeded from one resolution. */
export function draftFromSocketDock(
  resolution: SocketDockResolution,
): SocketDockDraft {
  const options =
    resolution.status === 'ready'
      ? resolution.options
      : resolution.status === 'stale'
        ? resolution.fallbackOptions
        : null
  return {
    movingRootId: options?.movingRootId ?? '',
    movingSocketId: options?.movingSocketId ?? '',
    targetSocketId: options?.targetSocketId ?? '',
    rollDegrees: String(options?.rollDegrees ?? 0),
    clearance: String(options?.clearanceM ?? 0),
  }
}

/** Parse one numeric text field; blank and non-finite values are refused. */
function parseNumber(
  value: string,
): { ok: true; value: number } | { ok: false } {
  const trimmed = value.trim()
  if (trimmed === '') return { ok: false }
  const parsed = Number(trimmed)
  return Number.isFinite(parsed)
    ? { ok: true, value: parsed }
    : { ok: false }
}

/** Validated options from the panel draft, or one field refusal. */
export function optionsFromSocketDockDraft(
  draft: SocketDockDraft,
):
  | { ok: true; options: SocketDockOptions }
  | { ok: false; field: string; message: string } {
  if (draft.movingRootId === '') {
    return {
      ok: false,
      field: 'movingRootId',
      message: 'Choose a moving assembly',
    }
  }
  if (draft.movingSocketId === '') {
    return {
      ok: false,
      field: 'movingSocketId',
      message: 'Choose a moving socket',
    }
  }
  if (draft.targetSocketId === '') {
    return {
      ok: false,
      field: 'targetSocketId',
      message: 'Choose a target socket',
    }
  }
  const roll = parseNumber(draft.rollDegrees)
  if (!roll.ok) {
    return {
      ok: false,
      field: 'rollDegrees',
      message: 'Roll must be a finite number of degrees',
    }
  }
  const clearance = parseNumber(draft.clearance)
  if (!clearance.ok) {
    return {
      ok: false,
      field: 'clearance',
      message: 'Clearance must be a finite number of meters',
    }
  }
  return {
    ok: true,
    options: {
      movingRootId: draft.movingRootId,
      movingSocketId: draft.movingSocketId,
      targetSocketId: draft.targetSocketId,
      rollDegrees: roll.value,
      clearanceM: clearance.value,
    },
  }
}

/** Clearance as the documented target-socket local offset vector. */
export function socketDockOffset(clearanceM: number): Vec3 {
  return { x: 0, y: clearanceM, z: 0 }
}

/** Apply one solved parent-local pose to the moving root of `document`. */
export function applySocketFitPose(
  document: ProjectDocument,
  rootId: string,
  plan: { position: Vec3; rotation: Vec3 & { w: number }; scale: Vec3 },
): ProjectDocument {
  const exists =
    document.groups.some((group) => group.id === rootId) ||
    document.parts.some((part) => part.id === rootId)
  if (!exists) return document
  const pose = {
    position: { ...plan.position },
    rotation: { ...plan.rotation },
    scale: { ...plan.scale },
  }
  return {
    ...document,
    groups: document.groups.map((group) =>
      group.id === rootId ? { ...group, ...pose } : group,
    ),
    parts: document.parts.map((part) =>
      part.id === rootId ? { ...part, ...pose } : part,
    ),
  }
}

/** Human labels for the fit readout. */
export function formatSocketDockDistance(distanceM: number): string {
  return `${distanceM.toFixed(3)} m`
}

export function formatSocketDockAngle(angleDegrees: number): string {
  return `${angleDegrees.toFixed(1)}°`
}

/**
 * One-line span comparison. The authored spans are informational: a missing
 * span is reported instead of guessed, and the difference is moving minus
 * target so the sign reads as "this socket is wider/narrower".
 */
export function formatSocketDockSpan(
  span: SocketDockFeedback['span'],
): string | null {
  if (span === undefined) return null
  if (span.movingM === null && span.targetM === null) {
    return 'No authored spans'
  }
  const part = (value: number | null): string =>
    value === null ? '—' : `${value.toFixed(3)} m`
  const difference =
    span.differenceM === null
      ? 'difference unavailable'
      : `${span.differenceM >= 0 ? '+' : ''}${span.differenceM.toFixed(3)} m`
  return `Span ${part(span.movingM)} → ${part(span.targetM)} (${difference})`
}

/** Whether any socket group exists, used to decide whether to mount the panel. */
export function documentHasSockets(document: ProjectDocument): boolean {
  return document.groups.some((group) => socketOf(group) !== null)
}
