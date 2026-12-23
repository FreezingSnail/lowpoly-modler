import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { createGroup, createIdentityTransform } from '../editor/document'
import ViewportDisplayStrip from '../ui/ViewportDisplayStrip'
import {
  createViewportDisplayState,
  effectiveViewportDisplay,
  reduceViewportDisplay,
  type ViewportDisplayState,
} from '../ui/viewportDisplay'
import {
  DEFAULT_RIG_VIEWPORT_PREFERENCES,
  mergeRigViewportPreferences,
  pickRigViewportTarget,
  resolveRigSelectedIds,
  selectedHierarchyScope,
  resolveRigViewportGate,
  resolveRigViewportMasks,
} from './rigViewport'
import {
  RIG_OVERLAY_COLORS,
  RigOverlay,
  type RigHitTarget,
  type RigOverlaySyncOptions,
} from './rigOverlay'
import { pickRigTarget, type RigPickOptions } from './rigPicking'
import {
  buildRigDisplay,
  type RigDisplayModel,
} from './rigDisplayModel'
import {
  createRigDisplayBranchingCharacterDocument,
  createRigDisplayMechanicalArmDocument,
  createRigDisplayUnriggedDocument,
} from './rigDisplayFixtures'
import { resolveCameraDrag } from './cameraGesture'

function characterModel(): RigDisplayModel {
  return buildRigDisplay(createRigDisplayBranchingCharacterDocument())
}

function characterBesideRunwayDocument() {
  const base = createRigDisplayBranchingCharacterDocument()
  const directBodyPivots = ['character-neck', 'character-shoulder-root-left', 'character-shoulder-root-right']
    .map((id, index) => createGroup({
      id,
      name: id,
      parentGroupId: 'rig-character',
      transform: {
        ...createIdentityTransform(),
        position: { x: index - 1, y: 2 + index * 0.2, z: 0 },
      },
    }))
  const lowerBodyPivots = [
    createGroup({
      id: 'character-knee-right',
      name: 'Right Knee',
      parentGroupId: 'character-hips',
      transform: { ...createIdentityTransform(), position: { x: 0.3, y: -0.5, z: 0 } },
    }),
    createGroup({
      id: 'character-ankle-right',
      name: 'Right Ankle',
      parentGroupId: 'character-knee-right',
      transform: { ...createIdentityTransform(), position: { x: 0, y: -0.5, z: 0 } },
    }),
  ]
  const stageRoot = createGroup({
    id: 'runway-stage',
    name: 'Runway Stage',
    parentGroupId: null,
    transform: createIdentityTransform(),
  })
  const inlays = Array.from({ length: 12 }, (_, index) =>
    createGroup({
      id: `runway-inlay-${index + 1}`,
      name: `Runway Inlay ${index + 1}`,
      parentGroupId: 'runway-stage',
      transform: {
        ...createIdentityTransform(),
        position: { x: index, y: 0.02, z: 0 },
      },
    }),
  )
  const templateTrack = base.clips[0]?.tracks[0]
  if (templateTrack === undefined) throw new Error('fixture requires an animation track')
  const stageClip = {
    id: 'runway-inlays',
    name: 'Runway inlays',
    endFrame: 24,
    loop: false,
    tracks: [
      { ...templateTrack, nodeId: 'character-ankle-right' },
      ...inlays.map((group) => ({ ...templateTrack, nodeId: group.id })),
    ],
  }
  return {
    ...base,
    groups: [...base.groups, ...directBodyPivots, ...lowerBodyPivots, stageRoot, ...inlays],
    clips: [...base.clips, stageClip],
  }
}

type DisplayPatch = Partial<
  Omit<ViewportDisplayState, 'overlays'>
> & {
  readonly overlays?: Partial<ViewportDisplayState['overlays']>
}

function displayWith(
  patch: DisplayPatch = {},
): ReturnType<typeof effectiveViewportDisplay> {
  let state = createViewportDisplayState()
  state = reduceViewportDisplay(state, {
    type: 'set-overlay',
    overlay: 'rig',
    enabled: true,
  })
  if (patch.bones === true) {
    state = reduceViewportDisplay(state, { type: 'set-bones', enabled: true })
  }
  if (patch.cleanView === true) {
    state = reduceViewportDisplay(state, { type: 'set-clean-view', enabled: true })
  }
  if (patch.xray === true) {
    state = reduceViewportDisplay(state, { type: 'set-xray', enabled: true })
  }
  if (patch.meshMode !== undefined) {
    state = reduceViewportDisplay(state, {
      type: 'set-mesh-mode',
      mode: patch.meshMode,
    })
  }
  if (patch.overlays !== undefined) {
    state = {
      ...state,
      overlays: { ...state.overlays, ...patch.overlays },
    }
  }
  return effectiveViewportDisplay(state)
}

function overlayFor(
  model: RigDisplayModel,
  options: RigOverlaySyncOptions = {},
): RigOverlay {
  const overlay = new RigOverlay({ style: 'octahedral' })
  overlay.sync(model, options)
  return overlay
}

