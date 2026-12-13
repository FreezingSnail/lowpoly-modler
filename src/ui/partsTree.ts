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

/**
 * Resolve the tree that should be visible for a search term.
 *
 * A part matches by its own name. A group matches by its own name and also
 * makes every descendant reachable, which lets a search for a group find the
 * parts inside it. Ancestor groups of every match stay visible so the tree
 * keeps its hierarchy. An empty or whitespace-only term shows everything.
 */
export function filterPartsTree(
  document: ProjectDocument,
  query: string,
): PartsTreeFilter {
  const term = normalizePartsSearch(query)
  if (term.length === 0) {
    return {
      term,
      visibleGroupIds: new Set(document.groups.map((group) => group.id)),
      visiblePartIds: new Set(document.parts.map((part) => part.id)),
      hasMatches: document.parts.length > 0 || document.groups.length > 0,
    }
  }

  const { groupsByParent, partsByParent } = groupMaps(document)
  const directPartMatches = new Set(
    document.parts
      .filter((part) => matchesName(part.name, term))
      .map((part) => part.id),
  )
  const directGroupMatches = new Set(
    document.groups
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
      if (groupMatched || directPartMatches.has(part.id)) {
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
    if (directPartMatches.has(part.id)) {
      visiblePartIds.add(part.id)
    }
  }

  return {
    term,
    visibleGroupIds,
    visiblePartIds,
    hasMatches: visiblePartIds.size > 0 || visibleGroupIds.size > 0,
  }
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
