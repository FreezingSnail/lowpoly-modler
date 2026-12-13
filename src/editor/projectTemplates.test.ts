/**
 * Built-in template construction defaults (P05): UI New, the initial
 * blank document and MCP templates share the explicit Balanced shading
 * profile at a clean revision zero, while prior template ids, camera
 * (none authored) and part transforms are preserved. Generic
 * `createProject` stays injection-free (covered in session.test.ts).
 */
import { describe, expect, it } from 'vitest'
import { validateProjectDocument } from './document'
import {
  PROJECT_TEMPLATE_IDS,
  PROP_STARTER_GROUP_ID,
  PROP_STARTER_PART_IDS,
  createPropStarterDocument,
  createTemplateDocument,
} from './projectTemplates'
import { EditorSession } from './session'

const BALANCED_PRESENTATION = {
  ditheredLighting: true,
  grain: { cellPx: 2, strength: 0.65, bands: 4 },
}

describe('project templates — Balanced default (P05)', () => {
  it('preserves prior template ids', () => {
    expect([...PROJECT_TEMPLATE_IDS]).toEqual(['blank', 'prop-starter'])
  })

  it('blank template starts Balanced and validates clean', () => {
    const document = createTemplateDocument('blank')
    expect(document.name).toBe('Untitled project')
    expect(document.parts).toEqual([])
    expect(document.groups).toEqual([])
    expect(document.presentation).toEqual(BALANCED_PRESENTATION)
    expect(document.cameras).toBeUndefined()
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('prop-starter starts Balanced with ids, transforms and material intact', () => {
    const document = createTemplateDocument('prop-starter')
    expect(document.presentation).toEqual(BALANCED_PRESENTATION)
    expect(document.groups.map((g) => g.id)).toEqual([PROP_STARTER_GROUP_ID])
    expect(document.parts.map((p) => p.id)).toEqual([...PROP_STARTER_PART_IDS])
    expect(document.materials).toEqual([
      { id: 'material-prop-wood', name: 'Starter wood', color: [168, 124, 78, 255] },
    ])
    const seat = document.parts[0]
    expect(seat.position).toEqual({ x: 0, y: 0.62, z: 0 })
    expect(seat.scale).toEqual({ x: 1.2, y: 0.12, z: 1.2 })
    const leg = document.parts[1]
    expect(leg.position).toEqual({ x: -0.48, y: 0.28, z: 0.48 })
    expect(leg.scale).toEqual({ x: 0.12, y: 0.56, z: 0.12 })
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('both templates are clean at revision zero in a fresh session', () => {
    for (const template of PROJECT_TEMPLATE_IDS) {
      const session = new EditorSession(createTemplateDocument(template))
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
      expect(session.canRedo).toBe(false)
      expect(session.committedDocument.presentation).toEqual(
        BALANCED_PRESENTATION,
      )
    }
  })

  it('blank and prop-starter share one profile but own separate records', () => {
    const blank = createTemplateDocument('blank')
    const prop = createPropStarterDocument()
    expect(blank.presentation).toEqual(prop.presentation)
    expect(blank.presentation?.grain).not.toBe(prop.presentation?.grain)
  })

  it('prop-starter remains deterministic across builds', () => {
    expect(createTemplateDocument('prop-starter')).toEqual(
      createTemplateDocument('prop-starter'),
    )
  })
})
