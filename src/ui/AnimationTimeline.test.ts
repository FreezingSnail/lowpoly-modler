import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import AnimationTimeline, {
  submitCameraCutInsert,
  submitCameraCutRemove,
  submitCameraCutRetime,
} from './AnimationTimeline'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function key(frame: number, x: number): PoseKey {
  return {
    frame,
    position: { x, y: 0, z: 0 },
    rotation: { ...IDENTITY },
  }
}

function scaledKey(frame: number, x: number, scale: PoseKey['scale']): PoseKey {
  return { ...key(frame, x), ...(scale === undefined ? {} : { scale }) }
}

function documentWithClip(loop: boolean, keys: PoseKey[]): {
  document: ProjectDocument
  clip: AnimationClip
} {
  const group = createGroup({ id: 'group-rig', name: 'Rig' })
  const part = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: group.id,
    transform: {
      ...createIdentityTransform(),
      position: { x: 1, y: 0, z: 0 },
    },
  })
  const clip: AnimationClip = {
    id: 'clip-door',
    name: 'Door swing',
    endFrame: 24,
    loop,
    tracks: [{ nodeId: 'part-door', keys }],
  }
  return {
    document: createProject({
      groups: [group],
      parts: [part],
      clips: [clip],
    }),
    clip,
  }
}

function renderTimeline(
  document: ProjectDocument,
  clip: AnimationClip,
  options: {
    frame?: number
    selectedScale?: { x: number; y: number; z: number } | null
    selectedNodeId?: string | null
    selectedNodeName?: string | null
    selectedNodeEditable?: boolean
    autoKey?: boolean
    selectedCameraId?: string | null
    selectedCameraName?: string | null
    selectedCameraLocked?: boolean
    onSetCameraKey?: () => void
    onApplyCameraPreset?: (
      cameraId: string,
      request: unknown,
      options?: { confirmReplace?: boolean },
    ) => void
    onApplyCameraFollow?: (
      cameraId: string,
      request: unknown,
      options?: { confirmReplace?: boolean },
    ) => void
    onApplyCameraFlythrough?: (
      cameraId: string,
      request: unknown,
      options?: { confirmReplace?: boolean },
    ) => void
    cameraPathEditing?: boolean
    cameraPathPoints?: readonly { x: number; y: number; z: number }[]
    cameraPathClosed?: boolean
    cameraPathSelectedIndex?: number | null
    onToggleCameraPathEditing?: () => void
    onCameraPathClosedChange?: (closed: boolean) => void
    onCameraPathSelectPoint?: (index: number | null) => void
    onCameraPathAddPoint?: () => void
    onCameraPathRemovePoint?: (index: number) => void
    onCameraPathReset?: () => void
    onInsertCameraCut?: (frame: number, cameraId: string) => void
    onRetimeCameraCut?: (fromFrame: number, toFrame: number) => void
    onRemoveCameraCut?: (frame: number) => void
  } = {},
): string {
  return renderToStaticMarkup(
    createElement(AnimationTimeline, {
      document,
      activeClip: clip,
      selectedNodeId: options.selectedNodeId ?? 'part-door',
      selectedNodeName:
        options.selectedNodeName === undefined
          ? 'Door'
          : options.selectedNodeName,
      selectedNodeEditable: options.selectedNodeEditable ?? true,
      selectedScale: options.selectedScale ?? null,
      frame: options.frame ?? 0,
      playing: false,
      staged: false,
      autoKey: options.autoKey ?? false,
      onToggleAutoKey: vi.fn(),
      onCreateClip: vi.fn(),
      onRenameClip: vi.fn(),
      onDeleteClip: vi.fn(),
      onSelectClip: vi.fn(),
      onSelectNode: vi.fn(),
      onScrub: vi.fn(),
      onTogglePlay: vi.fn(),
      onToggleLoop: vi.fn(),
      onCloseLoop: vi.fn(),
      vertexSnapEnabled: false,
      onToggleVertexSnap: vi.fn(),
      onSetLength: vi.fn(),
      onSetKey: vi.fn(),
      onMoveKey: vi.fn(),
      onDeleteKey: vi.fn(),
      ...(options.selectedCameraId === undefined
        ? {}
        : { selectedCameraId: options.selectedCameraId }),
      ...(options.selectedCameraName === undefined
        ? {}
        : { selectedCameraName: options.selectedCameraName }),
      ...(options.selectedCameraLocked === undefined
        ? {}
        : { selectedCameraLocked: options.selectedCameraLocked }),
      ...(options.onSetCameraKey === undefined
        ? {}
        : { onSetCameraKey: options.onSetCameraKey }),
      ...(options.onApplyCameraPreset === undefined
        ? {}
        : {
            onApplyCameraPreset: options.onApplyCameraPreset as never,
          }),
      ...(options.onApplyCameraFollow === undefined
        ? {}
        : {
            onApplyCameraFollow: options.onApplyCameraFollow as never,
          }),
      ...(options.onApplyCameraFlythrough === undefined
        ? {}
        : {
            onApplyCameraFlythrough: options.onApplyCameraFlythrough as never,
          }),
      cameraPathEditing: options.cameraPathEditing ?? false,
      ...(options.cameraPathPoints === undefined
        ? {}
        : { cameraPathPoints: options.cameraPathPoints }),
      cameraPathClosed: options.cameraPathClosed ?? false,
      cameraPathSelectedIndex: options.cameraPathSelectedIndex ?? null,
      ...(options.onToggleCameraPathEditing === undefined
        ? {}
        : { onToggleCameraPathEditing: options.onToggleCameraPathEditing }),
      ...(options.onCameraPathClosedChange === undefined
        ? {}
        : { onCameraPathClosedChange: options.onCameraPathClosedChange }),
      ...(options.onCameraPathSelectPoint === undefined
        ? {}
        : { onCameraPathSelectPoint: options.onCameraPathSelectPoint }),
      ...(options.onCameraPathAddPoint === undefined
        ? {}
        : { onCameraPathAddPoint: options.onCameraPathAddPoint }),
      ...(options.onCameraPathRemovePoint === undefined
        ? {}
        : { onCameraPathRemovePoint: options.onCameraPathRemovePoint }),
      ...(options.onCameraPathReset === undefined
        ? {}
        : { onCameraPathReset: options.onCameraPathReset }),
      ...(options.onInsertCameraCut === undefined
        ? {}
        : { onInsertCameraCut: options.onInsertCameraCut }),
      ...(options.onRetimeCameraCut === undefined
        ? {}
        : { onRetimeCameraCut: options.onRetimeCameraCut }),
      ...(options.onRemoveCameraCut === undefined
        ? {}
        : { onRemoveCameraCut: options.onRemoveCameraCut }),
    }),
  )
}

