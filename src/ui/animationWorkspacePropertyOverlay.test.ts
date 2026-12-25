/**
 * 1.3.1 (C-R12-2): live workspace property-overlay sampling and viewport
 * effective-document parity. The workspace samples the same composed
 * `clipPropertyOverlay` as renders/exports (built-ins + fog + cinematic +
 * local fog + seeded particles + contact AO + light/project lanes), at
 * integer and fractional frames, with seeking/reverse and no base mutation.
 */
import { describe, expect, it } from 'vitest'
import type { AnimationClip, PropertyLane } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MaterialRecord,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { createLamp } from '../editor/lampAuthoring'
import {
  applyPropertyOverlay,
  readPropertyValue,
} from '../editor/animationEdits'
import { evaluateClipLightRig, LIGHT_PROPERTY_REGISTRY } from '../editor/lightEvaluation'
import { clipPropertyOverlay } from '../editor/animationPose'
import { PROJECT_PROPERTY_TARGET_ID } from '../editor/propertyLanes'
import {
  AnimationWorkspaceController,
  effectiveDocumentForAnimationSample,
  propertyOverlayLaneKey,
  sampledOverlayValuesFor,
  WORKSPACE_PROPERTY_REGISTRY,
} from './animationWorkspace'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function line(idPrefix: string, materialId: string): ReturnType<typeof createBoxMesh> {
  const mesh = createBoxMesh({ idPrefix })
  return { ...mesh, faces: mesh.faces.map((face) => ({ ...face, materialId })) }
}

function fixture(): {
  readonly document: ProjectDocument
  readonly clip: AnimationClip
  readonly baseline: ProjectDocument
} {
  const group = createGroup({ id: 'grp-panel', name: 'Panel rig' })
  const part = createPart({
    id: 'part-lens',
    name: 'Lens',
    parentGroupId: group.id,
    transform: createIdentityTransform(),
  })
  const other = createPart({
    id: 'part-other',
    name: 'Other',
    transform: createIdentityTransform(),
  })
  const materials: MaterialRecord[] = [
    { id: 'mat-glow', name: 'Glow', color: [40, 30, 20, 255], emissiveStrength: 0 },
    { id: 'mat-blend', name: 'Blend', color: [80, 80, 80, 255], alphaMode: 'BLEND' },
    { id: 'mat-opaque', name: 'Opaque', color: [90, 90, 90, 255], alphaMode: 'OPAQUE' },
  ]
  const clip: AnimationClip = {
    id: 'clip-live-overlay',
    name: 'Live overlay',
    endFrame: 24,
    loop: false,
    tracks: [],
    propertyTracks: [
      {
        targetKind: 'node',
        targetId: 'grp-panel',
        property: 'visible',
        keys: [
          { frame: 0, value: true },
          { frame: 12, value: false },
          { frame: 24, value: true },
        ],
      },
      {
        targetKind: 'material',
        targetId: 'mat-glow',
        property: 'emissiveStrength',
        keys: [
          { frame: 0, value: 0 },
          { frame: 12, value: 4 },
          { frame: 24, value: 8 },
        ],
      },
      {
        targetKind: 'material',
        targetId: 'mat-glow',
        property: 'emissive',
        keys: [
          { frame: 0, value: [0, 0, 0] },
          { frame: 12, value: [1, 0.5, 0.1] },
        ],
      },
      {
        targetKind: 'material',
        targetId: 'mat-blend',
        property: 'opacity',
        keys: [
          { frame: 0, value: 1 },
          { frame: 12, value: 0.25 },
        ],
      },
      {
        targetKind: 'material',
        targetId: 'mat-blend',
        property: 'tint',
        keys: [
          { frame: 0, value: [1, 1, 1] },
          { frame: 12, value: [0.5, 0.75, 1] },
        ],
      },
      {
        targetKind: 'material',
        targetId: 'mat-opaque',
        property: 'opacity',
        keys: [
          { frame: 0, value: 1 },
          { frame: 12, value: 0.5 },
        ],
      },
      {
        targetKind: 'light',
        targetId: 'lamp-spot',
        property: 'intensity',
        keys: [
          { frame: 0, value: 0 },
          { frame: 12, value: 0 },
          { frame: 13, value: 3 },
          { frame: 24, value: 3 },
        ],
      },
      {
        targetKind: 'project',
        targetId: PROJECT_PROPERTY_TARGET_ID,
        property: 'exposure',
        keys: [
          { frame: 0, value: 1 },
          { frame: 24, value: 1.5 },
        ],
      },
      {
        targetKind: 'project',
        targetId: PROJECT_PROPERTY_TARGET_ID,
        property: 'fogDensity',
        keys: [
          { frame: 0, value: 0.01 },
          { frame: 24, value: 0.05 },
        ],
      },
    ],
  }
  let document = createProject({
    groups: [group],
    parts: [
      { ...part, mesh: line('part-lens', 'mat-glow') },
      { ...other, mesh: line('part-other', 'mat-blend') },
    ],
    materials,
    clips: [clip],
    presentation: { orderedFog: { density: 0.01, clearDistance: 10, farDistance: 100 } },
  })
  document = createLamp(document, {
    lampId: 'lamp-spot',
    kind: 'spot',
    intensity: 3,
    range: 40,
    worldPosition: { x: 0, y: 2, z: 0 },
    worldRotation: IDENTITY,
  })
  return { document, clip, baseline: structuredClone(document) }
}

