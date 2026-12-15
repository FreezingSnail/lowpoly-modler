/**
 * Navigation helpers for the Parts tree.
 *
 * The Parts panel can hold hundreds of parts under nested groups. These
 * helpers keep filtering, disclosure state and selection reveal independent
 * of the editor document so the UI only has to render the resulting id sets.
 */

import type {
  GroupRecord,
  InstanceLinkRecord,
  PartRecord,
  ProjectDocument,
} from '../editor/document'

/** Linked-instance role for one group row (I11). */
export interface InstanceGroupLink {
  role: 'copy' | 'source'
  link: InstanceLinkRecord
}

/**
 * Map group id → its link role (I11): copy roots resolve as `copy`,
 * source definition groups as `source`. A group that is somehow both
 * (nested-link documents) resolves as `copy` (the actionable role).
 */
export function instanceLinksByGroup(
  document: ProjectDocument,
): ReadonlyMap<string, InstanceGroupLink> {
  const byGroup = new Map<string, InstanceGroupLink>()
  for (const link of document.instanceLinks ?? []) {
    byGroup.set(link.sourceGroupId, { role: 'source', link })
  }
  for (const link of document.instanceLinks ?? []) {
    byGroup.set(link.copyRootId, { role: 'copy', link })
  }
  return byGroup
}

/** The link record whose copy root is `copyRootId`, if any (I09). */
export function instanceLinkForCopy(
  document: ProjectDocument,
  copyRootId: string,
): InstanceLinkRecord | undefined {
  return (document.instanceLinks ?? []).find(
    (link) => link.copyRootId === copyRootId,
  )
}

/**
 * Distinct source material ids bound on the source faces of one link
 * (I09 override picker), in face-correspondence order. Dangling source
 * face ids and unbound faces contribute nothing.
 */
export function sourceMaterialIdsForLink(
  document: ProjectDocument,
  link: InstanceLinkRecord,
): string[] {
  const faceById = new Map<string, string | undefined>()
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      faceById.set(face.id, face.materialId ?? undefined)
    }
  }
  const seen = new Set<string>()
  const ids: string[] = []
  for (const sourceFaceId of Object.keys(link.faceIds)) {
    const materialId = faceById.get(sourceFaceId)
    if (materialId !== undefined && !seen.has(materialId)) {
      seen.add(materialId)
      ids.push(materialId)
    }
  }
  return ids
}

/**
 * Deterministic collision-free placement id for a new linked copy
 * (I11 create action): `lnk-<n>` for the first n whose generated copy
 * ids (`lnk-<n>-<sourceId>`) collide with no existing node id.
 */
export function uniqueLinkedPlacementId(document: ProjectDocument): string {
  const nodeIds = new Set<string>([
    ...document.groups.map((group) => group.id),
    ...document.parts.map((part) => part.id),
  ])
  for (let n = 1; ; n += 1) {
    const candidate = `lnk-${n}`
    const prefix = `${candidate}-`
    const collides = [...nodeIds].some((id) => id.startsWith(prefix))
    if (!collides) return candidate
  }
}

export interface PartsTreeFilter {
  /** Trimmed, lower-cased search term; empty when filtering is off. */
  term: string
  /** Groups that should be rendered, including ancestors of matches. */
  visibleGroupIds: ReadonlySet<string>
  /** Parts that should be rendered. */
  visiblePartIds: ReadonlySet<string>
  /** True when a non-empty search produced at least one visible node. */
  hasMatches: boolean
}

export interface PartsTreeIndex {
  groupsById: ReadonlyMap<string, GroupRecord>
  groupsByParent: ReadonlyMap<string | null, readonly GroupRecord[]>
  partsByParent: ReadonlyMap<string | null, readonly PartRecord[]>
  /** Nested part count for every group id, including groups with no parts. */
  descendantPartCounts: ReadonlyMap<string, number>
}

/**
 * Build the parent buckets and descendant counts in one pass per document.
 *
 * Rendering a group row needs its descendant count; computing that with a
 * subtree walk per row is quadratic on large models. Building this index once
 * per document change keeps both the tree and the counts linear-ish: each part
 * walks only its own ancestor chain.
 */