function robotDocumentWithClip(): {
  document: ProjectDocument
  clip: AnimationClip
} {
  const body = createGroup({ id: 'group-body', name: 'Body' })
  const thigh = createGroup({
    id: 'group-thigh',
    name: 'Left thigh',
    parentGroupId: body.id,
  })
  const shin = createPart({
    id: 'part-shin',
    name: 'Left shin',
    parentGroupId: thigh.id,
  })
  const loose = createPart({ id: 'part-loose', name: 'Loose arm' })
  const clip: AnimationClip = {
    id: 'clip-walk',
    name: 'Walk',
    endFrame: 24,
    loop: false,
    tracks: [
      { nodeId: 'part-shin', keys: [key(0, 3), key(24, 3)] },
      { nodeId: 'group-body', keys: [key(0, 1), key(12, 1), key(24, 1)] },
      { nodeId: 'group-thigh', keys: [key(0, 2), key(24, 2)] },
    ],
  }
  return {
    document: createProject({
      groups: [body, thigh],
      parts: [shin, loose],
      clips: [clip],
    }),
    clip,
  }
}

describe('AnimationTimeline scale state', () => {
  it('shows the selected target scale and a scale key at the current frame', () => {
    const { document, clip } = documentWithClip(false, [
      scaledKey(0, 1, { x: 2, y: 0.5, z: 2 }),
      key(24, 1),
    ])
    const markup = renderTimeline(document, clip, {
      frame: 0,
      selectedScale: { x: 2, y: 0.5, z: 2 },
    })

    expect(markup).toContain('data-animation-target-scale="2, 0.5, 2"')
    expect(markup).toContain('data-animation-scale-key-state="keyed"')
    expect(markup).toContain('Scale key at this frame')
  })

  it('marks a key without scale as inheriting the rest scale', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1), key(24, 1)])
    const markup = renderTimeline(document, clip, {
      frame: 0,
      selectedScale: { x: 1, y: 1, z: 1 },
    })

    expect(markup).toContain('data-animation-scale-key-state="rest"')
    expect(markup).toContain('Key here inherits rest scale')
  })

  it('reports no scale key when the playhead is between keys', () => {
    const { document, clip } = documentWithClip(false, [
      scaledKey(0, 1, { x: 1, y: 1, z: 1 }),
      scaledKey(24, 3, { x: 3, y: 3, z: 3 }),
    ])
    const markup = renderTimeline(document, clip, {
      frame: 6,
      selectedScale: { x: 1.5, y: 1.5, z: 1.5 },
    })

    expect(markup).toContain('data-animation-scale-key-state="no-key"')
    expect(markup).toContain('No scale key at this frame')
    expect(markup).toContain('data-animation-target-scale="1.5, 1.5, 1.5"')
  })

  it('mentions resize in the authoring hint', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1)])
    expect(renderTimeline(document, clip)).toContain(
      'Move, rotate or resize the selected target',
    )
  })
})