function aimCamera(
  camera: THREE.PerspectiveCamera,
  position: readonly [number, number, number],
  target: readonly [number, number, number],
): THREE.PerspectiveCamera {
  camera.position.set(position[0], position[1], position[2])
  camera.lookAt(target[0], target[1], target[2])
  camera.updateMatrixWorld()
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert()
  return camera
}

function screenOf(
  camera: THREE.Camera,
  point: { x: number; y: number; z: number },
  width: number,
  height: number,
): { x: number; y: number } {
  camera.updateMatrixWorld()
  const projected = new THREE.Vector3(point.x, point.y, point.z).project(camera)
  return {
    x: (projected.x * 0.5 + 0.5) * width,
    y: (1 - (projected.y * 0.5 + 0.5)) * height,
  }
}

function pickOptionsAt(
  camera: THREE.Camera,
  point: { x: number; y: number; z: number },
  width = 800,
  height = 600,
): RigPickOptions {
  const screen = screenOf(camera, point, width, height)
  return { camera, width, height, x: screen.x, y: screen.y }
}

function findObject(root: THREE.Object3D, name: string): THREE.Object3D {
  let found: THREE.Object3D | undefined
  root.traverse((object) => {
    if (object.name === name && found === undefined) {
      found = object
    }
  })
  if (found === undefined) {
    throw new Error(`missing rig object ${name}`)
  }
  return found
}

function markerColor(overlay: RigOverlay, jointId: string): string {
  const marker = findObject(
    overlay.root,
    `rig-joint:${jointId}:depth`,
  ) as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>
  return `#${marker.material.color.getHexString()}`
}

describe('rig viewport preferences and gate (vxdf.7)', () => {
  it('merges style/X-Ray/toggle preferences without mutating prior state', () => {
    const initial = { ...DEFAULT_RIG_VIEWPORT_PREFERENCES }
    const next = mergeRigViewportPreferences(initial, {
      style: 'wire',
      boneXray: true,
      showLabels: true,
    })
    expect(next).toEqual({
      ...initial,
      style: 'wire',
      boneXray: true,
      showLabels: true,
    })
    expect(initial).toEqual(DEFAULT_RIG_VIEWPORT_PREFERENCES)
    expect(mergeRigViewportPreferences(next, { style: 'wire' })).toBe(next)
    expect(
      mergeRigViewportPreferences(next, {
        style: 'invalid' as never,
        showAxes: true,
      }),
    ).toEqual({ ...next, showAxes: true })
  })

  it('is visual-only outside Animate and suppresses everything under Clean View, Bones off or Rig overlay off', () => {
    for (const mode of ['object', 'shape', 'paint'] as const) {
      expect(
        resolveRigViewportGate({ mode, display: displayWith({ bones: true }) }),
      ).toEqual({ visible: true, pickable: false, reason: 'outside-animate' })
    }
    expect(
      resolveRigViewportGate({
        mode: 'animate',
        display: displayWith({ bones: true }),
      }),
    ).toEqual({ visible: true, pickable: true, reason: null })

    expect(
      resolveRigViewportGate({
        mode: 'animate',
        display: displayWith({ bones: false }),
      }),
    ).toEqual({ visible: false, pickable: false, reason: 'bones-off' })
    expect(
      resolveRigViewportGate({
        mode: 'animate',
        display: displayWith({ bones: true, cleanView: true }),
      }),
    ).toEqual({ visible: false, pickable: false, reason: 'clean-view' })
    expect(
      resolveRigViewportGate({
        mode: 'animate',
        display: displayWith({ bones: true, overlays: { rig: false } }),
      }),
    ).toEqual({ visible: false, pickable: false, reason: 'rig-overlay-off' })
  })

  it('keeps bones independent from mesh Wireframe and X-Ray modes', () => {
    for (const meshMode of ['solid', 'solid-wireframe', 'wireframe'] as const) {
      for (const xray of [false, true]) {
        const display = displayWith({ bones: true, meshMode, xray })
        expect(
          resolveRigViewportGate({ mode: 'animate', display }),
        ).toEqual({ visible: true, pickable: true, reason: null })
      }
    }
  })
})

