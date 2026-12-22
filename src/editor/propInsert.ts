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
  const stride = bounds.size.x + 0.1
  const copies = base.groups.filter(g => g.extras?.modlerProp === 1 && g.name === root.name).length
  root.position = {
    x: root.position.x + target.x + stride * copies - bounds.center.x,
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