describe('AnimationTimeline multi-target rows', () => {
  it('shows every keyed target in scene-tree order plus the selected unkeyed target', () => {
    const { document, clip } = robotDocumentWithClip()
    const markup = renderTimeline(document, clip, {
      selectedNodeId: 'part-loose',
      selectedNodeName: 'Loose arm',
    })

    expect(markup).toContain('data-animation-row-count="4"')
    const body = markup.indexOf('data-animation-row-node-id="group-body"')
    const thigh = markup.indexOf('data-animation-row-node-id="group-thigh"')
    const shin = markup.indexOf('data-animation-row-node-id="part-shin"')
    const loose = markup.indexOf('data-animation-row-node-id="part-loose"')
    expect(body).toBeGreaterThan(-1)
    expect(body).toBeLessThan(thigh)
    expect(thigh).toBeLessThan(shin)
    expect(shin).toBeLessThan(loose)
    // Nested rows are indented by depth (depth 2 shin pads 24px).
    expect(markup).toContain('padding-left:24px')
    expect(markup).toContain('data-animation-row-depth="2"')
    // Keys render per row with frames a keyboard user can reach.
    expect(markup).toContain('data-animation-key-frames="0,12,24"')
    expect(markup).toContain('aria-label="Key for Body at frame 12"')
    expect(markup).toContain('aria-label="Select Body"')
    // The unkeyed selected row has no keys yet.
    expect(markup).toContain('data-animation-row-keyed="false"')
  })

  it('omits the unkeyed selected row when the target is not editable', () => {
    const { document, clip } = robotDocumentWithClip()
    const markup = renderTimeline(document, clip, {
      selectedNodeId: 'part-loose',
      selectedNodeName: 'Loose arm',
      selectedNodeEditable: false,
    })
    expect(markup).toContain('>Loose arm</span>')
    expect(markup).not.toContain('data-animation-row-node-id="part-loose"')
    expect(markup).toContain('data-animation-row-count="3"')
  })

  it('offers clip rename/delete and the Add Keyframe action', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1)])
    const markup = renderTimeline(document, clip)
    expect(markup).toContain('data-animation-clip-name-input')
    expect(markup).toContain('value="Door swing"')
    expect(markup).toContain('data-animation-rename-clip')
    expect(markup).toContain('Rename Clip')
    expect(markup).toContain('data-animation-delete-clip')
    expect(markup).toContain('Delete Clip')
    expect(markup).toContain('>Add Keyframe</button>')
    expect(markup).toContain('data-animation-set-key')
  })
})