describe('rig viewport masks and selection mapping', () => {
  const model = characterModel()

  it('hides explicit rig branches inclusively and propagates to descendants', () => {
    const masks = resolveRigViewportMasks({
      document: createRigDisplayBranchingCharacterDocument(),
      model,
      hiddenJointIds: ['character-spine'],
    })
    expect(masks.hiddenJointIds).toContain('character-spine')
    expect(masks.hiddenJointIds).toContain('character-shoulder-left')
    expect(masks.hiddenJointIds).toContain('character-hand-left')
    expect(masks.hiddenJointIds).not.toContain('character-hips')
    expect(masks.hiddenJointIds).not.toContain('rig-character')
  })

  it('maps session part locks to visible joint locks and part hide to explicit part joints', () => {
    const masks = resolveRigViewportMasks({
      document: createRigDisplayBranchingCharacterDocument(),
      model,
      hiddenPartIds: new Set(['character-hand-mesh-right']),
      lockedPartIds: new Set(['character-pad-left']),
    })
    expect(masks.hiddenJointIds).toEqual(['character-hand-mesh-right'])
    // Group shoulder-left owns pad-left; all its ancestor group bones lock too.
    expect(masks.lockedJointIds).toContain('character-shoulder-left')
    expect(masks.lockedJointIds).toContain('character-spine')
    expect(masks.lockedJointIds).toContain('character-hips')
    expect(masks.lockedJointIds).toContain('rig-character')
    expect(masks.lockedJointIds).not.toContain('character-shoulder-right')
    expect(masks.lockedJointIds).not.toContain('character-elbow-left')
  })

  it('propagates hidden branches when child joints precede parents in document order', () => {
    const base = createRigDisplayBranchingCharacterDocument()
    const childFirstDocument = {
      ...base,
      groups: [...base.groups].reverse(),
    }
    const childFirstModel = buildRigDisplay(childFirstDocument)
    expect(
      childFirstModel.jointIds.indexOf('character-shoulder-left'),
    ).toBeLessThan(childFirstModel.jointIds.indexOf('character-spine'))
    const masks = resolveRigViewportMasks({
      document: childFirstDocument,
      model: childFirstModel,
      hiddenJointIds: ['character-spine'],
    })
    expect(masks.hiddenJointIds).toContain('character-spine')
    expect(masks.hiddenJointIds).toContain('character-shoulder-left')
    expect(masks.hiddenJointIds).toContain('character-elbow-left')
    expect(masks.hiddenJointIds).toContain('character-hand-left')
    expect(masks.hiddenJointIds).toContain('character-shoulder-right')
    expect(masks.hiddenJointIds).not.toContain('character-hips')
    expect(masks.hiddenJointIds).not.toContain('rig-character')
  })

  it('locks ancestor group bones for nested locked descendants', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const masks = resolveRigViewportMasks({
      document,
      model,
      lockedPartIds: new Set(['character-hand-mesh-right']),
    })
    expect(masks.lockedJointIds).toContain('character-hand-mesh-right')
    expect(masks.lockedJointIds).toContain('character-hand-right')
    expect(masks.lockedJointIds).toContain('character-elbow-right')
    expect(masks.lockedJointIds).toContain('character-shoulder-right')
    expect(masks.lockedJointIds).toContain('character-spine')
    expect(masks.lockedJointIds).toContain('character-hips')
    expect(masks.lockedJointIds).toContain('rig-character')
    expect(masks.lockedJointIds).not.toContain('character-shoulder-left')
    expect(masks.lockedJointIds).not.toContain('character-hand-left')
  })

  it('memoizes locked-descendant masks with parity across repeated calls and fresh collections', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const baseline = resolveRigViewportMasks({
      document,
      model,
      lockedPartIds: new Set(['character-pad-left']),
    })
    for (let round = 0; round < 5; round += 1) {
      expect(
        resolveRigViewportMasks({
          document,
          model,
          lockedPartIds: new Set(['character-pad-left']),
        }),
      ).toEqual(baseline)
      expect(
        resolveRigViewportMasks({
          document,
          model,
          lockedPartIds: ['character-pad-left'],
        }),
      ).toEqual(baseline)
    }
    const unlocked = resolveRigViewportMasks({ document, model })
    expect(unlocked.lockedJointIds).toEqual([])
    expect(
      resolveRigViewportMasks({
        document,
        model,
        lockedPartIds: new Set(['character-pad-left']),
      }),
    ).toEqual(baseline)
  })

  it('invalidates memoized masks on lock/unlock set mutation and replacement', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const lockedSet = new Set<string>(['character-pad-left'])
    const locked = resolveRigViewportMasks({ document, model, lockedPartIds: lockedSet })
    expect(locked.lockedJointIds).toContain('character-shoulder-left')
    lockedSet.delete('character-pad-left')
    expect(
      resolveRigViewportMasks({ document, model, lockedPartIds: lockedSet }).lockedJointIds,
    ).toEqual([])
    lockedSet.add('character-hand-mesh-right')
    const relocked = resolveRigViewportMasks({ document, model, lockedPartIds: lockedSet })
    expect(relocked.lockedJointIds).toContain('character-hand-right')
    expect(relocked.lockedJointIds).not.toContain('character-shoulder-left')
    // Replacement collection with the original contents restores the answer.
    expect(
      resolveRigViewportMasks({
        document,
        model,
        lockedPartIds: ['character-pad-left'],
      }).lockedJointIds,
    ).toEqual(locked.lockedJointIds)
  })

  it('invalidates memoized masks on in-place hierarchy mutation and document replacement', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const before = resolveRigViewportMasks({
      document,
      model,
      lockedPartIds: new Set(['character-pad-left']),
    })
    expect(before.lockedJointIds).toContain('character-shoulder-left')
    expect(before.lockedJointIds).not.toContain('character-shoulder-right')
    const pad = document.parts.find((part) => part.id === 'character-pad-left')!
    ;(pad as { parentGroupId: string | null }).parentGroupId = 'character-shoulder-right'
    const afterMutation = resolveRigViewportMasks({
      document,
      model,
      lockedPartIds: new Set(['character-pad-left']),
    })
    expect(afterMutation.lockedJointIds).not.toContain('character-shoulder-left')
    expect(afterMutation.lockedJointIds).toContain('character-shoulder-right')
    expect(afterMutation.lockedJointIds).not.toContain('character-elbow-right')
    // A replacement document object never inherits the mutated document's
    // cache, and interleaving stays correct for both identities.
    const replacement = {
      ...document,
      parts: document.parts.map((part) =>
        part.id === 'character-pad-left'
          ? { ...part, parentGroupId: 'character-shoulder-left' }
          : part,
      ),
    }
    expect(
      resolveRigViewportMasks({
        document: replacement,
        model,
        lockedPartIds: new Set(['character-pad-left']),
      }).lockedJointIds,
    ).toEqual(before.lockedJointIds)
    expect(
      resolveRigViewportMasks({
        document,
        model,
        lockedPartIds: new Set(['character-pad-left']),
      }).lockedJointIds,
    ).toEqual(afterMutation.lockedJointIds)
  })

  it('keeps hidden and locked profiles independent under memoization', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const hiddenFirst = resolveRigViewportMasks({
      document,
      model,
      hiddenPartIds: new Set(['character-hand-mesh-right']),
      lockedPartIds: new Set(['character-pad-left']),
    })
    expect(hiddenFirst.hiddenJointIds).toEqual(['character-hand-mesh-right'])
    expect(hiddenFirst.lockedJointIds).toContain('character-shoulder-left')
    const unhidden = resolveRigViewportMasks({
      document,
      model,
      lockedPartIds: new Set(['character-pad-left']),
    })
    expect(unhidden.hiddenJointIds).toEqual([])
    expect(unhidden.lockedJointIds).toEqual(hiddenFirst.lockedJointIds)
    const hiddenRelocked = resolveRigViewportMasks({
      document,
      model,
      hiddenJointIds: ['character-spine'],
    })
    expect(hiddenRelocked.hiddenJointIds).toContain('character-hand-left')
    expect(hiddenRelocked.lockedJointIds).toEqual([])
  })

  it('keeps isolation and displayScope masks stable while locked state toggles', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const base = {
      document,
      model,
      isolatedJointId: 'character-shoulder-right',
    } as const
    const locked = resolveRigViewportMasks({
      ...base,
      lockedPartIds: new Set(['character-hand-mesh-right']),
    })
    expect(locked.visibleJointIds).toEqual([
      'character-shoulder-right',
      'character-elbow-right',
      'character-hand-right',
      'character-hand-mesh-right',
    ])
    expect(locked.lockedJointIds).toContain('character-hand-right')
    const unlocked = resolveRigViewportMasks(base)
    expect(unlocked.visibleJointIds).toEqual(locked.visibleJointIds)
    expect(unlocked.lockedJointIds).toEqual([])
    const scoped = resolveRigViewportMasks({
      document,
      model,
      displayScope: {
        kind: 'hierarchy',
        rootJointId: 'rig-character',
        excludeRootPivot: true,
      },
      lockedPartIds: new Set(['character-hand-mesh-right']),
    })
    expect(scoped.visibleJointIds).not.toContain('rig-character')
    expect(scoped.lockedJointIds).toContain('rig-character')
    const scopedUnlocked = resolveRigViewportMasks({
      document,
      model,
      displayScope: {
        kind: 'hierarchy',
        rootJointId: 'rig-character',
        excludeRootPivot: true,
      },
    })
    expect(scopedUnlocked.visibleJointIds).toEqual(scoped.visibleJointIds)
    expect(scopedUnlocked.lockedJointIds).toEqual([])
    // Re-locking after the unlocked calls restores the original masks.
    expect(
      resolveRigViewportMasks({
        ...base,
        lockedPartIds: new Set(['character-hand-mesh-right']),
      }),
    ).toEqual(locked)
  })

  it('isolates an inclusive branch allowlist while hidden ids still win', () => {
    const masks = resolveRigViewportMasks({
      document: createRigDisplayBranchingCharacterDocument(),
      model,
      isolatedJointId: 'character-shoulder-left',
      hiddenJointIds: ['character-elbow-left'],
    })
    expect(masks.visibleJointIds).toEqual([
      'character-shoulder-left',
      'character-elbow-left',
      'character-hand-left',
    ])
    expect(masks.hiddenJointIds).toEqual([
      'character-elbow-left',
      'character-hand-left',
    ])
    expect(
      resolveRigViewportMasks({
        document: createRigDisplayBranchingCharacterDocument(),
        model,
        visibleJointIds: ['character-spine'],
      }).visibleJointIds,
    ).toEqual(['character-spine'])
  })

  it('keeps a terminal pivot visible when pinning its hierarchy', () => {
    const document = characterBesideRunwayDocument()
    const model = buildRigDisplay(document)
    const leaf = model.joints.find(joint => joint.isTerminal)!
    const displayScope = selectedHierarchyScope(model, null, leaf.id)!
    expect(displayScope).toEqual({ kind: 'hierarchy', rootJointId: leaf.id, excludeRootPivot: false })
    expect(resolveRigViewportMasks({ document, model, displayScope }).visibleJointIds).toEqual([leaf.id])
    expect(selectedHierarchyScope(model, 'rig-character', leaf.id)).toEqual({
      kind: 'hierarchy', rootJointId: 'rig-character', excludeRootPivot: true,
    })
    expect(selectedHierarchyScope(model, null, null)).toBeNull()
  })

  it('omits a placement root and separate animated runway while preserving character chains, masks and picking targets', () => {
    const document = characterBesideRunwayDocument()
    const scopedModel = buildRigDisplay(document)
    const scoped = resolveRigViewportMasks({
      document,
      model: scopedModel,
      displayScope: {
        kind: 'hierarchy',
        rootJointId: 'rig-character',
        excludeRootPivot: true,
      },
      hiddenJointIds: ['character-shoulder-left'],
      lockedPartIds: new Set(['character-hand-mesh-right']),
    })
    expect(scoped.visibleJointIds).not.toContain('rig-character')
    expect(scoped.visibleJointIds).not.toContain('runway-stage')
    expect(scoped.visibleJointIds).not.toContain('runway-inlay-1')
    expect(scoped.visibleJointIds).toContain('character-hips')
    expect(scoped.visibleJointIds).toContain('character-knee-right')
    expect(scoped.visibleJointIds).toContain('character-ankle-right')
    expect(scoped.visibleJointIds).toContain('character-elbow-right')
    expect(scoped.visibleJointIds).toContain('character-hand-right')
    expect(scoped.hiddenJointIds).toContain('character-shoulder-left')
    expect(scoped.hiddenJointIds).toContain('character-elbow-left')
    expect(scoped.lockedJointIds).toContain('character-hand-right')

    const scopedOverlay = overlayFor(scopedModel, {
      visibleJointIds: scoped.visibleJointIds,
      hiddenJointIds: scoped.hiddenJointIds,
      lockedJointIds: scoped.lockedJointIds,
    })
    const allOverlay = overlayFor(scopedModel)
    try {
      const scopedHits = scopedOverlay.hitTargets.map((target) => target.id)
      expect(scopedHits).not.toContain('rig-character')
      expect(scopedHits).not.toContain('runway-inlay-1')
      expect(scopedHits).toContain('character-hips')
      expect(scopedHits).toContain('character-knee-right')
      expect(scopedHits).toContain('character-ankle-right')
      expect(scopedHits).toContain('character-elbow-right')
      expect(scopedHits).toContain('character-hand-right')
      expect(allOverlay.hitTargets.map((target) => target.id)).toContain('runway-inlay-12')
      expect(allOverlay.hitTargets.map((target) => target.id)).toContain('rig-character')
    } finally {
      scopedOverlay.dispose()
      allOverlay.dispose()
    }
  })

  it('maps selected node ids to stable rig joints and leaves unrigged parts alone', () => {
    expect(resolveRigSelectedIds(model, ['character-spine'])).toEqual([
      'character-spine',
    ])
    expect(resolveRigSelectedIds(model, ['character-pad-left'])).toEqual([
      'character-shoulder-left',
    ])
    expect(
      resolveRigSelectedIds(model, [
        'character-hand-mesh-right',
        'character-loose-prop',
        'character-spine',
      ]),
    ).toEqual(['character-hand-mesh-right', 'character-spine'])
    expect(
      resolveRigSelectedIds(
        buildRigDisplay(createRigDisplayUnriggedDocument()),
        ['prop-block-a', 'prop-block-b'],
      ),
    ).toEqual([])
  })
})