export function indexPartsTree(document: ProjectDocument): PartsTreeIndex {
  const groupsById = new Map<string, GroupRecord>()
  const groupsByParent = new Map<string | null, GroupRecord[]>()
  for (const group of document.groups) {
    groupsById.set(group.id, group)
    const bucket = groupsByParent.get(group.parentGroupId) ?? []
    bucket.push(group)
    groupsByParent.set(group.parentGroupId, bucket)
  }

  const partsByParent = new Map<string | null, PartRecord[]>()
  const descendantPartCounts = new Map<string, number>()
  for (const group of document.groups) {
    descendantPartCounts.set(group.id, 0)
  }

  for (const part of document.parts) {
    const bucket = partsByParent.get(part.parentGroupId) ?? []
    bucket.push(part)
    partsByParent.set(part.parentGroupId, bucket)

    const seen = new Set<string>()
    let current = part.parentGroupId
    while (current !== null && !seen.has(current)) {
      seen.add(current)
      descendantPartCounts.set(
        current,
        (descendantPartCounts.get(current) ?? 0) + 1,
      )
      current = groupsById.get(current)?.parentGroupId ?? null
    }
  }

  return { groupsById, groupsByParent, partsByParent, descendantPartCounts }
}

function groupMaps(document: ProjectDocument) {
  return indexPartsTree(document)
}

/** Search terms are trimmed and case-insensitive. */
export function normalizePartsSearch(query: string): string {
  return query.trim().toLocaleLowerCase()
}

function matchesName(name: string, term: string): boolean {
  return name.toLocaleLowerCase().includes(term)
}

/** Visibility filters layered on top of the name search (dense scenes). */
export type PartsTreeFilterName = 'selected' | 'hidden' | 'locked'

export interface PartsVisibilityFilters {
  selected: boolean
  hidden: boolean
  locked: boolean
}

export const NO_PARTS_VISIBILITY_FILTERS: PartsVisibilityFilters = {
  selected: false,
  hidden: false,
  locked: false,
}

export function anyPartsVisibilityFilterActive(
  filters: PartsVisibilityFilters,
): boolean {
  return filters.selected || filters.hidden || filters.locked
}

export interface FilterPartsTreeOptions {
  /** Active visibility filters; every active filter must pass (AND). */
  filters?: PartsVisibilityFilters
  /** Parts counted by the `selected` filter. */
  selectedPartIds?: ReadonlySet<string> | readonly string[]
  /** Group counted by the `selected` filter: its descendant parts pass. */
  selectedGroupId?: string | null
  /** Parts counted by the `hidden` filter. */
  hiddenPartIds?: ReadonlySet<string> | readonly string[]
  /** Parts counted by the `locked` filter. */
  lockedPartIds?: ReadonlySet<string> | readonly string[]
  /**
   * Temporary Reveal allowance: nodes shown even when the search/filters
   * exclude them, so Reveal can surface the target's path without clearing
   * the active filter.
   */
  extraVisiblePartIds?: ReadonlySet<string> | readonly string[]
  extraVisibleGroupIds?: ReadonlySet<string> | readonly string[]
}

function toIdSet(
  ids: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> {
  if (ids === undefined) return new Set<string>()
  return ids instanceof Set ? ids : new Set(ids)
}

/** Selected-filter membership: explicit parts plus a selected group's parts. */
function selectedFilterPartIds(
  document: ProjectDocument,
  options: FilterPartsTreeOptions,
): ReadonlySet<string> {
  const selected = new Set(toIdSet(options.selectedPartIds))
  const groupId = options.selectedGroupId ?? null
  if (groupId === null) return selected
  const { groupsByParent, partsByParent } = groupMaps(document)
  const stack = [groupId]
  const seen = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop() as string
    if (seen.has(current)) continue
    seen.add(current)
    for (const part of partsByParent.get(current) ?? []) {
      selected.add(part.id)
    }
    for (const child of groupsByParent.get(current) ?? []) {
      stack.push(child.id)
    }
  }
  return selected
}

/**
 * Resolve the tree that should be visible for a search term.
 *
 * A part matches by its own name. A group matches by its own name and also
 * makes every descendant reachable, which lets a search for a group find the
 * parts inside it. Ancestor groups of every match stay visible so the tree
 * keeps its hierarchy. An empty or whitespace-only term shows everything.
 *
 * Visibility filters (selected/hidden/locked) AND with the term: a part must
 * match the name rules and pass every active filter. `extraVisible*` nodes
 * (a temporary Reveal) are unioned in afterwards.
 */
