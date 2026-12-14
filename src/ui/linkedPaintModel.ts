/**
 * Linked-copy paint surface model (REI.4).
 *
 * The paint panel already authors pixels; this module answers the two
 * questions a linked copy adds: which copy (or source) does the current
 * selection belong to, and which copy faces may be marked copy-local so
 * their pixels survive `refresh-instances`.
 *
 * Everything here is read-only and derived from the committed document plus
 * the shared instance inspection rows. Marking, resetting, refresh and
 * detach stay ordinary one-undo DSL commands issued by App.tsx.
 */

import type {
  Face,
  GroupRecord,
  InstanceLinkRecord,
  PartRecord,
  ProjectDocument,
} from '../editor/document'
import type { InstanceInspectionRow } from '../scripting/editDsl'

/** Bound on rendered correspondence rows per copy (rest are counted only). */
export const MAX_PAINT_LINK_FACE_ROWS = 200

/** Current editor selection, as the parts tree and viewport report it. */
export interface PaintLinkSelection {
  partIds: readonly string[]
  groupIds: readonly string[]
  faceIds: readonly string[]
}

/** One source face ↔ copy face correspondence of a linked instance. */
export interface PaintLinkFaceRow {
  sourcePartId: string
  sourcePartName: string
  sourceFaceId: string
  /** 1-based ordinal of the face inside its source part; 0 when missing. */
  sourceFaceIndex: number
  /** False when the stored source identity no longer resolves. */
  sourcePresent: boolean
  /** True when the source face still has a texture slot (representable paint). */
  sourceMapped: boolean
  copyPartId: string | null
  copyPartName: string
  copyFaceId: string
  /** 1-based ordinal of the face inside its copy part; 0 when missing. */
  copyFaceIndex: number
  /** False when the stored destination id no longer resolves. */
  copyPresent: boolean
  /** True when the copy face still has a texture slot. */
  copyMapped: boolean
  /** True when the copy face is stored as copy-local paint. */
  protected: boolean
}

/** One linked copy summarized for the panel, with its markup rows. */
export interface PaintLinkCopyRow {
  copyRootId: string
  copyName: string
  sourceGroupId: string
  sourceName: string
  status: 'current' | 'stale' | 'broken' | 'unknown'
  /** Stored copy-local face count across every part. */
  overrideCount: number
  mappedFaceCount: number
  /** Correspondence rows, protected and missing rows first. */
  faces: PaintLinkFaceRow[]
  facesTruncated: boolean
  /** Stored overrides whose source face no longer resolves. */
  missingSourceFaceCount: number
  /** Copy face ids of this row that the current selection names. */
  selectedCopyFaceIds: string[]
}

export type PaintLinkedModel =
  | { kind: 'none' }
  | {
      kind: 'copy'
      copy: PaintLinkCopyRow
      /** Other copies of the same source, untouched by this copy's markings. */
      otherCopyCount: number
      /** Selected faces inside this copy that are not mapped correspondences. */
      selectedUnmappedFaceCount: number
      /** Selected mapped copy faces, safe to protect. */
      selectedMappedFaceIds: string[]
    }
  | {
      kind: 'source'
      sourceGroupId: string
      sourceName: string
      copies: PaintLinkCopyRow[]
      /** Total copy-local markings protected across the copies. */
      overrideCount: number
      /** Total stored overrides whose source identity is gone. */
      missingSourceFaceCount: number
      /** Selected source faces that propagate to at least one copy. */
      selectedMappedSourceFaceIds: string[]
    }

function groupOf(document: ProjectDocument, groupId: string): GroupRecord | null {
  return document.groups.find((group) => group.id === groupId) ?? null
}

function partOf(document: ProjectDocument, partId: string): PartRecord | null {
  return document.parts.find((part) => part.id === partId) ?? null
}

function faceOf(
  document: ProjectDocument,
  faceId: string,
): { part: PartRecord; face: Face; index: number } | null {
  for (const part of document.parts) {
    const index = part.mesh.faces.findIndex((face) => face.id === faceId)
    if (index >= 0) return { part, face: part.mesh.faces[index], index }
  }
  return null
}

/** Selected group ids plus the parent group chain of selected parts. */
function selectionGroupIds(
  document: ProjectDocument,
  selection: PaintLinkSelection,
): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  const push = (groupId: string | null): void => {
    if (groupId === null || seen.has(groupId)) return
    seen.add(groupId)
    ids.push(groupId)
  }
  for (const groupId of selection.groupIds) push(groupId)
  for (const partId of selection.partIds) {
    push(partOf(document, partId)?.parentGroupId ?? null)
  }
  return ids
}

