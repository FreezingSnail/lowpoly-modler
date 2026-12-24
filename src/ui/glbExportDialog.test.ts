// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import { describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'
import { boundArmDocument } from '../editor/partSkin.fixture'
import GlbExportDialog from './GlbExportDialog'
import {
  DEFAULT_GLB_EXPORT_MODE,
  buildGlbExportPlan,
  canExportGlb,
  defaultGlbLibrarySelection,
  glbExportRequest,
  toggleGlbLibraryClip,
} from './glbExportDialogModel'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const CAR_POS: Vec3 = { x: 1, y: 0, z: 0 }
const WHEEL_POS: Vec3 = { x: 0.8, y: -0.4, z: 0 }

function tf(position: Vec3, overrides: Partial<Transform> = {}): Transform {
  return {
    ...createIdentityTransform(),
    position: { ...position },
    ...overrides,
  }
}

function key(frame: number, position: Vec3) {
  return { frame, position: { ...position }, rotation: { ...IDENTITY } }
}

/**
 * A car rig project: car -> front-left wheel controls with mesh
 * attachments, one loose panel outside the rig, an eligible drive clip, an
 * eligible wheel spin, a panel clip the library picker must reject, and an
 * empty clip.
 */
function buildCarProject(options: { rig?: boolean } = {}): ProjectDocument {
  const document = createProject({
    id: 'project-car',
    name: 'Car',
    groups: [
      createGroup({
        id: 'g-car',
        name: 'Car',
        transform: tf(CAR_POS, { pivot: { x: 0.5, y: 0, z: 0 } }),
      }),
      createGroup({
        id: 'g-wheel',
        name: 'Front Left Wheel',
        parentGroupId: 'g-car',
        transform: tf(WHEEL_POS, {
          scale: { x: -1, y: 1, z: 1 },
          pivot: { x: 0, y: 0.1, z: 0 },
        }),
      }),
    ],
    parts: [
      createPart({
        id: 'part-wheel',
        name: 'Wheel Mesh',
        parentGroupId: 'g-wheel',
        mesh: createBoxMesh({ idPrefix: 'part-wheel' }),
      }),
      createPart({
        id: 'part-loose',
        name: 'Loose Panel',
        transform: tf({ x: 3, y: 0, z: 0 }),
        mesh: createBoxMesh({ idPrefix: 'part-loose' }),
      }),
    ],
    clips: [
      {
        id: 'clip-drive',
        name: 'Drive',
        endFrame: 24,
        loop: false,
        tracks: [
          { nodeId: 'g-car', keys: [key(0, CAR_POS), key(24, CAR_POS)] },
          { nodeId: 'g-wheel', keys: [key(0, WHEEL_POS), key(24, WHEEL_POS)] },
        ],
      },
      {
        id: 'clip-panel',
        name: 'Panel Flap',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'part-loose',
            keys: [key(0, { x: 3, y: 0, z: 0 }), key(24, { x: 3, y: 1, z: 0 })],
          },
        ],
      },
      {
        id: 'clip-empty',
        name: 'Empty',
        endFrame: 24,
        loop: false,
        tracks: [],
      },
    ],
  })
  return options.rig === false
    ? document
    : captureSharedRig(document, 'g-car', 'car')
}

/** Move the wheel control after capture, making the rig declaration stale. */
function movedWheelProject(): ProjectDocument {
  const document = buildCarProject()
  return {
    ...document,
    groups: document.groups.map((group) =>
      group.id === 'g-wheel'
        ? { ...group, position: { x: 9, y: 9, z: 9 } }
        : group,
    ),
  }
}

/** Drop the wheel control after capture (`missing-control` diagnostic). */
function missingWheelProject(): ProjectDocument {
  const document = buildCarProject()
  return {
    ...document,
    groups: document.groups.filter((group) => group.id !== 'g-wheel'),
    parts: document.parts.filter((part) => part.id !== 'part-wheel'),
  }
}

