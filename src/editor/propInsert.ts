import { appendImportedModel } from '../import/modelImport'
import { computeWorldVertexBounds } from '../viewport/dropToGround'
import { remapComponentDocument } from './componentInsert'
import { assertValidProjectDocument, type ProjectDocument, type Vec3 } from './document'
import type { EditorSession } from './session'

export interface PropInsertPlan {
  base: ProjectDocument
  rootId: string
  document: ProjectDocument
}

export function propRootFor(document: ProjectDocument, id: string): string | null {
  const groups = new Map(document.groups.map(g => [g.id, g]))
  let node = groups.get(id) ?? document.parts.find(p => p.id === id)
  let root: string | null = null
  while (node) {
    if (node.extras?.modlerProp === 1) root = node.id
    node = node.parentGroupId ? groups.get(node.parentGroupId) : undefined
  }
  return root
}

export type PropSelectionTarget =
  | { kind: 'part'; id: string }
  | { kind: 'group'; id: string }

/** Resolve a canvas part pick to a whole prop or one explicit component. */
export function propSelectionTarget(
  document: ProjectDocument,
  partId: string,
  activePropId: string | null,
  selectedGroupId: string | null,
  additive: boolean,
): PropSelectionTarget {
  if (additive) return { kind: 'part', id: partId }
  const rootId = propRootFor(document, partId)
  return rootId !== null &&
    (rootId !== activePropId || selectedGroupId === rootId)
    ? { kind: 'group', id: rootId }
    : { kind: 'part', id: partId }
}

/** Produce independent, portable geometry. Never merge library project settings. */
export function planPropInsert(
  base: ProjectDocument, fragment: ProjectDocument, prefix: string,
  target: Vec3 = { x: 0, y: 0, z: 0 },
): PropInsertPlan {
  assertValidProjectDocument(fragment)
  const source = structuredClone(fragment)
  delete source.assetExtras
  delete source.sharedRig
  source.clips = []
  const copy = remapComponentDocument(base, source, prefix)
  const children = copy.groups.filter(g => g.parentGroupId === copy.rootId)
  // Reusing a saved assembly should not add another transform level each time.
  if (children.length === 1 && children[0].extras?.modlerProp === 1 &&
      !copy.parts.some(p => p.parentGroupId === copy.rootId)) {
    copy.groups = copy.groups.filter(g => g.id !== copy.rootId)
    copy.rootId = children[0].id
    children[0].parentGroupId = null
  }
  const root = copy.groups.find(g => g.id === copy.rootId)!
  root.name = source.name
  root.extras = { ...root.extras, modlerProp: 1 }
  const document = appendImportedModel(base, copy)
  const bounds = computeWorldVertexBounds(document, [root.id])
  if (!bounds) throw new Error('The selected prop has no geometry.')
  // Keep differently sized props visible too, e.g. a hand followed by a handle.
  const existing = base.groups.filter(g => g.extras?.modlerProp === 1 && g.parentGroupId === null)
  const occupied = existing.length ? computeWorldVertexBounds(base, existing.map(g => g.id)) : null
  let x = target.x
  if (occupied &&
      target.z + bounds.size.z / 2 > occupied.min.z && target.z - bounds.size.z / 2 < occupied.max.z &&
      target.x + bounds.size.x / 2 > occupied.min.x && target.x - bounds.size.x / 2 < occupied.max.x) {
    const margin = bounds.size.x / 2 + 0.1
    x = target.x >= occupied.center.x ? occupied.max.x + margin : occupied.min.x - margin
  }
  root.position = {
    x: root.position.x + x - bounds.center.x,
    y: root.position.y - bounds.min.y,
    z: root.position.z + target.z - bounds.center.z,
  }
  assertValidProjectDocument(document)
  return { base, document, rootId: root.id }
}

export function commitPropInsert(session: EditorSession, plan: PropInsertPlan): void {
  if (session.isEditing) throw new Error('Finish the current edit before adding a prop.')
  if (session.committedDocument !== plan.base) throw new Error('The scene changed. Add the prop again.')
  if (!session.apply(() => plan.document)) throw new Error('Could not add the prop.')
}