/** The group itself followed by its parent chain (root last). */
function ancestry(document: ProjectDocument, groupId: string): string[] {
  const chain: string[] = []
  const seen = new Set<string>()
  let current: string | null = groupId
  while (current !== null && !seen.has(current)) {
    seen.add(current)
    chain.push(current)
    current = groupOf(document, current)?.parentGroupId ?? null
  }
  return chain
}

function sortedLinks(document: ProjectDocument): InstanceLinkRecord[] {
  return [...(document.instanceLinks ?? [])].sort((left, right) =>
    left.copyRootId < right.copyRootId
      ? -1
      : left.copyRootId > right.copyRootId
        ? 1
        : 0,
  )
}

/**
 * Resolve the selected node to its linked role. A copy root (or any node
 * below it) wins over the source definition, because copy-local actions are
 * the actionable ones; a source selection returns every copy of that source.
 */
export function resolvePaintLinkRole(
  document: ProjectDocument,
  selection: PaintLinkSelection,
):
  | { kind: 'copy'; link: InstanceLinkRecord }
  | { kind: 'source'; sourceGroupId: string; links: InstanceLinkRecord[] }
  | null {
  const links = sortedLinks(document)
  if (links.length === 0) return null
  const chainIds = selectionGroupIds(document, selection)
  const chains = chainIds.map((groupId) => ancestry(document, groupId))
  for (const link of links) {
    if (chains.some((chain) => chain.includes(link.copyRootId))) {
      return { kind: 'copy', link }
    }
  }
  for (const chain of chains) {
    for (const groupId of chain) {
      const copies = links.filter((link) => link.sourceGroupId === groupId)
      if (copies.length > 0) {
        return { kind: 'source', sourceGroupId: groupId, links: copies }
      }
    }
  }
  return null
}

function overrideSourceFaces(link: InstanceLinkRecord): Set<string> {
  const ids = new Set<string>()
  for (const faceIds of Object.values(link.paintOverrides ?? {})) {
    for (const faceId of faceIds) ids.add(faceId)
  }
  return ids
}

/** Copy node ids of one link, split into groups and parts for scope tests. */
function copyNodeIds(
  document: ProjectDocument,
  link: InstanceLinkRecord,
): { groupIds: Set<string>; partIds: Set<string> } {
  const groupIds = new Set<string>()
  const partIds = new Set<string>()
  for (const copyId of Object.values(link.nodeIds)) {
    if (groupOf(document, copyId) !== null) groupIds.add(copyId)
    else if (partOf(document, copyId) !== null) partIds.add(copyId)
  }
  return { groupIds, partIds }
}

function sourceNameOf(document: ProjectDocument, link: InstanceLinkRecord): string {
  return groupOf(document, link.sourceGroupId)?.name ?? link.sourceGroupId
}

function copyNameOf(document: ProjectDocument, link: InstanceLinkRecord): string {
  return groupOf(document, link.copyRootId)?.name ?? link.copyRootId
}

/**
 * Correspondence rows for one copy: stored source↔copy face pairs plus any
 * orphaned override identity, sorted so protected and broken rows read first.
 */