describe('AnimationTimeline loop closure', () => {
  it('warns with node ids, names and differing channels and offers Close Loop', () => {
    const { document, clip } = documentWithClip(true, [key(0, 1), key(24, 3)])
    const markup = renderTimeline(document, clip)

    expect(markup).toContain('data-animation-loop-state="open"')
    expect(markup).toContain('Loop seam open')
    expect(markup).toContain('Door (part-door): position')
    expect(markup).toContain('data-animation-close-loop')
  })

  it('does not warn for a closed loop or a one-shot clip', () => {
    const closed = documentWithClip(true, [key(0, 1), key(24, 1)])
    const oneShot = documentWithClip(false, [key(0, 1), key(24, 3)])

    expect(renderTimeline(closed.document, closed.clip)).toContain(
      'data-animation-loop-state="closed"',
    )
    expect(renderTimeline(closed.document, closed.clip)).not.toContain(
      'data-animation-loop-warning',
    )
    expect(renderTimeline(oneShot.document, oneShot.clip)).toContain(
      'data-animation-loop-state="off"',
    )
    expect(renderTimeline(oneShot.document, oneShot.clip)).not.toContain(
      'data-animation-loop-warning',
    )
  })
})

describe('AnimationTimeline Auto Key toggle', () => {
  it('renders the armed state visibly and reports it on the panel', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1), key(24, 1)])

    const armed = renderTimeline(document, clip, { autoKey: true })
    expect(armed).toContain('data-animation-auto-key-state="true"')
    expect(armed).toMatch(/data-animation-auto-key=""[^>]*aria-pressed="true"/)
    expect(armed).toContain('Auto Key')
    expect(armed).toContain('completed drag writes one key')

    const off = renderTimeline(document, clip, { autoKey: false })
    expect(off).toContain('data-animation-auto-key-state="false"')
    expect(off).toMatch(/data-animation-auto-key=""[^>]*aria-pressed="false"/)
  })
})

