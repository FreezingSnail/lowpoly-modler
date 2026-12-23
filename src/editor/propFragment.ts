/** Static, self-contained selection capture for the personal prop library. */
import type { ProjectDocument } from './document'
import { validateProjectDocument } from './document'
import { collectGroupPartIds } from './groupNodes'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'

export interface PropFragmentMetadata {
  id: string
  name: string
  tags: string[]
  partCount: number
  groupCount: number
  createdAt: number
  revision: number
}
export interface CapturedPropFragment {
  metadata: PropFragmentMetadata
  document: ProjectDocument
  bytes: Uint8Array
  warnings: string[]
}
export interface CapturePropOptions { id?: string; name?: string; tags?: readonly string[]; now?: number }

function makeId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `prop-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** Capture selected roots and descendants, retaining their transform hierarchy. */
export function capturePropFragment(
  source: ProjectDocument,
  selectedIds: readonly string[],
  options: CapturePropOptions = {},
): CapturedPropFragment {
  const selected = new Set(selectedIds)
  if (!selected.size) throw new Error('Select at least one part or group to save as a prop.')
  const groups = new Map(source.groups.map((group) => [group.id, group]))
  const parts = new Map(source.parts.map((part) => [part.id, part]))
  for (const id of selected) if (!groups.has(id) && !parts.has(id)) throw new Error(`Selected item ${id} is no longer in the scene.`)
  const included = new Set<string>()
  for (const id of selected) {
    const group = groups.get(id)
    if (group) {
      included.add(id)
      for (const partId of collectGroupPartIds(source, id)) included.add(partId)
      let expanded = true
      while (expanded) {
        expanded = false
        for (const candidate of source.groups) if (candidate.parentGroupId && included.has(candidate.parentGroupId) && !included.has(candidate.id)) { included.add(candidate.id); expanded = true }
      }
    } else included.add(id)
  }
  // Ancestor groups carry the exact authored transform chain; unrelated siblings remain excluded.
  for (const id of [...included]) {
    let parent = groups.get(id)?.parentGroupId ?? parts.get(id)?.parentGroupId ?? null
    while (parent && groups.has(parent)) { included.add(parent); parent = groups.get(parent)?.parentGroupId ?? null }
  }
  const capturedGroups = source.groups.filter((group) => included.has(group.id)).map((group) => structuredClone(group))
  const capturedParts = source.parts.filter((part) => included.has(part.id)).map((part) => structuredClone(part))
  if (!capturedParts.length) throw new Error('The selection has no editable parts to capture.')
  const materialsUsed = new Set(capturedParts.flatMap((part) => part.mesh.faces.map((face) => face.materialId).filter((id): id is string => Boolean(id))))
  const materials = (source.materials ?? []).filter((material) => materialsUsed.has(material.id)).map((material) => structuredClone(material))
  const ownerIds = new Set(capturedParts.map((part) => part.id))
  // Texture IDs on faces vary by texture kind; retain pages owned by included parts and pages referenced in their serialized mesh.
  const meshJson = JSON.stringify(capturedParts.map((part) => part.mesh))
  const textureOwner = capturedParts[0].id
  const textures = source.textures.filter((texture) => ownerIds.has(texture.ownerPartId) || meshJson.includes(JSON.stringify(texture.id))).map((texture) => ({ ...structuredClone(texture), ownerPartId: ownerIds.has(texture.ownerPartId) ? texture.ownerPartId : textureOwner, pixels: new Uint8Array(texture.pixels) }))
  const id = options.id ?? makeId()
  const document = {
    ...source,
    id: `prop:${id}`,
    name: options.name?.trim() || 'My Prop',
    groups: capturedGroups,
    parts: capturedParts,
    textures,
    materials,
    clips: [],
    cameras: [],
    sharedRig: undefined,
    assetExtras: undefined,
    presentation: undefined,
    links: undefined,
  } as ProjectDocument
  const issues = validateProjectDocument(document)
  if (issues.length) throw new Error(`Captured prop is invalid: ${issues[0].message}`)
  const bytes = encodeProjectArchive(document)
  const decoded = decodeProjectArchive(bytes)
  const warnings = ['Animation tracks, Shared Rig declarations, cameras, project presentation and external links are not included.']
  return {
    metadata: { id, name: document.name, tags: [...new Set((options.tags ?? []).map((tag) => tag.trim()).filter(Boolean))], partCount: capturedParts.length, groupCount: capturedGroups.length, createdAt: options.now ?? Date.now(), revision: 1 },
    document: decoded,
    bytes,
    warnings,
  }
}