export function paintLinkFaceRows(
  document: ProjectDocument,
  link: InstanceLinkRecord,
): PaintLinkFaceRow[] {
  const protectedSourceFaces = overrideSourceFaces(link)
  const sourcePartIdByCopyPart = new Map<string, string>()
  for (const [sourceId, copyId] of Object.entries(link.nodeIds)) {
    if (partOf(document, sourceId) !== null) sourcePartIdByCopyPart.set(copyId, sourceId)
  }
  const rows: PaintLinkFaceRow[] = []
  const seenSourceFaces = new Set<string>()
  for (const [sourceFaceId, copyFaceId] of Object.entries(link.faceIds)) {
    seenSourceFaces.add(sourceFaceId)
    const locatedSource = faceOf(document, sourceFaceId)
    const locatedCopy = faceOf(document, copyFaceId)
    const copyPart = locatedCopy?.part ?? null
    const sourcePartId =
      locatedSource?.part.id ??
      (copyPart === null
        ? null
        : (sourcePartIdByCopyPart.get(copyPart.id) ?? null))
    const sourcePart = sourcePartId === null ? null : partOf(document, sourcePartId)
    rows.push({
      sourcePartId: sourcePartId ?? '',
      sourcePartName: sourcePart?.name ?? sourcePartId ?? 'Unknown source',
      sourceFaceId,
      sourceFaceIndex: locatedSource === null ? 0 : locatedSource.index + 1,
      sourcePresent: locatedSource !== null,
      sourceMapped:
        locatedSource !== null &&
        locatedSource.face.textureId !== null &&
        locatedSource.face.slot !== null,
      copyPartId: copyPart?.id ?? null,
      copyPartName: copyPart?.name ?? copyFaceId,
      copyFaceId,
      copyFaceIndex: locatedCopy === null ? 0 : locatedCopy.index + 1,
      copyPresent: locatedCopy !== null,
      copyMapped:
        locatedCopy !== null &&
        locatedCopy.face.textureId !== null &&
        locatedCopy.face.slot !== null,
      protected: protectedSourceFaces.has(sourceFaceId),
    })
  }
  // Orphaned override identities have no faceIds entry: keep them visible
  // so the artist can reset exactly the marking that blocks refresh.
  for (const [sourcePartId, faceIds] of Object.entries(link.paintOverrides ?? {})) {
    for (const sourceFaceId of faceIds) {
      if (seenSourceFaces.has(sourceFaceId)) continue
      const locatedSource = faceOf(document, sourceFaceId)
      const sourcePart = partOf(document, sourcePartId)
      rows.push({
        sourcePartId,
        sourcePartName: sourcePart?.name ?? sourcePartId,
        sourceFaceId,
        sourceFaceIndex: locatedSource === null ? 0 : locatedSource.index + 1,
        sourcePresent: locatedSource !== null,
        sourceMapped:
          locatedSource !== null &&
          locatedSource.face.textureId !== null &&
          locatedSource.face.slot !== null,
        copyPartId: null,
        copyPartName: 'Unmapped copy face',
        copyFaceId: '',
        copyFaceIndex: 0,
        copyPresent: false,
        copyMapped: false,
        protected: true,
      })
    }
  }
  rows.sort((left, right) => {
    const rank = (row: PaintLinkFaceRow): number =>
      row.protected && (!row.sourcePresent || !row.copyPresent)
        ? 0
        : row.protected
          ? 1
          : 2
    const byRank = rank(left) - rank(right)
    if (byRank !== 0) return byRank
    if (left.copyPartName !== right.copyPartName) {
      return left.copyPartName < right.copyPartName ? -1 : 1
    }
    if (left.copyFaceId !== right.copyFaceId) {
      return left.copyFaceId < right.copyFaceId ? -1 : 1
    }
    return left.sourceFaceId < right.sourceFaceId ? -1 : 1
  })
  return rows
}

/** One copy summary used by both the copy and source panel shapes. */
export function paintLinkCopyRow(
  document: ProjectDocument,
  link: InstanceLinkRecord,
  inspectionRows: readonly InstanceInspectionRow[],
  selection: PaintLinkSelection,
): PaintLinkCopyRow {
  const allRows = paintLinkFaceRows(document, link)
  const copyPartIds = new Set<string>()
  for (const [sourceId, copyId] of Object.entries(link.nodeIds)) {
    if (partOf(document, copyId) !== null && partOf(document, sourceId) !== null) {
      copyPartIds.add(copyId)
    }
  }
  const selectedCopyFaceIds: string[] = []
  for (const faceId of selection.faceIds) {
    const located = faceOf(document, faceId)
    if (located !== null && copyPartIds.has(located.part.id)) {
      selectedCopyFaceIds.push(faceId)
    }
  }
  const status =
    inspectionRows.find((row) => row.copyRootId === link.copyRootId)?.status ??
    'unknown'
  return {
    copyRootId: link.copyRootId,
    copyName: copyNameOf(document, link),
    sourceGroupId: link.sourceGroupId,
    sourceName: sourceNameOf(document, link),
    status,
    overrideCount: allRows.filter((row) => row.protected).length,
    mappedFaceCount: allRows.filter(
      (row) => row.copyMapped && row.sourceMapped && row.sourcePresent && row.copyPresent,
    ).length,
    faces: allRows.slice(0, MAX_PAINT_LINK_FACE_ROWS),
    facesTruncated: allRows.length > MAX_PAINT_LINK_FACE_ROWS,
    missingSourceFaceCount: allRows.filter(
      (row) => row.protected && !row.sourcePresent,
    ).length,
    selectedCopyFaceIds,
  }
}

/** Every copy face whose paint can be marked copy-local right now. */
function mappedCopyFaceIds(
  document: ProjectDocument,
  link: InstanceLinkRecord,
): Set<string> {
  const ids = new Set<string>()
  for (const [sourceFaceId, copyFaceId] of Object.entries(link.faceIds)) {
    const source = faceOf(document, sourceFaceId)
    const copy = faceOf(document, copyFaceId)
    if (
      source !== null &&
      copy !== null &&
      source.face.textureId !== null &&
      source.face.slot !== null &&
      copy.face.textureId !== null &&
      copy.face.slot !== null
    ) {
      ids.add(copyFaceId)
    }
  }
  return ids
}