export function filterPartsTree(
  document: ProjectDocument,
  query: string,
  options: FilterPartsTreeOptions = {},
): PartsTreeFilter {
  const term = normalizePartsSearch(query)
  const filters = options.filters ?? NO_PARTS_VISIBILITY_FILTERS
  const filtersActive = anyPartsVisibilityFilterActive(filters)
  const extraPartIds = toIdSet(options.extraVisiblePartIds)
  const extraGroupIds = toIdSet(options.extraVisibleGroupIds)
  const withExtras = (
    visibleGroupIds: Set<string>,
    visiblePartIds: Set<string>,
    hasMatches: boolean,
  ): PartsTreeFilter => {
    for (const id of extraGroupIds) visibleGroupIds.add(id)
    for (const id of extraPartIds) visiblePartIds.add(id)
    return {
      term,
      visibleGroupIds,
      visiblePartIds,
      hasMatches:
        hasMatches || extraGroupIds.size > 0 || extraPartIds.size > 0,
    }
  }
  if (term.length === 0 && !filtersActive) {
    return withExtras(
      new Set(document.groups.map((group) => group.id)),
      new Set(document.parts.map((part) => part.id)),
      document.parts.length > 0 || document.groups.length > 0,
    )
  }

  const selectedIds = filters.selected
    ? selectedFilterPartIds(document, options)
    : null
  const hiddenIds = filters.hidden ? toIdSet(options.hiddenPartIds) : null
  const lockedIds = filters.locked ? toIdSet(options.lockedPartIds) : null
  const passesFilters = (partId: string): boolean =>
    (selectedIds === null || selectedIds.has(partId)) &&
    (hiddenIds === null || hiddenIds.has(partId)) &&
    (lockedIds === null || lockedIds.has(partId))

  const { groupsByParent, partsByParent } = groupMaps(document)
  const directPartMatches = new Set(
    document.parts
      .filter((part) => matchesName(part.name, term))
      .map((part) => part.id),
  )
  // With an empty term every name "matches", but groups must stay visible
  // only as ancestors of filter-passing parts, so group matches stay empty.
  const directGroupMatches = new Set(
    term.length === 0
      ? []
      : document.groups
          .filter((group) => matchesName(group.name, term))
          .map((group) => group.id),
  )

  const visibleGroupIds = new Set<string>()
  const visiblePartIds = new Set<string>()

  /**
   * Walk one group's subtree. A group name match makes the whole branch
   * visible; otherwise only matching parts (and their ancestors) survive.
   */
  const visitGroup = (groupId: string, inheritedMatch: boolean): boolean => {
    const groupMatched = inheritedMatch || directGroupMatches.has(groupId)
    let hasVisibleNode = groupMatched

    for (const child of groupsByParent.get(groupId) ?? []) {
      if (visitGroup(child.id, groupMatched)) {
        hasVisibleNode = true
      }
    }

    for (const part of partsByParent.get(groupId) ?? []) {
      if (
        (groupMatched || directPartMatches.has(part.id)) &&
        passesFilters(part.id)
      ) {
        visiblePartIds.add(part.id)
        hasVisibleNode = true
      }
    }

    if (hasVisibleNode) {
      visibleGroupIds.add(groupId)
    }
    return hasVisibleNode
  }

  for (const group of groupsByParent.get(null) ?? []) {
    visitGroup(group.id, false)
  }

  for (const part of partsByParent.get(null) ?? []) {
    if (directPartMatches.has(part.id) && passesFilters(part.id)) {
      visiblePartIds.add(part.id)
    }
  }

  return withExtras(
    visibleGroupIds,
    visiblePartIds,
    visiblePartIds.size > 0 || visibleGroupIds.size > 0,
  )
}

/** Every ancestor group id of a node, outermost first. Cycles are ignored. */
function ancestorIds(
  parentGroupId: string | null,
  groupsById: ReadonlyMap<string, GroupRecord>,
): string[] {
  const ancestors: string[] = []
  const seen = new Set<string>()
  let current = parentGroupId
  while (current !== null && !seen.has(current)) {
    seen.add(current)
    ancestors.push(current)
    current = groupsById.get(current)?.parentGroupId ?? null
  }
  return ancestors.reverse()
}