describe('rig viewport picking priority and states (vxdf.7)', () => {
  const model = characterModel()
  const joint = model.joints.find(
    (candidate) => candidate.id === 'character-spine',
  )!
  const camera = aimCamera(
    new THREE.PerspectiveCamera(45, 800 / 600, 0.1, 100),
    [0, 1.6, 4],
    [joint.worldPosition.x, joint.worldPosition.y, joint.worldPosition.z],
  )

  it('never returns rig hits for paint/shape/object modes, hidden pairs or non-click buttons', () => {
    const overlay = overlayFor(model)
    try {
      const pickOptions = pickOptionsAt(camera, joint.worldPosition)
      const animateGate = resolveRigViewportGate({
        mode: 'animate',
        display: displayWith({ bones: true }),
      })
      expect(
        pickRigViewportTarget({
          gate: animateGate,
          clickButton: true,
          targets: overlay.hitTargets,
          pickOptions,
        })?.jointId,
      ).toBe('character-spine')
      expect(
        pickRigViewportTarget({
          gate: animateGate,
          clickButton: false,
          targets: overlay.hitTargets,
          pickOptions,
        }),
      ).toBeNull()
      for (const mode of ['object', 'shape', 'paint'] as const) {
        const gate = resolveRigViewportGate({
          mode,
          display: displayWith({ bones: true }),
        })
        expect(
          pickRigViewportTarget({
            gate,
            clickButton: true,
            targets: overlay.hitTargets,
            pickOptions,
          }),
        ).toBeNull()
      }
      const cleaned = resolveRigViewportGate({
        mode: 'animate',
        display: displayWith({ bones: true, cleanView: true }),
      })
      expect(
        pickRigViewportTarget({
          gate: cleaned,
          clickButton: true,
          targets: overlay.hitTargets,
          pickOptions,
        }),
      ).toBeNull()
    } finally {
      overlay.dispose()
    }
  })

  it('keeps camera gestures ahead of rig controls and lets rig hits claim selection in Animate', () => {
    expect(resolveCameraDrag({ button: 1, altKey: false, pointerType: 'mouse', interactionMode: 'orbit', editorMode: 'animate', partHit: true, toolClaimed: false, gizmoDragging: false, dragActive: false, isPrimary: true })).toBe('orbit')
    expect(resolveCameraDrag({ button: 2, altKey: false, pointerType: 'mouse', interactionMode: 'orbit', editorMode: 'animate', partHit: true, toolClaimed: false, gizmoDragging: false, dragActive: false, isPrimary: true })).toBe('pan')
    expect(resolveCameraDrag({ button: 0, altKey: true, pointerType: 'mouse', interactionMode: 'orbit', editorMode: 'animate', partHit: true, toolClaimed: false, gizmoDragging: false, dragActive: false, isPrimary: true })).toBe('pan')
    expect(resolveCameraDrag({ button: 0, altKey: false, pointerType: 'mouse', interactionMode: 'fly', editorMode: 'animate', partHit: true, toolClaimed: false, gizmoDragging: false, dragActive: false, isPrimary: true })).toBe('look')
    expect(resolveCameraDrag({ button: 0, altKey: false, pointerType: 'mouse', interactionMode: 'orbit', editorMode: 'animate', partHit: true, toolClaimed: false, gizmoDragging: false, dragActive: false, isPrimary: true })).toBe('select')
    expect(resolveCameraDrag({ button: 0, altKey: false, pointerType: 'mouse', interactionMode: 'orbit', editorMode: 'animate', partHit: true, toolClaimed: true, gizmoDragging: false, dragActive: false, isPrimary: true })).toBeNull()
  })

  it('excludes hidden, locked and isolated targets from hitTargets and ignores non-pickable labels', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const masks = resolveRigViewportMasks({
      document,
      model,
      hiddenJointIds: ['character-shoulder-left'],
      lockedPartIds: new Set(['character-pad-left']),
      isolatedJointId: 'character-shoulder-right',
    })
    const overlay = overlayFor(model, {
      hiddenJointIds: masks.hiddenJointIds,
      lockedJointIds: masks.lockedJointIds,
      visibleJointIds: masks.visibleJointIds,
      showLabels: true,
    })
    try {
      const ids = overlay.hitTargets.map((target: RigHitTarget) => target.id)
      expect(ids).not.toContain('character-shoulder-left')
      expect(ids).not.toContain('character-spine')
      // isolation shrinks the target set to the right shoulder branch.
      expect(ids).toContain('character-shoulder-right')
      expect(ids).not.toContain('character-hips')
      expect(
        overlay.hitTargets.find(
          (target) => target.id === 'character-shoulder-right',
        )?.locked,
      ).toBe(false)
      const label = findObject(
        overlay.root,
        'rig-label:character-shoulder-right',
      )
      const raycaster = new THREE.Raycaster(
        new THREE.Vector3(0, 2, 5),
        new THREE.Vector3(0, 0, -1),
      )
      const hits: THREE.Intersection[] = []
      ;(
        label as unknown as {
          raycast: (
            raycaster: THREE.Raycaster,
            hits: THREE.Intersection[],
          ) => void
        }
      ).raycast(raycaster, hits)
      expect(hits).toHaveLength(0)
      // A locked leaf joint stays visible in the overlay but rejects picking.
      const lockedJoint = model.joints.find(
        (candidate) => candidate.id === 'character-hand-mesh-right',
      )!
      const lockedOverlay = overlayFor(model, {
        lockedJointIds: [lockedJoint.id],
      })
      try {
        const lockedCamera = aimCamera(
          new THREE.PerspectiveCamera(45, 800 / 600, 0.1, 100),
          [
            lockedJoint.worldPosition.x,
            lockedJoint.worldPosition.y,
            lockedJoint.worldPosition.z + 3,
          ],
          [
            lockedJoint.worldPosition.x,
            lockedJoint.worldPosition.y,
            lockedJoint.worldPosition.z,
          ],
        )
        const lockedOptions = pickOptionsAt(
          lockedCamera,
          lockedJoint.worldPosition,
        )
        expect(
          pickRigTarget(lockedOverlay.hitTargets, lockedOptions),
        ).toBeNull()
        expect(
          lockedOverlay.hitTargets.find(
            (target) => target.id === lockedJoint.id,
          )?.locked,
        ).toBe(true)
      } finally {
        lockedOverlay.dispose()
      }
    } finally {
      overlay.dispose()
    }
  })

  it('shows ancestor group bones locked and rejects picking them for nested locked parts', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const masks = resolveRigViewportMasks({
      document,
      model,
      lockedPartIds: new Set(['character-hand-mesh-right']),
    })
    const overlay = overlayFor(model, { lockedJointIds: masks.lockedJointIds })
    try {
      for (const id of ['character-spine', 'character-hips', 'character-elbow-right']) {
        const target = overlay.hitTargets.find(
          (candidate) => candidate.id === id,
        )
        expect(target?.locked).toBe(true)
      }
      expect(
        overlay.hitTargets.find((candidate) => candidate.id === 'character-shoulder-left')
          ?.locked,
      ).toBe(false)
      const lockedGroup = model.joints.find(
        (candidate) => candidate.id === 'character-shoulder-right',
      )!
      const lockedCamera = aimCamera(
        new THREE.PerspectiveCamera(45, 800 / 600, 0.1, 100),
        [
          lockedGroup.worldPosition.x,
          lockedGroup.worldPosition.y,
          lockedGroup.worldPosition.z + 3,
        ],
        [
          lockedGroup.worldPosition.x,
          lockedGroup.worldPosition.y,
          lockedGroup.worldPosition.z,
        ],
      )
      const options = pickOptionsAt(lockedCamera, lockedGroup.worldPosition)
      expect(pickRigTarget(overlay.hitTargets, options)).toBeNull()
      expect(
        pickRigViewportTarget({
          gate: resolveRigViewportGate({
            mode: 'animate',
            display: displayWith({ bones: true }),
          }),
          clickButton: true,
          targets: overlay.hitTargets,
          pickOptions: options,
        }),
      ).toBeNull()
    } finally {
      overlay.dispose()
    }
  })

  it('preserves picking parity when memoized locked masks toggle to unlocked', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const partJoint = model.joints.find(
      (candidate) => candidate.id === 'character-hand-mesh-right',
    )!
    const partCamera = aimCamera(
      new THREE.PerspectiveCamera(45, 800 / 600, 0.1, 100),
      [
        partJoint.worldPosition.x,
        partJoint.worldPosition.y,
        partJoint.worldPosition.z + 3,
      ],
      [
        partJoint.worldPosition.x,
        partJoint.worldPosition.y,
        partJoint.worldPosition.z,
      ],
    )
    const pickOptions = pickOptionsAt(partCamera, partJoint.worldPosition)
    const gate = resolveRigViewportGate({
      mode: 'animate',
      display: displayWith({ bones: true }),
    })
    const lockedMasks = resolveRigViewportMasks({
      document,
      model,
      lockedPartIds: new Set(['character-hand-mesh-right']),
    })
    const lockedOverlay = overlayFor(model, { lockedJointIds: lockedMasks.lockedJointIds })
    try {
      // Locked descendant locks ancestor joints and the part joint itself:
      // visible targets, but unpickable.
      expect(lockedOverlay.hitTargets.find((t) => t.id === 'character-spine')?.locked).toBe(true)
      expect(lockedOverlay.hitTargets.find((t) => t.id === partJoint.id)?.locked).toBe(true)
      expect(
        pickRigViewportTarget({
          gate,
          clickButton: true,
          targets: lockedOverlay.hitTargets,
          pickOptions,
        }),
      ).toBeNull()
    } finally {
      lockedOverlay.dispose()
    }
    // Unlocked (same document identity, new empty profile): pickable again.
    const unlockedMasks = resolveRigViewportMasks({ document, model })
    expect(unlockedMasks.lockedJointIds).toEqual([])
    const unlockedOverlay = overlayFor(model, { lockedJointIds: unlockedMasks.lockedJointIds })
    try {
      expect(unlockedOverlay.hitTargets.find((t) => t.id === 'character-spine')?.locked).toBe(false)
      expect(unlockedOverlay.hitTargets.find((t) => t.id === partJoint.id)?.locked).toBe(false)
      expect(
        pickRigViewportTarget({
          gate,
          clickButton: true,
          targets: unlockedOverlay.hitTargets,
          pickOptions,
        })?.jointId,
      ).toBe(partJoint.id)
    } finally {
      unlockedOverlay.dispose()
    }
    // Re-locking with a fresh set reproduces the locked masks exactly.
    expect(
      resolveRigViewportMasks({
        document,
        model,
        lockedPartIds: new Set(['character-hand-mesh-right']),
      }),
    ).toEqual(lockedMasks)
  })

  it('renders distinct selected, hover, parent, child, lock and IK states', () => {
    const overlay = overlayFor(model, {
      selectedIds: ['character-spine'],
      hoveredId: 'character-hips',
      lockedJointIds: ['character-shoulder-left'],
      ikJointIds: ['character-elbow-right'],
    })
    try {
      expect(markerColor(overlay, 'character-spine')).toBe(
        RIG_OVERLAY_COLORS.selected,
      )
      expect(markerColor(overlay, 'character-hips')).toBe(
        RIG_OVERLAY_COLORS.hover,
      )
      expect(markerColor(overlay, 'character-shoulder-left')).toBe(
        RIG_OVERLAY_COLORS.locked,
      )
      expect(markerColor(overlay, 'character-elbow-right')).toBe(
        RIG_OVERLAY_COLORS.ik,
      )
      // Right shoulder is a child of the selected spine.
      expect(markerColor(overlay, 'character-shoulder-right')).toBe(
        RIG_OVERLAY_COLORS.child,
      )
      expect(markerColor(overlay, 'character-elbow-left')).toBe(
        RIG_OVERLAY_COLORS.default,
      )
    } finally {
      overlay.dispose()
    }
  })

  it('reuses bone buffers across playback frames and disposes cleanly', () => {
    const document = createRigDisplayMechanicalArmDocument()
    const rest = buildRigDisplay(document)
    const posed = buildRigDisplay(document, {
      poseOverrides: new Map([
        [
          'arm-wrist',
          {
            position: { x: 0.85, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      ]),
    })
    const overlay = new RigOverlay()
    try {
      expect(overlay.sync(rest)).toBe(true)
      const boneName = 'rig-bone:segment:arm-elbow:depth'
      const before = findObject(overlay.root, boneName) as THREE.Mesh
      const geometryBefore = before.geometry
      expect(overlay.sync(posed)).toBe(true)
      const after = findObject(overlay.root, boneName) as THREE.Mesh
      expect(after).toBe(before)
      expect(after.geometry).toBe(geometryBefore)
      expect(overlay.root.parent).toBeNull()
    } finally {
      overlay.dispose()
    }
    expect(overlay.jointCount).toBe(0)
    expect(overlay.boneCount).toBe(0)
  })
})

describe('rig viewport strip and App integration contracts (vxdf.7)', () => {
  function renderStrip(
    rigPreferences = DEFAULT_RIG_VIEWPORT_PREFERENCES,
    capabilities?: { bones?: boolean },
  ): string {
    return renderToStaticMarkup(
      createElement(ViewportDisplayStrip, {
        state: createViewportDisplayState(),
        onAction: vi.fn(),
        initiallyOpenMenu: 'options',
        rigPreferences,
        onRigPreferencesChange: vi.fn(),
        capabilities,
      }),
    )
  }

  it('renders style, Bone X-Ray and joint/name/axis controls from controlled prefs', () => {
    const markup = renderStrip({
      style: 'wire',
      boneXray: true,
      showJoints: false,
      showLabels: true,
      showAxes: true,
    })
    expect(markup).toContain('Rig display')
    expect(markup).toContain('aria-label="Bone style"')
    expect(markup).toContain('data-viewport-display-bone-xray=""')
    expect(markup).toContain('data-viewport-display-bone-joints=""')
    expect(markup).toContain('data-viewport-display-bone-names=""')
    expect(markup).toContain('data-viewport-display-bone-axes=""')
    expect(markup).toContain('Bone X-Ray')
    expect(markup).toMatch(/<option value="wire"[^>]*selected[^>]*>Wire<\/option>/)
    const pressed = (attribute: string): string =>
      markup.match(new RegExp(`<button[^>]*${attribute}[^>]*>`))?.[0] ?? ''
    expect(pressed('data-viewport-display-bone-xray')).toContain('aria-pressed="true"')
    expect(pressed('data-viewport-display-bone-joints')).toContain('aria-pressed="false"')
    expect(pressed('data-viewport-display-bone-names')).toContain('aria-pressed="true"')
    expect(pressed('data-viewport-display-bone-axes')).toContain('aria-pressed="true"')
  })

  it('disables rig overlay controls when the bones capability is off', () => {
    const markup = renderStrip(DEFAULT_RIG_VIEWPORT_PREFERENCES, {
      bones: false,
    })
    expect(markup).toContain('data-capability-bones="false"')
    const boneXray = markup.match(
      /<button[^>]*data-viewport-display-bone-xray[^>]*>/,
    )?.[0]
    expect(boneXray).toContain('disabled')
    expect(
      markup.match(/<select[^>]*data-viewport-display-bone-style[^>]*>/)?.[0],
    ).toContain('disabled')
  })

  it('wires App capabilities, selection forwarding and viewport overlay lifecycle', () => {
    const app = readFileSync(
      new URL('../App.tsx', import.meta.url),
      'utf8',
    )
    expect(app).toContain('bones: true')
    expect(app).toContain('rigPreferences={rigViewportPreferences}')
    expect(app).toContain('onRigPreferencesChange={applyRigViewportPreferences}')
    expect(app).toContain('onSelectRigJoint={handleSelectRigJoint}')
    expect(app).toContain('rigIkJointIds={rigIkJointIds}')
    // Selection forwarding must not touch playhead/clip/workspace state.
    const start = app.indexOf('const handleSelectRigJoint =')
    const end = app.indexOf('const handleRenameAnimationClip', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const handler = app.slice(start, end)
    expect(handler).not.toContain('setFrame')
    expect(handler).not.toContain('setActiveClip')
    expect(handler).not.toContain('applyWorkspaceAction')
    const viewport = readFileSync(
      new URL('./Viewport.tsx', import.meta.url),
      'utf8',
    )
    expect(viewport).toContain('new RigOverlay(')
    expect(viewport).toContain('disposeRigOverlay()')
    expect(viewport).toContain('scene.remove(rigOverlay.root)')
    expect(viewport).toContain('syncRigOverlayNow()')
    expect(viewport).toContain('pickRigViewportTarget(')
    expect(viewport).toContain('buildRigDisplay(')
  })

  it('reconciles transform widgets when animateTool changes between Rig and Pose', () => {
    const viewport = readFileSync(
      new URL('./Viewport.tsx', import.meta.url),
      'utf8',
    )
    const start = viewport.indexOf('// Transform widgets only:')
    const end = viewport.indexOf('// Point-light gizmo only', start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const effect = viewport.slice(start, end)
    expect(effect).toContain('runtime.syncTransform()')
    expect(effect).toContain('runtime.requestRender()')
    expect(effect).toContain('props.transformTool,')
    expect(effect).toContain('props.animateTool,')
  })
})