/**
 * Build the paint panel model for the current selection and committed
 * revision. Returns `{kind:'none'}` whenever the selection is not inside a
 * linked assembly, so the panel disappears without extra UI state.
 */
export function buildPaintLinkedModel(
  document: ProjectDocument,
  selection: PaintLinkSelection,
  inspectionRows: readonly InstanceInspectionRow[] = [],
): PaintLinkedModel {
  const role = resolvePaintLinkRole(document, selection)
  if (role === null) return { kind: 'none' }
  if (role.kind === 'copy') {
    const copy = paintLinkCopyRow(document, role.link, inspectionRows, selection)
    const { partIds, groupIds } = copyNodeIds(document, role.link)
    const mappedIds = mappedCopyFaceIds(document, role.link)
    let selectedUnmappedFaceCount = 0
    for (const faceId of selection.faceIds) {
      const located = faceOf(document, faceId)
      if (located === null) continue
      const inCopy = partIds.has(located.part.id) || groupIds.has(located.part.parentGroupId ?? '')
      if (!inCopy) continue
      if (!mappedIds.has(faceId)) {
        selectedUnmappedFaceCount += 1
      }
    }
    const selectedMappedFaceIds = copy.selectedCopyFaceIds.filter((faceId) =>
      mappedIds.has(faceId),
    )
    const copiesOfSource = sortedLinks(document).filter(
      (link) => link.sourceGroupId === role.link.sourceGroupId,
    )
    return {
      kind: 'copy',
      copy,
      otherCopyCount: Math.max(0, copiesOfSource.length - 1),
      selectedUnmappedFaceCount,
      selectedMappedFaceIds,
    }
  }
  const copies = role.links.map((link) =>
    paintLinkCopyRow(document, link, inspectionRows, selection),
  )
  const sourceFaceIds = new Set<string>()
  for (const link of role.links) {
    for (const sourceFaceId of Object.keys(link.faceIds)) sourceFaceIds.add(sourceFaceId)
  }
  return {
    kind: 'source',
    sourceGroupId: role.sourceGroupId,
    sourceName:
      groupOf(document, role.sourceGroupId)?.name ?? role.sourceGroupId,
    copies,
    overrideCount: copies.reduce((total, copy) => total + copy.overrideCount, 0),
    missingSourceFaceCount: copies.reduce(
      (total, copy) => total + copy.missingSourceFaceCount,
      0,
    ),
    selectedMappedSourceFaceIds: selection.faceIds.filter((faceId) =>
      sourceFaceIds.has(faceId),
    ),
  }
}

/** User-facing copy scope sentence; keeps "which copy" unambiguous. */
export function paintLinkCopyScope(model: Extract<PaintLinkedModel, { kind: 'copy' }>): string {
  const { copy, otherCopyCount } = model
  const others =
    otherCopyCount === 0
      ? 'No other copies of this source.'
      : `${otherCopyCount} other ${
          otherCopyCount === 1 ? 'copy is' : 'copies are'
        } not affected by markings made here.`
  const markings =
    copy.overrideCount === 0
      ? 'No faces are marked copy-local yet, so paint here follows the source on refresh.'
      : `${copy.overrideCount} copy-local ${
          copy.overrideCount === 1 ? 'face survives' : 'faces survive'
        } source refresh.`
  return `Copy ${copy.copyName} ← source ${copy.sourceName}. ${markings} ${others}`
}

/** User-facing source scope sentence; explains propagation and protection. */
export function paintLinkSourceScope(
  model: Extract<PaintLinkedModel, { kind: 'source' }>,
): string {
  const copyCount = model.copies.length
  const protectedCount = model.overrideCount
  return `Editing source ${model.sourceName}. Its paint propagates to ${copyCount} linked ${
    copyCount === 1 ? 'copy' : 'copies'
  } on refresh; ${protectedCount} copy-local ${
    protectedCount === 1 ? 'face stays' : 'faces stay'
  } put.`
}

/** Refresh is unsafe while a stored override no longer resolves. */
export function paintLinkRefreshRisk(
  model: PaintLinkedModel,
): { blocked: true; reason: string } | { blocked: false } {
  const missing =
    model.kind === 'copy'
      ? model.copy.missingSourceFaceCount
      : model.kind === 'source'
        ? model.missingSourceFaceCount
        : 0
  if (missing === 0) return { blocked: false }
  return {
    blocked: true,
    reason:
      missing === 1
        ? '1 copy-local face no longer has a source face; clear that marking before refresh.'
        : `${missing} copy-local faces no longer have source faces; clear those markings before refresh.`,
  }
}