describe('buildGlbExportPlan', () => {
  it('defaults to the existing bundled export choice', () => {
    expect(DEFAULT_GLB_EXPORT_MODE).toBe('model-with-animations')
  })

  it('marks registered-target clips eligible and orders rows by document', () => {
    const plan = buildGlbExportPlan(buildCarProject())

    expect(plan.clipRows.map((row) => row.clipId)).toEqual([
      'clip-drive',
      'clip-panel',
      'clip-empty',
    ])
    expect(plan.clipRows[0]).toMatchObject({
      clipName: 'Drive',
      eligible: true,
      reason: null,
    })
    expect(plan.eligibleClipIds).toEqual(['clip-drive'])
    expect(plan.rigProblems).toEqual([])
  })

  it('names the ordinary part that blocks a library clip', () => {
    const plan = buildGlbExportPlan(buildCarProject())
    const panel = plan.clipRows.find((row) => row.clipId === 'clip-panel')

    expect(panel?.eligible).toBe(false)
    expect(panel?.reason).toContain('"Loose Panel" (part-loose)')
    expect(panel?.reason).toContain('not a registered shared rig control')
    expect(panel?.reason).toContain('Panel Flap')
  })

  it('explains empty clips instead of silently omitting them', () => {
    const plan = buildGlbExportPlan(buildCarProject())
    const empty = plan.clipRows.find((row) => row.clipId === 'clip-empty')

    expect(empty?.eligible).toBe(false)
    expect(empty?.reason).toContain('Clip "Empty" is empty')
    expect(empty?.runtimeName).toBeNull()
  })

  it('requires a Shared Rig before any clip can enter a library', () => {
    const plan = buildGlbExportPlan(buildCarProject({ rig: false }))
    const drive = plan.clipRows.find((row) => row.clipId === 'clip-drive')

    expect(drive?.eligible).toBe(false)
    expect(drive?.reason).toContain('declares no Shared Rig')
    expect(plan.eligibleClipIds).toEqual([])
    expect(canExportGlb(plan, 'animation-library', [])).toBe(false)
    // The bundled and model-only shapes stay available without a rig.
    expect(canExportGlb(plan, 'model-with-animations', [])).toBe(true)
    expect(canExportGlb(plan, 'model-only', [])).toBe(true)
  })

  it('names the control and field when the rig rest pose changed', () => {
    const plan = buildGlbExportPlan(movedWheelProject())

    expect(plan.rigProblems).toHaveLength(1)
    expect(plan.rigProblems[0]).toContain('"front_left_wheel"')
    expect(plan.rigProblems[0]).toContain('rest position changed')

    const drive = plan.clipRows.find((row) => row.clipId === 'clip-drive')
    expect(drive?.eligible).toBe(false)
    expect(drive?.reason).toContain('"front_left_wheel" rest position changed')
    expect(drive?.reason).toContain('Shared rig changed')

    // Every shape promises the stable layout, so all are blocked until the
    // rig is repaired — the project itself stays editable.
    expect(canExportGlb(plan, 'model-with-animations', [])).toBe(false)
    expect(canExportGlb(plan, 'model-only', [])).toBe(false)
    expect(canExportGlb(plan, 'animation-library', ['clip-drive'])).toBe(false)
  })

  it('names a missing control when the rig hierarchy lost a pivot', () => {
    const plan = buildGlbExportPlan(missingWheelProject())

    expect(plan.rigProblems.join('\n')).toContain(
      'Control "front_left_wheel" is missing from the project',
    )
  })
})

describe('library selection helpers', () => {
  it('preselects every eligible clip in document order', () => {
    const plan = buildGlbExportPlan(buildCarProject())
    expect(defaultGlbLibrarySelection(plan)).toEqual(['clip-drive'])
  })

  it('toggles clips while keeping document order', () => {
    const plan = buildGlbExportPlan(buildCarProject())

    expect(toggleGlbLibraryClip(plan, [], 'clip-drive')).toEqual([
      'clip-drive',
    ])
    expect(toggleGlbLibraryClip(plan, ['clip-drive'], 'clip-drive')).toEqual(
      [],
    )
  })

  it('requires at least one eligible selected clip for a library', () => {
    const plan = buildGlbExportPlan(buildCarProject())

    expect(canExportGlb(plan, 'animation-library', [])).toBe(false)
    expect(canExportGlb(plan, 'animation-library', ['clip-drive'])).toBe(true)
    // A forced ineligible selection can never export half a clip.
    expect(canExportGlb(plan, 'animation-library', ['clip-panel'])).toBe(
      false,
    )
    expect(
      canExportGlb(plan, 'animation-library', ['clip-drive', 'clip-panel']),
    ).toBe(false)
  })

  it('builds exporter requests with document-ordered library clip ids', () => {
    const plan = buildGlbExportPlan(buildCarProject())

    expect(glbExportRequest(plan, 'model-with-animations', [])).toEqual({
      mode: 'model-with-animations',
    })
    expect(glbExportRequest(plan, 'model-only', [])).toEqual({
      mode: 'model-only',
    })
    expect(
      glbExportRequest(plan, 'animation-library', ['clip-drive']),
    ).toEqual({ mode: 'animation-library', clipIds: ['clip-drive'] })
  })

  it('exposes the skeletal profile and gated library for a skin-v1 document (S6)', () => {
    const plan = buildGlbExportPlan(boundArmDocument())
    expect(plan.profile).toBe('skeletal')
    expect(plan.libraryGateNote).toContain('animation_library')
    expect(plan.eligibleClipIds).toContain('bend')
    expect(glbExportRequest(plan, 'animation-library', ['bend'])).toEqual({
      profile: 'skeletal',
      mode: 'animation-library',
      clipIds: ['bend'],
    })
    expect(glbExportRequest(plan, 'model-only', [])).toEqual({
      profile: 'skeletal',
      mode: 'model-only',
    })
    const rigidPlan = buildGlbExportPlan(buildCarProject())
    expect(rigidPlan.profile).toBe('rigid')
    expect(rigidPlan.libraryGateNote).toBeNull()
  })
})