function startWorkspace(document: ProjectDocument) {
  const workspace = new AnimationWorkspaceController()
  workspace.syncDocument(document, 1)
  workspace.setActive(true)
  workspace.setActiveClip(document.clips[0].id)
  return workspace
}

describe('1.3.1 live workspace property overlays', () => {
  it('samples the composed overlay at integer and fractional frames with exact readback parity', () => {
    const { document, clip } = fixture()
    const workspace = startWorkspace(document)
    // Fractional frames come from transport advances (setFrame snaps paused
    // edits to whole frames), followed by integer reverse seeks.
    workspace.play()
    const ascending = [0, 6.5, 12, 12.5, 13, 18.25, 24]
    for (const target of ascending) {
      const current = workspace.getSnapshot().frame
      if (target > current) {
        workspace.advance((target - current) / 24)
      } else if (target < current) {
        workspace.setFrame(target)
        workspace.play()
      }
      const live = workspace.getSnapshot()
      const frame = live.frame
      const expected = clipPropertyOverlay(document, clip, frame, {
        registry: WORKSPACE_PROPERTY_REGISTRY,
        targetExists: (kind) => kind === 'vfx' || kind === 'light',
      })
      expect(live.propertyOverlay).toEqual(expected)
      expect(live.sampledOverlayValues).toEqual(sampledOverlayValuesFor(expected))
      expect(live.hiddenNodeIds).toEqual(frame >= 12 && frame < 24 ? ['grp-panel'] : [])
      expect(live.propertyApplication?.document).not.toBe(document)

      // Sampled effective values equal the native property-keys readback
      // at whole frames (the readback API itself is integer-frame only).
      if (Number.isInteger(frame)) {
        const glow = readPropertyValue(
          document,
          clip.id,
          { targetKind: 'material', targetId: 'mat-glow', property: 'emissiveStrength' },
          frame,
          { registry: WORKSPACE_PROPERTY_REGISTRY },
        )
        expect(live.sampledOverlayValues?.get(
          propertyOverlayLaneKey('material', 'mat-glow', 'emissiveStrength'),
        )).toEqual(glow.effectiveValue)

        const emission = readPropertyValue(
          document,
          clip.id,
          { targetKind: 'material', targetId: 'mat-glow', property: 'emissive' },
          frame,
          { registry: WORKSPACE_PROPERTY_REGISTRY },
        )
        expect(live.sampledOverlayValues?.get(
          propertyOverlayLaneKey('material', 'mat-glow', 'emissive'),
        )).toEqual(emission.effectiveValue)

        const lamp = readPropertyValue(
          document,
          clip.id,
          { targetKind: 'light', targetId: 'lamp-spot', property: 'intensity' },
          frame,
          { registry: LIGHT_PROPERTY_REGISTRY },
        )
        expect(live.sampledOverlayValues?.get(
          propertyOverlayLaneKey('light', 'lamp-spot', 'intensity'),
        )).toEqual(lamp.effectiveValue)
      }
    }
    for (const frame of [18, 12.5, 6.5, 0]) {
      workspace.setFrame(frame)
      const live = workspace.getSnapshot()
      const expected = clipPropertyOverlay(document, clip, live.frame, {
        registry: WORKSPACE_PROPERTY_REGISTRY,
        targetExists: (kind) => kind === 'vfx' || kind === 'light',
      })
      expect(live.frame).toBe(Math.round(frame))
      expect(live.propertyOverlay).toEqual(expected)
    }
    // No base document mutation across reads, seeks and reverse seeks.
    expect(document).toEqual(fixture().document)
  })

  it('applies node visibility, material and ordered-fog lanes to an effective document without proxy geometry', () => {
    const { document } = fixture()
    const workspace = startWorkspace(document)
    workspace.setFrame(18)
    const overlay = workspace.getSnapshot().propertyOverlay!
    const effective = effectiveDocumentForAnimationSample(
      document,
      overlay,
      new Set(['part-other']),
    )
    // Group hidden lane expands to descendant part ids and merges existing hidden ids.
    expect([...effective.hiddenPartIds].sort()).toEqual(['part-lens', 'part-other'])
    expect(effective.hiddenNodeIds).toEqual(['grp-panel'])
    const glow = effective.document.materials?.find((m) => m.id === 'mat-glow')
    expect(glow?.emissiveStrength).toBe(6)
    expect(glow?.emissive).toEqual([1, 0.5, 0.1])
    const blend = effective.document.materials?.find((m) => m.id === 'mat-blend')
    expect(blend?.color[3]).toBe(64) // 0.25 * 255 rounded
    expect(blend?.mapTint).toEqual([0.5, 0.75, 1])
    // OPAQUE opacity lane is reported unsupported, never applied.
    expect(effective.unsupported.some((u) => u.targetId === 'mat-opaque')).toBe(true)
    expect(effective.document.materials?.find((m) => m.id === 'mat-opaque')?.color[3]).toBe(255)
    // Ordered fog lane merges onto presentation (sceneRender parity).
    expect(effective.document.presentation?.orderedFog?.density).toBeCloseTo(0.04, 6)
    // Base document untouched, no proxy geometry added.
    expect(document.parts.length).toBe(2)
    expect(document.materials?.find((m) => m.id === 'mat-glow')?.emissiveStrength).toBe(0)
    expect(workspace.getSnapshot().propertyApplication?.document.materials?.find((m) => m.id === 'mat-glow')?.emissiveStrength).toBe(6)
  })

  it('consumes light/project lanes through the merged registry in sync with the light evaluator', () => {
    const { document, clip } = fixture()
    const workspace = startWorkspace(document)
    workspace.play()
    for (const frame of [0, 12.5, 13, 24]) {
      const current = workspace.getSnapshot().frame
      if (frame > current) workspace.advance((frame - current) / 24)
      else if (frame < current) workspace.setFrame(frame)
      const live = workspace.getSnapshot()
      const overlay = live.propertyOverlay!
      const rig = evaluateClipLightRig(document, clip, live.frame, {
        registry: WORKSPACE_PROPERTY_REGISTRY,
      })
      const intensity = overlay.values.find(
        (entry) => entry.targetKind === 'light' && entry.property === 'intensity',
      )?.value
      expect(intensity).toBe(rig.lights[0].record.intensity)
    }
  })

  it('keeps legacy clips byte-identical with an empty overlay and identity effective document', () => {
    const legacy: AnimationClip = {
      id: 'clip-legacy',
      name: 'Legacy',
      endFrame: 24,
      loop: false,
      tracks: [],
    }
    const document = createProject({
      parts: [createPart({ id: 'part-a', name: 'A', transform: createIdentityTransform() })],
      clips: [legacy],
    })
    const workspace = startWorkspace(document)
    const initial = workspace.getSnapshot()
    expect(initial.propertyOverlay).toEqual({ frame: 0, values: [] })
    expect(initial.sampledOverlayValues?.size).toBe(0)
    expect(initial.propertyApplication?.document).toBe(document)
    expect(initial.hiddenNodeIds).toEqual([])
    const effective = effectiveDocumentForAnimationSample(document, initial.propertyOverlay!)
    expect(effective.document).toBe(document)
    expect(effective.hiddenPartIds.size).toBe(0)
    const baseHiddenPartIds = new Set<string>(['part-a'])
    const withBase = effectiveDocumentForAnimationSample(
      document,
      initial.propertyOverlay!,
      baseHiddenPartIds,
    )
    expect(withBase.document).toBe(document)
    expect(withBase.hiddenPartIds).toBe(baseHiddenPartIds)
    workspace.setFrame(12.5)
    expect(workspace.getSnapshot().propertyOverlay).toEqual({ frame: 13, values: [] })
    expect(workspace.getSnapshot().propertyApplication?.document).toBe(document)
  })

  it('keeps legacy documentSyncCount stable across advances (F1/F2 structural-sync deps)', () => {
    const legacy: AnimationClip = {
      id: 'clip-legacy-sync',
      name: 'Legacy sync',
      endFrame: 24,
      loop: true,
      tracks: [],
    }
    const document = createProject({
      parts: [createPart({ id: 'part-a', name: 'A', transform: createIdentityTransform() })],
      clips: [legacy],
    })
    const workspace = startWorkspace(document)
    const baseHiddenPartIds = new Set<string>()
    const outlines = false
    const previewOverrides = new Map()
    const antialiasKey = 'default'
    let documentSyncCount = 0
    let lastDeps: readonly unknown[] | null = null
    const publishEffective = () => {
      const live = workspace.getSnapshot()
      const effective = effectiveDocumentForAnimationSample(
        document,
        live.propertyOverlay ?? { frame: live.frame, values: [] },
        baseHiddenPartIds,
      )
      // Exact dep tuple of Viewport's structural DocumentScene.sync effect.
      const deps = [
        effective.document,
        effective.hiddenPartIds,
        outlines,
        previewOverrides,
        antialiasKey,
      ]
      if (lastDeps === null || deps.some((dep, index) => dep !== lastDeps![index])) {
        documentSyncCount += 1
        lastDeps = deps
      }
      return effective
    }
    publishEffective()
    workspace.play()
    for (let step = 0; step < 12; step += 1) {
      workspace.advance(1 / 24)
      const effective = publishEffective()
      expect(effective.document).toBe(document)
      expect(effective.hiddenPartIds).toBe(baseHiddenPartIds)
    }
    workspace.setFrame(6.5)
    publishEffective()
    expect(documentSyncCount).toBe(1)
  })

  it('preserves F2 structural identity across fractional advances with property lanes', () => {
    const { document } = fixture()
    const workspace = startWorkspace(document)
    workspace.play()
    const structural = workspace.getStructuralSnapshot()
    workspace.advance(0.25)
    workspace.advance(0.25)
    expect(workspace.getStructuralSnapshot()).toBe(structural)
    expect(workspace.getSnapshot().propertyOverlay?.frame).toBe(12)
  })

  it('skips unregistered lanes rather than throwing during playback', () => {
    const { document, clip } = fixture()
    const unknown: PropertyLane = {
      targetKind: 'material',
      targetId: 'mat-glow',
      property: 'notRegistered',
      keys: [{ frame: 0, value: 1 }],
    }
    const withUnknown: ProjectDocument = {
      ...document,
      clips: [{ ...clip, propertyTracks: [...(clip.propertyTracks ?? []), unknown] }],
    }
    const workspace = startWorkspace(withUnknown)
    expect(() => workspace.setFrame(6.5)).not.toThrow()
    expect(workspace.getSnapshot().propertyOverlay?.values.some(
      (entry) => entry.property === 'notRegistered',
    )).toBe(false)
  })

  it('applies overlay through applyPropertyOverlay exactly as the shot renderer does', () => {
    const { document } = fixture()
    const workspace = startWorkspace(document)
    workspace.setFrame(12.25)
    const overlay = workspace.getSnapshot().propertyOverlay!
    const shot = applyPropertyOverlay(document, overlay)
    const live = effectiveDocumentForAnimationSample(document, overlay)
    expect(live.document.materials).toEqual(shot.document.materials)
    expect(live.hiddenNodeIds).toEqual(shot.hiddenNodeIds)
  })
})