/**
 * Remove every ancestor of the supplied part/group ids from a collapsed set.
 *
 * Selecting a nested part should leave its own group expanded, so the node
 * itself is not treated as an ancestor. Unknown ids are ignored.
 */
export function expandAncestorsForNodeIds(
  collapsedGroupIds: ReadonlySet<string>,
  document: ProjectDocument,
  nodeIds: readonly string[],
): ReadonlySet<string> {
  if (nodeIds.length === 0 || collapsedGroupIds.size === 0) {
    return collapsedGroupIds
  }

  const { groupsById } = groupMaps(document)
  const partsById = new Map(document.parts.map((part) => [part.id, part] as const))
  const toExpand = new Set<string>()

  for (const nodeId of nodeIds) {
    const part = partsById.get(nodeId)
    if (part !== undefined) {
      for (const ancestorId of ancestorIds(part.parentGroupId, groupsById)) {
        toExpand.add(ancestorId)
      }
      continue
    }

    const group = groupsById.get(nodeId)
    if (group !== undefined) {
      for (const ancestorId of ancestorIds(group.parentGroupId, groupsById)) {
        toExpand.add(ancestorId)
      }
    }
  }

  let next: Set<string> | null = null
  for (const groupId of toExpand) {
    if (!collapsedGroupIds.has(groupId)) {
      continue
    }
    next ??= new Set(collapsedGroupIds)
    next.delete(groupId)
  }
  return next ?? collapsedGroupIds
}

export interface PartsGroupPathEntry {
  id: string
  name: string
}

/**
 * Ancestor groups of a part/group, outermost first (the node itself is not
 * included; for a group these are its parent chain). Unknown ids give `[]`.
 */
export function groupPathForNode(
  document: ProjectDocument,
  nodeId: string,
): PartsGroupPathEntry[] {
  const { groupsById } = groupMaps(document)
  const part = document.parts.find((candidate) => candidate.id === nodeId)
  const parentGroupId =
    part !== undefined
      ? part.parentGroupId
      : (groupsById.get(nodeId)?.parentGroupId ?? null)
  if (part === undefined && !groupsById.has(nodeId)) {
    return []
  }
  return ancestorIds(parentGroupId, groupsById).map((id) => ({
    id,
    name: groupsById.get(id)?.name ?? id,
  }))
}

/** `Hull > Turret` for a path, or `Root` for a top-level node. */
export function formatGroupPath(path: readonly PartsGroupPathEntry[]): string {
  return path.length === 0 ? 'Root' : path.map((entry) => entry.name).join(' > ')
}

/**
 * Nodes a temporary Reveal must force-show: the target plus every ancestor
 * group, so the path is visible while the active search/filter is preserved.
 */
export function revealVisibleSets(
  document: ProjectDocument,
  target: { kind: 'part' | 'group'; id: string },
): { visiblePartIds: ReadonlySet<string>; visibleGroupIds: ReadonlySet<string> } {
  const ancestors = groupPathForNode(document, target.id).map(
    (entry) => entry.id,
  )
  return {
    visiblePartIds: new Set(target.kind === 'part' ? [target.id] : []),
    visibleGroupIds: new Set([
      ...ancestors,
      ...(target.kind === 'group' ? [target.id] : []),
    ]),
  }
}

export type PartsTreeRowKind = 'part' | 'group'

export interface PartsTreeRow {
  kind: PartsTreeRowKind
  id: string
  parentGroupId: string | null
  depth: number
  /** Groups only: whether the group is currently expanded. */
  expanded: boolean
  /** Groups only: whether any visible child group/part exists. */
  hasChildren: boolean
}

export function partsTreeRowKey(kind: PartsTreeRowKind, id: string): string {
  return `${kind}:${id}`
}

/**
 * Flatten the currently visible, expanded tree in render order (per level:
 * groups recursively first, then parts) — the order keyboard navigation and
 * range selection walk.
 */
