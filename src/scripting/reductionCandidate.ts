import { reduceSolidMesh } from '../editor/reduceSolidMesh'
import type { ProjectDocument, PartRecord } from '../editor/document'
import type { PartViewState } from '../editor/editability'
import { simplifyPartCounts, skippedClassification } from './simplifyClassification'
import type { SimplifyPreviewRow } from './editDsl'

export async function classifyReduction(document: ProjectDocument, part: PartRecord, view: PartViewState, ratio: number) {
  const before = simplifyPartCounts(part)
  if (view.hiddenPartIds.has(part.id)) return skippedClassification(part, before, 'hidden')
  if (view.lockedPartIds.has(part.id)) return skippedClassification(part, before, 'locked')
  if (document.instanceLinks?.some(link => part.id in link.nodeIds || Object.values(link.nodeIds).includes(part.id)) ||
      document.recipes?.some(recipe => 'partId' in recipe && recipe.partId === part.id) ||
      document.textures.some(texture => texture.ownerPartId === part.id) || part.extras?.pinnedVertices)
    return skippedClassification(part, before, 'unsupported')
  const candidate = await reduceSolidMesh(part, ratio)
  const targetTriangles = Math.floor(before.triangles * ratio)
  if (candidate === part) {
    const skipped = skippedClassification(part, before, 'unsupported')
    skipped.row.targetTriangles = targetTriangles
    skipped.row.targetReached = false
    return skipped
  }
  const after = simplifyPartCounts(candidate)
  const payload = new TextEncoder().encode(JSON.stringify([part.id, ratio, part.mesh, candidate.mesh]))
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', payload))
  const candidateDigest = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  const row: SimplifyPreviewRow = { partId: part.id, name: part.name, before, after, status: 'simplifiable',
    savedTriangles: before.triangles - after.triangles, targetTriangles, targetReached: after.triangles <= targetTriangles,
    candidateDigest }
  return { row, simplifiedPart: candidate, simplifiedTextures: document.textures }
}