describe('AnimationTimeline camera lane (FL8.10)', () => {
  const cameraKey = (frame: number) => ({
    frame,
    eye: { x: 0, y: 2, z: 10 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    focus: 10,
    fovDegrees: 50,
  })

  function documentWithCameraClip(): {
    document: ProjectDocument
    clip: AnimationClip
  } {
    const base = documentWithClip(false, [key(0, 1), key(24, 1)])
    const document: ProjectDocument = {
      ...base.document,
      cameras: [
        {
          id: 'part-door',
          name: 'Same id camera',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
      ],
    }
    return {
      document,
      clip: {
        ...base.clip,
        cameraTracks: [
          {
            cameraId: 'part-door',
            keys: [cameraKey(0), cameraKey(12), cameraKey(24)],
          },
        ],
      },
    }
  }

  it('renders keyed camera rows with a camera lane marker and Add Camera Key action', () => {
    const { document, clip } = documentWithCameraClip()
    const markup = renderTimeline(document, clip, {
      selectedCameraId: 'part-door',
      selectedCameraName: 'Same id camera',
      onSetCameraKey: vi.fn(),
    })

    expect(markup).toContain('data-animation-row-kind="camera"')
    expect(markup).toContain('data-animation-row-camera-id="part-door"')
    expect(markup).toContain('data-animation-key-target-kind="camera"')
    expect(markup).toContain('aria-label="Key for Same id camera at frame 12"')
    expect(markup).toContain('data-animation-set-camera-key=""')
    expect(markup).toContain('Add Camera Key')
    expect(markup).toContain('data-animation-selected-camera=""')
    expect(markup).toContain('Camera: Same id camera')
    expect(markup).toContain('data-animation-row-node-id="part-door"')
  })

  it('disables Add Camera Key when the selected camera is locked or absent', () => {
    const { document, clip } = documentWithCameraClip()
    const locked = renderTimeline(document, clip, {
      selectedCameraId: 'part-door',
      selectedCameraName: 'Same id camera',
      selectedCameraLocked: true,
      onSetCameraKey: vi.fn(),
    })
    expect(locked).toMatch(
      /data-animation-set-camera-key=""[^>]*disabled=""/,
    )
    expect(locked).toContain('Camera: Same id camera · locked')
  })
})

describe('AnimationTimeline camera motion preset preview (FL8.12)', () => {
  const cameraKey = (frame: number) => ({
    frame,
    eye: { x: 0, y: 2, z: 10 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    focus: 10,
    fovDegrees: 50,
  })

  function presetFixture(
    locked = false,
    keyFrames: readonly number[] | null = [0, 12, 24],
  ): {
    document: ProjectDocument
    clip: AnimationClip
  } {
    const base = documentWithClip(false, [key(0, 1), key(24, 1)])
    const clip: AnimationClip = {
      ...base.clip,
      ...(keyFrames === null
        ? {}
        : {
            cameraTracks: [
              {
                cameraId: 'part-door',
                keys: keyFrames.map((frame) => cameraKey(frame)),
              },
            ],
          }),
    }
    const document: ProjectDocument = {
      ...base.document,
      cameras: [
        {
          id: 'part-door',
          name: 'Orbit camera',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
          ...(locked ? { locked: true } : {}),
        },
      ],
      clips: [clip],
    }
    return { document, clip }
  }

  it('previews generated keys, range, closure and allows a conflict-free apply', () => {
    const { document, clip } = presetFixture(false, null)
    const clean = clip
    const markup = renderTimeline(document, clean, {
      selectedCameraId: 'part-door',
      selectedCameraName: 'Orbit camera',
      onApplyCameraPreset: vi.fn(),
    })
    expect(markup).toContain('data-camera-preset-panel=""')
    expect(markup).toContain('data-camera-preset-preview=""')
    expect(markup).toContain('data-camera-preset-kind=""')
    expect(markup).toContain('data-camera-preset-start=""')
    expect(markup).toContain('data-camera-preset-end=""')
    expect(markup).toContain('data-camera-preset-amplitude=""')
    expect(markup).toContain('data-camera-preset-axis=""')
    expect(markup).toContain('data-camera-preset-pivot-x=""')
    expect(markup).toContain('data-camera-preset-pivot-y=""')
    expect(markup).toContain('data-camera-preset-pivot-z=""')
    expect(markup).toContain('data-camera-preset-sweep=""')
    expect(markup).toContain('data-camera-preset-easing=""')
    expect(markup).toContain('data-camera-preset-loop=""')
    expect(markup).toContain('data-camera-preset-key-count="9"')
    expect(markup).toContain('data-camera-preset-key-frames="0,3,6,9,12,15,18,21,24"')
    expect(markup).toContain('data-camera-preset-range="0-24"')
    expect(markup).toContain('data-camera-preset-closure="closed"')
    expect(markup).toContain('data-camera-preset-max-rotation-step="45.00"')
    expect(markup).toContain('data-camera-preset-duration="1.00"')
    expect(markup).toContain('Replace range 0–24')
    expect(markup).toContain('closed loop')

    const noConflicts = renderTimeline(document, clean, {
      selectedCameraId: 'part-door',
      selectedCameraName: 'Orbit camera',
      onApplyCameraPreset: vi.fn(),
    })
    expect(noConflicts).toContain('data-camera-preset-conflicts=""')
    expect(noConflicts).toContain('No key conflicts')
    expect(noConflicts).not.toMatch(
      /data-camera-preset-apply=""[^>]*disabled=""/,
    )
  })

  it('reports key conflicts, requires confirmation and shows the replacement range', () => {
    const { document, clip } = presetFixture()
    const markup = renderTimeline(document, clip, {
      selectedCameraId: 'part-door',
      selectedCameraName: 'Orbit camera',
      onApplyCameraPreset: vi.fn(),
    })
    expect(markup).toContain('data-camera-preset-conflicts="0,12,24"')
    expect(markup).toContain('data-camera-preset-conflict-text=""')
    expect(markup).toContain('Key conflict: replaces existing camera keys at frames 0, 12, 24')
    expect(markup).toContain('data-camera-preset-confirm-replacement=""')
    expect(markup).toMatch(
      /data-camera-preset-apply=""[^>]*disabled=""/,
    )
  })

  it('shows a locked-camera error and disables apply', () => {
    const { document, clip } = presetFixture(true)
    const markup = renderTimeline(document, clip, {
      selectedCameraId: 'part-door',
      selectedCameraName: 'Orbit camera',
      selectedCameraLocked: true,
      onApplyCameraPreset: vi.fn(),
    })
    expect(markup).toContain('data-camera-preset-error=""')
    expect(markup).toContain('locked camera')
    expect(markup).not.toContain('data-camera-preset-preview=""')
    expect(markup).toMatch(
      /data-camera-preset-apply=""[^>]*disabled=""/,
    )
  })
})

describe('AnimationTimeline follow and flythrough panels (FL8.13)', () => {
  function flythroughFixture(): {
    document: ProjectDocument
    clip: AnimationClip
  } {
    const base = documentWithClip(false, [key(0, 1), key(24, 1)])
    const document: ProjectDocument = {
      ...base.document,
      cameras: [
        {
          id: 'camera-path',
          name: 'Path camera',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
      ],
    }
    return { document, clip: base.clip }
  }

  it('renders follow and flythrough panels with duration, closure and preview controls', () => {
    const { document, clip } = flythroughFixture()
    const markup = renderTimeline(document, clip, {
      selectedCameraId: 'camera-path',
      selectedCameraName: 'Path camera',
      onApplyCameraPreset: vi.fn(),
      onApplyCameraFollow: vi.fn(),
      onApplyCameraFlythrough: vi.fn(),
      cameraPathEditing: true,
      cameraPathPoints: [
        { x: 0, y: 1, z: 6 },
        { x: 2, y: 1, z: 2 },
        { x: 0, y: 1, z: -4 },
      ],
      cameraPathClosed: false,
      cameraPathSelectedIndex: 1,
      onToggleCameraPathEditing: vi.fn(),
      onCameraPathClosedChange: vi.fn(),
      onCameraPathSelectPoint: vi.fn(),
      onCameraPathAddPoint: vi.fn(),
      onCameraPathRemovePoint: vi.fn(),
      onCameraPathReset: vi.fn(),
    })
    expect(markup).toContain('data-camera-follow-panel=""')
    expect(markup).toContain('data-camera-follow-ride-node=""')
    expect(markup).toContain('data-camera-follow-aim-node=""')
    expect(markup).toContain('data-camera-follow-start=""')
    expect(markup).toContain('data-camera-follow-end=""')
    expect(markup).toContain('data-camera-follow-apply=""')
    expect(markup).toContain('data-camera-flythrough-panel=""')
    expect(markup).toContain('data-camera-path-editing=""')
    expect(markup).toContain('data-camera-path-closed=""')
    expect(markup).toContain('data-camera-path-add-point=""')
    expect(markup).toContain('data-camera-path-remove-point=""')
    expect(markup).toContain('data-camera-path-reset=""')
    expect(markup).toContain('data-camera-flythrough-preview=""')
    expect(markup).toContain('data-camera-flythrough-key-count="3"')
    expect(markup).toContain('data-camera-flythrough-key-frames="0,12,24"')
    expect(markup).toContain('data-camera-flythrough-range="0-24"')
    expect(markup).toContain('data-camera-flythrough-closure="open"')
    expect(markup).toContain('data-camera-flythrough-duration="1.00"')
    expect(markup).toContain('data-camera-flythrough-points="3"')
    expect(markup).toContain('data-camera-flythrough-look-mode="tangent"')
    expect(markup).toContain('data-camera-path-selected-coordinates=""')
    expect(markup).toContain('Selected point 2')
    expect(markup).toContain('data-camera-flythrough-conflicts=""')
    expect(markup).not.toMatch(
      /data-camera-flythrough-apply=""[^>]*disabled=""/,
    )
  })

  it('shows closed flythrough preview and reports repeated control-point errors', () => {
    const { document, clip } = flythroughFixture()
    const closed = renderTimeline(document, clip, {
      selectedCameraId: 'camera-path',
      selectedCameraName: 'Path camera',
      onApplyCameraFlythrough: vi.fn(),
      cameraPathPoints: [
        { x: 0, y: 1, z: 6 },
        { x: 4, y: 2, z: 2 },
        { x: 0, y: 1, z: -4 },
      ],
      cameraPathClosed: true,
    })
    expect(closed).toContain('data-camera-flythrough-closure="closed"')
    expect(closed).toContain('data-camera-flythrough-closed="true"')
    expect(closed).toContain('data-camera-flythrough-preview=""')
    const repeated = renderTimeline(document, clip, {
      selectedCameraId: 'camera-path',
      selectedCameraName: 'Path camera',
      onApplyCameraFlythrough: vi.fn(),
      cameraPathPoints: [
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
        { x: 2, y: 0, z: 0 },
      ],
    })
    expect(repeated).toContain('data-camera-flythrough-error=""')
    expect(repeated).toContain('repeats control point')
    expect(repeated).not.toContain('data-camera-flythrough-preview=""')
    expect(repeated).toMatch(
      /data-camera-flythrough-apply=""[^>]*disabled=""/,
    )
  })

  it('shows flythrough key conflicts and requires replacement confirmation', () => {
    const base = flythroughFixture()
    const cameraKey = {
      frame: 12,
      eye: { x: 0, y: 2, z: 10 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      focus: 10,
      fovDegrees: 50,
    }
    const clip: AnimationClip = {
      ...base.clip,
      cameraTracks: [{ cameraId: 'camera-path', keys: [cameraKey] }],
    }
    const markup = renderTimeline(
      { ...base.document, clips: [clip] },
      clip,
      {
        selectedCameraId: 'camera-path',
        selectedCameraName: 'Path camera',
        onApplyCameraFlythrough: vi.fn(),
        cameraPathPoints: [
          { x: 0, y: 1, z: 6 },
          { x: 2, y: 1, z: 2 },
          { x: 0, y: 1, z: -4 },
        ],
      },
    )
    expect(markup).toContain('data-camera-flythrough-conflicts="12"')
    expect(markup).toContain('data-camera-flythrough-confirm-replacement=""')
    expect(markup).toContain('Key conflict: replaces existing camera key')
    expect(markup).toMatch(
      /data-camera-flythrough-apply=""[^>]*disabled=""/,
    )
  })
})

describe('camera cut lane controls (FL8.19)', () => {
  it('renders cut markers, count and insert/retime/remove controls from the active clip', () => {
    const base = robotDocumentWithClip()
    const cameras = [
      {
        id: 'camera-wide',
        name: 'Wide',
        position: { x: 0, y: 2, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective' as const,
        fovDegrees: 45,
      },
      {
        id: 'camera-escort',
        name: 'Escort',
        position: { x: 3, y: 1.5, z: 8 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective' as const,
        fovDegrees: 50,
      },
    ]
    const clip: AnimationClip = {
      ...base.clip,
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 12, cameraId: 'camera-escort' },
      ],
    }
    const markup = renderTimeline(
      { ...base.document, cameras, clips: [clip] },
      clip,
      { selectedCameraId: 'camera-wide' },
    )
    expect(markup).toContain('data-animation-cut-lane=""')
    expect(markup).toContain('data-animation-cut-count="2"')
    expect(markup).toContain('data-animation-cut-frames="0,12"')
    expect(markup).toContain('data-animation-cut-camera-ids="camera-wide,camera-escort"')
    expect(markup).toContain('data-animation-cut=""')
    expect(markup).toContain('data-animation-cut-frame="0"')
    expect(markup).toContain('data-animation-cut-camera-id="camera-wide"')
    expect(markup).toContain('data-animation-cut-frame="12"')
    expect(markup).toContain('data-animation-cut-camera-id="camera-escort"')
    expect(markup).toContain('data-animation-cut-frame-input=""')
    expect(markup).toContain('data-animation-cut-camera=""')
    expect(markup).toContain('data-animation-insert-cut=""')
    expect(markup).toContain('data-animation-cut-retime-input=""')
    expect(markup).toContain('data-animation-retime-cut=""')
    expect(markup).toContain('data-animation-remove-cut=""')
  })

  it('keeps the cut lane empty for legacy clips without cuts', () => {
    const base = robotDocumentWithClip()
    const markup = renderTimeline(base.document, base.clip)
    expect(markup).toContain('data-animation-cut-count="0"')
    expect(markup).toContain('data-animation-cut-frames=""')
    expect(markup).toContain('No cuts')
  })

  it('wires timeline cut submissions to the insert/retime/remove callbacks', () => {
    const base = robotDocumentWithClip()
    const cuts = [
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 12, cameraId: 'camera-escort' },
    ]
    const onInsert = vi.fn()
    const onRetime = vi.fn()
    const onRemove = vi.fn()
    const markup = renderTimeline(
      {
        ...base.document,
        cameras: [
          {
            id: 'camera-wide',
            name: 'Wide',
            position: { x: 0, y: 2, z: 10 },
            target: { x: 0, y: 0, z: 0 },
            projection: 'perspective' as const,
            fovDegrees: 45,
          },
        ],
        clips: [{ ...base.clip, cameraCuts: cuts }],
      },
      { ...base.clip, cameraCuts: cuts },
      {
        selectedCameraId: 'camera-wide',
        onInsertCameraCut: onInsert,
        onRetimeCameraCut: onRetime,
        onRemoveCameraCut: onRemove,
      },
    )
    expect(markup).not.toMatch(/data-animation-insert-cut=""[^>]*disabled=""/)
    expect(markup).toMatch(/data-animation-retime-cut=""[^>]*disabled=""/)
    expect(markup).toMatch(/data-animation-remove-cut=""[^>]*disabled=""/)

    const inserted = submitCameraCutInsert({
      clip: base.clip,
      playing: false,
      frameDraft: '20',
      cameraId: 'camera-wide',
      cuts,
      onInsert,
    })
    expect(inserted).toEqual({ frame: 20, error: null })
    expect(onInsert).toHaveBeenCalledWith(20, 'camera-wide')

    const retimed = submitCameraCutRetime({
      clip: base.clip,
      playing: false,
      selectedCut: cuts[1],
      frameDraft: '18',
      cuts,
      onRetime,
    })
    expect(retimed).toEqual({ frame: 18, error: null })
    expect(onRetime).toHaveBeenCalledWith(12, 18)

    const removed = submitCameraCutRemove({
      clip: base.clip,
      playing: false,
      selectedCut: cuts[1],
      cuts,
      onRemove,
    })
    expect(removed).toEqual({ frame: 12, error: null })
    expect(onRemove).toHaveBeenCalledWith(12)
  })

  it('rejects invalid cut submissions without invoking callbacks', () => {
    const base = robotDocumentWithClip()
    const cuts = [
      { frame: 0, cameraId: 'camera-wide' },
      { frame: 12, cameraId: 'camera-escort' },
    ]
    const onInsert = vi.fn()
    const onRetime = vi.fn()
    const onRemove = vi.fn()
    expect(
      submitCameraCutInsert({
        clip: base.clip,
        playing: false,
        frameDraft: '12',
        cameraId: 'camera-wide',
        cuts,
        onInsert,
      }).error,
    ).toBe('Frame 12 already has a camera cut')
    expect(
      submitCameraCutRetime({
        clip: base.clip,
        playing: false,
        selectedCut: cuts[0],
        frameDraft: '6',
        cuts,
        onRetime,
      }).error,
    ).toBe('The frame-0 camera cut must stay at frame 0')
    expect(
      submitCameraCutRemove({
        clip: base.clip,
        playing: false,
        selectedCut: cuts[0],
        cuts,
        onRemove,
      }).error,
    ).toBe('Remove later cuts before removing the frame-0 camera cut')
    expect(onInsert).not.toHaveBeenCalled()
    expect(onRetime).not.toHaveBeenCalled()
    expect(onRemove).not.toHaveBeenCalled()
  })
})
