/**
 * Built-in project templates for MCP `new_project` (lowpoly-modler-aa8.3).
 *
 * Templates are constructed documents, never files: the same builders the
 * editor uses for primitives assemble them deterministically (stable ids,
 * names and mesh ids on every build), validate cleanly, and enter the
 * editor through the ordinary project-replacement lifecycle — the same
 * path as the UI's New command and opening archive bytes.
 */

import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Rgba,
  type Transform,
} from './document'
import { createBoxMesh } from './primitives'
import {
  balancedNewProjectPresentation,
  createNewSessionDocument,
} from './session'

export const PROJECT_TEMPLATE_IDS = ['blank', 'prop-starter'] as const

export type ProjectTemplateId = (typeof PROJECT_TEMPLATE_IDS)[number]

export function isProjectTemplateId(value: unknown): value is ProjectTemplateId {
  return value === 'blank' || value === 'prop-starter'
}

/** Wood tone shared by the starter material record and its solid faces. */
export const PROP_STARTER_WOOD: Rgba = [168, 124, 78, 255]

export const PROP_STARTER_GROUP_ID = 'group-prop-starter'

/** Starter part ids in document order: seat first, then the four legs. */
export const PROP_STARTER_PART_IDS = [
  'part-prop-seat',
  'part-prop-leg-front-left',
  'part-prop-leg-front-right',
  'part-prop-leg-back-left',
  'part-prop-leg-back-right',
] as const

function transformed(overrides: Partial<Transform>): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function boxPart(
  id: string,
  name: string,
  position: Transform['position'],
  scale: Transform['scale'],
): ProjectDocument['parts'][number] {
  return createPart({
    id,
    name,
    parentGroupId: PROP_STARTER_GROUP_ID,
    mesh: createBoxMesh({ idPrefix: id, baseColor: PROP_STARTER_WOOD }),
    transform: transformed({ position, scale }),
  })
}

/**
 * Deterministic starter prop: a small four-legged stool under one group,
 * with one named material. Legs span y 0→0.56; the seat slab sits on top
 * (centre y 0.62, thickness 0.12).
 */
export function createPropStarterDocument(): ProjectDocument {
  const leg = (id: string, name: string, x: number, z: number) =>
    boxPart(id, name, { x, y: 0.28, z }, { x: 0.12, y: 0.56, z: 0.12 })
  return createProject({
    id: 'project-prop-starter',
    name: 'Prop starter',
    groups: [
      createGroup({
        id: PROP_STARTER_GROUP_ID,
        name: 'Prop starter',
        parentGroupId: null,
      }),
    ],
    parts: [
      boxPart(
        'part-prop-seat',
        'Seat',
        { x: 0, y: 0.62, z: 0 },
        { x: 1.2, y: 0.12, z: 1.2 },
      ),
      leg('part-prop-leg-front-left', 'Leg front left', -0.48, 0.48),
      leg('part-prop-leg-front-right', 'Leg front right', 0.48, 0.48),
      leg('part-prop-leg-back-left', 'Leg back left', -0.48, -0.48),
      leg('part-prop-leg-back-right', 'Leg back right', 0.48, -0.48),
    ],
    materials: [
      { id: 'material-prop-wood', name: 'Starter wood', color: [...PROP_STARTER_WOOD] },
    ],
    // Fresh starter construction starts Balanced, like UI New (P05).
    presentation: balancedNewProjectPresentation(),
  })
}

/** Build one built-in template document. `blank` is the UI New default. */
export function createTemplateDocument(template: ProjectTemplateId): ProjectDocument {
  switch (template) {
    case 'blank':
      return createNewSessionDocument()
    case 'prop-starter':
      return createPropStarterDocument()
  }
}