export function flattenPartsTree(
  document: ProjectDocument,
  filter: PartsTreeFilter,
  collapsedGroupIds: ReadonlySet<string>,
): PartsTreeRow[] {
  const { groupsByParent, partsByParent } = groupMaps(document)
  const rows: PartsTreeRow[] = []
  const visit = (parentId: string | null, depth: number): void => {
    for (const group of groupsByParent.get(parentId) ?? []) {
      if (!filter.visibleGroupIds.has(group.id)) continue
      const hasChildren =
        (groupsByParent.get(group.id) ?? []).some((child) =>
          filter.visibleGroupIds.has(child.id),
        ) ||
        (partsByParent.get(group.id) ?? []).some((part) =>
          filter.visiblePartIds.has(part.id),
        )
      const expanded = !collapsedGroupIds.has(group.id)
      rows.push({
        kind: 'group',
        id: group.id,
        parentGroupId: group.parentGroupId,
        depth,
        expanded,
        hasChildren,
      })
      if (expanded) visit(group.id, depth + 1)
    }
    for (const part of partsByParent.get(parentId) ?? []) {
      if (!filter.visiblePartIds.has(part.id)) continue
      rows.push({
        kind: 'part',
        id: part.id,
        parentGroupId: part.parentGroupId,
        depth,
        expanded: false,
        hasChildren: false,
      })
    }
  }
  visit(null, 0)
  return rows
}

export type PartsTreeKeyAction =
  | { type: 'move'; key: string }
  | { type: 'expand'; groupId: string }
  | { type: 'collapse'; groupId: string }
  | { type: 'none' }

/**
 * Resolve an arrow/Home/End key press on a tree row. Up/Down/Home/End move
 * to another visible row; Right expands a collapsed group or moves into its
 * first child; Left collapses an expanded group or moves to the parent row.
 */
export function resolvePartsTreeKey(
  rows: readonly PartsTreeRow[],
  currentKey: string,
  key: string,
): PartsTreeKeyAction {
  const index = rows.findIndex(
    (row) => partsTreeRowKey(row.kind, row.id) === currentKey,
  )
  if (index < 0) return { type: 'none' }
  const current = rows[index]
  const move = (row: PartsTreeRow | undefined): PartsTreeKeyAction =>
    row === undefined
      ? { type: 'none' }
      : { type: 'move', key: partsTreeRowKey(row.kind, row.id) }
  switch (key) {
    case 'ArrowDown':
      return move(rows[index + 1])
    case 'ArrowUp':
      return move(rows[index - 1])
    case 'Home':
      return move(rows[0])
    case 'End':
      return move(rows[rows.length - 1])
    case 'ArrowRight': {
      if (current.kind !== 'group' || !current.hasChildren) return { type: 'none' }
      if (!current.expanded) return { type: 'expand', groupId: current.id }
      return move(rows[index + 1])
    }
    case 'ArrowLeft': {
      if (current.kind === 'group' && current.expanded && current.hasChildren) {
        return { type: 'collapse', groupId: current.id }
      }
      if (current.parentGroupId === null) return { type: 'none' }
      return move(
        rows.find(
          (row) =>
            row.kind === 'group' && row.id === current.parentGroupId,
        ),
      )
    }
    default:
      return { type: 'none' }
  }
}

/**
 * Parts between two flattened rows (inclusive), ordered from the anchor
 * toward the target so the target ends last (the primary target). Group
 * rows contribute no part themselves; their visible descendant parts appear
 * as flattened rows between the endpoints. Missing endpoints give `[]`.
 */
export function partIdsBetweenRows(
  rows: readonly PartsTreeRow[],
  anchorKey: string,
  targetKey: string,
): string[] {
  const anchorIndex = rows.findIndex(
    (row) => partsTreeRowKey(row.kind, row.id) === anchorKey,
  )
  const targetIndex = rows.findIndex(
    (row) => partsTreeRowKey(row.kind, row.id) === targetKey,
  )
  if (anchorIndex < 0 || targetIndex < 0) return []
  const from = Math.min(anchorIndex, targetIndex)
  const to = Math.max(anchorIndex, targetIndex)
  const parts = rows
    .slice(from, to + 1)
    .filter((row) => row.kind === 'part')
    .map((row) => row.id)
  return anchorIndex <= targetIndex ? parts : parts.reverse()
}