function renderDialog(
  document: ProjectDocument,
  initialMode?: 'model-with-animations' | 'model-only' | 'animation-library',
): string {
  return renderToStaticMarkup(
    createElement(GlbExportDialog, {
      snapshot: { document, generation: 0 },
      ...(initialMode === undefined ? {} : { initialMode }),
      onClose: vi.fn(),
      onStatus: vi.fn(),
      onExport: vi.fn(async () => ({ status: 'cancelled' as const })),
    }),
  )
}

describe('GlbExportDialog', () => {
  it('offers all three shapes with the bundled export preselected', () => {
    const markup = renderDialog(buildCarProject())

    expect(markup).toContain('Model + Animations')
    expect(markup).toContain('Model Only')
    expect(markup).toContain('Animation Library')
    expect(markup).toContain('data-glb-export-mode="model-with-animations"')
    expect(markup).toContain('checked=""')
    expect(markup).toContain('Car.glb')
    expect(markup).toContain('staged')
  })

  it('shows the clip picker with eligibility reasons in library mode', () => {
    const markup = renderDialog(buildCarProject(), 'animation-library')

    expect(markup).toContain('Car-animations.glb')
    expect(markup).toContain('data-glb-export-clip="clip-drive"')
    expect(markup).toContain('data-glb-export-clip-reason="clip-panel"')
    expect(markup).toContain('Loose Panel')
    expect(markup).toContain('is empty — add a keyframe')
    // The eligible clip starts checked; blocked clips are disabled.
    expect(markup).toContain('checked=""')
    expect(markup).toContain('disabled=""')
  })

  it('stale → Refresh reevaluates verdict (not cached stale), extended limit inputs present', () => {
    // jsdom lacks native dialog methods the shell effect calls.
    const proto = window.HTMLDialogElement.prototype as unknown as Record<string, unknown>
    proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', '') }
    proto.close = function (this: HTMLDialogElement) { this.removeAttribute('open') }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(createElement(GlbExportDialog, {
        snapshot: { document: buildCarProject(), generation: 0 },
        onClose: vi.fn(), onStatus: vi.fn(),
        onExport: vi.fn(async () => ({ status: 'cancelled' as const })),
      }))
    })
    try {
      // extended limits exposed in dialog
      expect(container.querySelector('[data-asset-check-max-triangles]')).not.toBeNull()
      expect(container.querySelector('[data-asset-check-max-materials]')).not.toBeNull()
      expect(container.querySelector('[data-asset-check-max-textures]')).not.toBeNull()
      const verdict = () => container.querySelector('[data-game-delivery]')?.getAttribute('data-game-delivery-verdict')
      expect(verdict()).not.toBe('stale')
      const input = container.querySelector<HTMLInputElement>('[data-asset-check-max-meshes]')!
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      act(() => {
        setter.call(input, '0')
        input.dispatchEvent(new window.Event('input', { bubbles: true }))
      })
      expect(container.querySelector('[data-game-delivery-stale]')).not.toBeNull()
      expect(verdict()).toBe('stale')
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-asset-check-refresh]')!.click()
      })
      expect(container.querySelector('[data-game-delivery-stale]')).toBeNull()
      // reevaluated: maxMeshes=0 fails (1+ meshes), not cached stale verdict
      expect(verdict()).toBe('fail')
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })

  it('names the changed rig control in the dialog and blocks export', () => {
    const markup = renderDialog(movedWheelProject())

    expect(markup).toContain('data-glb-export-rig-problems=""')
    expect(markup).toContain('front_left_wheel')
    expect(markup).toContain('rest position changed')
    expect(markup).toContain('data-glb-export-confirm=""')
  })
})
