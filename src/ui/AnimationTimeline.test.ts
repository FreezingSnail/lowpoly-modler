import { createElement } from 'react'
import type { ReactNode } from 'react'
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
  AnimationTimelineController,
  AnimationTimelineInspector,
  AnimationTimelineTracks,
  AnimationTimelineTransport,
  submitCameraCutInsert,
  submitCameraCutRemove,
  submitCameraCutRetime,
  type AnimationTimelineProps,
} from './AnimationTimeline'
import { AnimationWorkspaceController } from './animationWorkspace'
import { EditorSession } from '../editor/session'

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
    onEditMarker?: (id: string | null, name: string | null, frame: number) => void
    applyTextureEdit?: (edit: unknown) => void
    geometryReview?: ReactNode
    onRepeatNodeTracks?: AnimationTimelineProps['onRepeatNodeTracks']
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
      ...(options.onRepeatNodeTracks === undefined ? {} : {
        repeatSelectedNodeIds: ['part-door'],
        onRepeatNodeTracks: options.onRepeatNodeTracks,
      }),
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
      ...(options.onEditMarker === undefined
        ? {}
        : { onEditMarker: options.onEditMarker }),
      ...(options.applyTextureEdit === undefined
        ? {}
        : { applyTextureEdit: options.applyTextureEdit as never }),
      ...(options.geometryReview === undefined
        ? {}
        : { geometryReview: options.geometryReview }),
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

  it('shows a repeat action only when native repeat apply is available', () => {
    const { document, clip } = documentWithClip(true, [key(0, 0), key(24, 0)])
    const markup = renderToStaticMarkup(createElement(AnimationTimeline, timelineProps(document, clip, {
      onRepeatNodeTracks: vi.fn(() => null),
    })))
    expect(markup).toContain('data-animation-repeat-open=""')
    expect(markup).not.toContain('data-animation-repeat-apply=""')
    const playing = renderToStaticMarkup(createElement(AnimationTimeline, timelineProps(document, clip, {
      playing: true,
      onRepeatNodeTracks: vi.fn(() => null),
    })))
    expect(playing).toContain('data-animation-repeat-open="" disabled=""')
    const unavailable = renderToStaticMarkup(createElement(AnimationTimeline, timelineProps(document, clip)))
    expect(unavailable).not.toContain('data-animation-repeat-panel=""')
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

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1
}

function timelineProps(
  document: ProjectDocument,
  clip: AnimationClip | null,
  overrides: Partial<AnimationTimelineProps> = {},
): AnimationTimelineProps {
  return {
    document,
    activeClip: clip,
    selectedNodeId: 'part-door',
    selectedNodeName: 'Door',
    selectedNodeEditable: true,
    selectedScale: null,
    frame: 0,
    playing: false,
    staged: false,
    autoKey: false,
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
    ...overrides,
  }
}

function renderSurfaceComposition(
  controller: AnimationTimelineController,
): string {
  return renderToStaticMarkup(
    createElement(
      'div',
      null,
      createElement(AnimationTimelineTransport, { controller }),
      createElement(AnimationTimelineTracks, { controller }),
      createElement(AnimationTimelineInspector, { controller }),
    ),
  )
}

describe('AnimationTimeline persistent controller and extracted surfaces', () => {
  it('F2: when a live workspace is wired, transport and playhead show its frame over the stale structural prop', () => {
    const { document, clip } = documentWithClip(true, [key(0, 0), key(24, 1)])
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 1)
    workspace.setActive(true)
    workspace.setActiveClip(clip.id)
    workspace.play()
    workspace.advance(0.25) // live frame 6 of 24, still playing
    const controller = new AnimationTimelineController(
      timelineProps(document, clip, {
        frame: 0,
        playing: false,
        animationWorkspace: workspace,
      }),
    )
    const markup = renderSurfaceComposition(controller)
    // Transport frame input + scrub range read the live frame (6), not the
    // structural prop (0); playhead sits at 25%.
    expect(markup).toMatch(/data-animation-frame-input=""[^>]*value="6"/)
    expect(markup).toContain('left:25%')
    expect(markup).toContain('aria-pressed="true"')
  })

  it('reuses timeline data across fractional ticks and invalidates edits within the same clip id', () => {
    const { document, clip } = documentWithClip(true, [key(0, 0), key(24, 1)])
    const controller = new AnimationTimelineController(timelineProps(document, clip))
    const rows = controller.rows
    const closure = controller.loopClosure
    controller.syncProps(timelineProps(document, clip, { frame: 7.25, playing: true }))
    expect(controller.rows).toBe(rows)
    expect(controller.loopClosure).toBe(closure)

    const editedClip = { ...clip, tracks: [{ nodeId: 'part-door', keys: [key(0, 0), key(24, 9)] }] }
    controller.syncProps(timelineProps(document, editedClip, { frame: 8 }))
    expect(controller.rows).not.toBe(rows)
    expect(controller.loopClosure).not.toBe(closure)
  })

  it('creates and renames clips from controller drafts and clears the new-clip input', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1), key(24, 1)])
    const onCreateClip = vi.fn()
    const onRenameClip = vi.fn()
    const props = timelineProps(document, clip, { onCreateClip, onRenameClip })
    const controller = new AnimationTimelineController(props)

    controller.setDraft('newClipName', 'Run')
    controller.createClip()
    expect(onCreateClip).toHaveBeenLastCalledWith('Run')
    expect(controller.newClipName).toBe('')

    controller.createClip()
    expect(onCreateClip).toHaveBeenLastCalledWith('Clip 2')

    controller.setDraft('clipNameDraft', '  Sprint  ')
    expect(controller.canRename).toBe(true)
    controller.renameClip()
    expect(onRenameClip).toHaveBeenCalledWith('Sprint')

    controller.setDraft('clipNameDraft', '   ')
    expect(controller.canRename).toBe(false)
    controller.renameClip()
    controller.setDraft('clipNameDraft', clip.name)
    expect(controller.canRename).toBe(false)
    controller.renameClip()
    expect(onRenameClip).toHaveBeenCalledTimes(1)
  })

  it('keeps clip drafts, key selection and playback dispatch across surface remounts and prop refreshes', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1), key(24, 1)])
    const onSelectNode = vi.fn()
    const onScrub = vi.fn()
    const onTogglePlay = vi.fn()
    const onToggleLoop = vi.fn()
    const onToggleAutoKey = vi.fn()
    const onToggleVertexSnap = vi.fn()
    const props = timelineProps(document, clip, {
      selectedNodeId: null,
      selectedNodeName: null,
      selectedNodeEditable: false,
      onSelectNode,
      onScrub,
      onTogglePlay,
      onToggleLoop,
      onToggleAutoKey,
      onToggleVertexSnap,
    })
    const controller = new AnimationTimelineController(props)

    controller.setDraft('clipNameDraft', 'Draft swing')
    controller.selectKey('node', 'part-door', 0)
    expect(onSelectNode).toHaveBeenCalledWith('part-door')
    expect(onScrub).toHaveBeenCalledWith(0)
    expect(controller.selectedKey).toEqual({
      targetKind: 'node',
      nodeId: 'part-door',
      frame: 0,
    })
    expect(controller.moveTarget).toBe('0')

    const transportBefore = renderToStaticMarkup(
      createElement(AnimationTimelineTransport, { controller }),
    )
    expect(transportBefore).toContain('value="Draft swing"')
    const tracksBefore = renderToStaticMarkup(
      createElement(AnimationTimelineTracks, { controller }),
    )
    expect(tracksBefore).toContain('aria-pressed="true"')
    const inspectorBefore = renderToStaticMarkup(
      createElement(AnimationTimelineInspector, { controller }),
    )
    expect(inspectorBefore).toContain('data-animation-selected-key=""')
    expect(inspectorBefore).toContain('Key for Door at frame 0')

    // A parent refresh with a new props object keeps the draft and selection.
    controller.syncProps({ ...props, frame: 12 })
    expect(controller.clipNameDraft).toBe('Draft swing')
    expect(controller.selectedKey).toEqual({
      targetKind: 'node',
      nodeId: 'part-door',
      frame: 0,
    })

    // Remount/re-render of every surface after the refresh still reads the
    // same persistent draft and selection from the single owner.
    const transportAfter = renderToStaticMarkup(
      createElement(AnimationTimelineTransport, { controller }),
    )
    expect(transportAfter).toContain('value="Draft swing"')
    const inspectorAfter = renderToStaticMarkup(
      createElement(AnimationTimelineInspector, { controller }),
    )
    expect(inspectorAfter).toContain('data-animation-selected-key=""')
    expect(inspectorAfter).toContain('Key for Door at frame 0')

    onScrub.mockClear()
    controller.togglePlay()
    controller.toggleLoop()
    controller.toggleAutoKey()
    controller.toggleVertexSnap()
    controller.scrubFromInput('30')
    expect(onTogglePlay).toHaveBeenCalledTimes(1)
    expect(onToggleLoop).toHaveBeenCalledTimes(1)
    expect(onToggleAutoKey).toHaveBeenCalledWith(true)
    expect(onToggleVertexSnap).toHaveBeenCalledTimes(1)
    expect(onScrub).toHaveBeenCalledWith(24)
  })

  it('drops stale selected keys and cuts when replacement props remove them', () => {
    const { document, clip } = robotDocumentWithClip()
    const withCuts: AnimationClip = {
      ...clip,
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide' },
        { frame: 12, cameraId: 'camera-escort' },
      ],
    }
    const props = timelineProps(
      { ...document, clips: [withCuts] },
      withCuts,
      { selectedNodeId: 'part-shin' },
    )
    const controller = new AnimationTimelineController(props)
    controller.selectKey('node', 'part-shin', 24)
    controller.selectCut(withCuts.cameraCuts![1])
    expect(controller.selectedKey?.frame).toBe(24)
    expect(controller.selectedCutFrame).toBe(12)

    const trimClip: AnimationClip = {
      ...withCuts,
      tracks: withCuts.tracks.map((track) =>
        track.nodeId === 'part-shin'
          ? { ...track, keys: track.keys.filter((entry) => entry.frame !== 24) }
          : track,
      ),
      cameraCuts: [withCuts.cameraCuts![0]],
    }
    controller.syncProps({
      ...props,
      document: { ...document, clips: [trimClip] },
      activeClip: trimClip,
    })
    expect(controller.selectedKey).toBeNull()
    expect(controller.selectedCutFrame).toBeNull()
  })

  it('renders each sidebar control exactly once through the extracted composition', () => {
    const base = robotDocumentWithClip()
    const clip: AnimationClip = {
      ...base.clip,
      markers: [{ id: 'marker-1', name: 'Beat', frame: 6 }],
      cameraCuts: [{ frame: 0, cameraId: 'camera-wide' }],
    }
    const document: ProjectDocument = {
      ...base.document,
      cameras: [
        {
          id: 'camera-wide',
          name: 'Wide',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 45,
        },
      ],
      clips: [clip],
    }
    const props = timelineProps(document, clip, {
      selectedCameraId: 'camera-wide',
      selectedCameraName: 'Wide',
      onSetCameraKey: vi.fn(),
      onApplyCameraPreset: vi.fn() as never,
      onApplyCameraFollow: vi.fn() as never,
      onApplyCameraFlythrough: vi.fn() as never,
      onInsertCameraCut: vi.fn(),
      onRetimeCameraCut: vi.fn(),
      onRemoveCameraCut: vi.fn(),
      onEditMarker: vi.fn(),
      applyTextureEdit: vi.fn() as never,
      geometryReview: createElement('div', {
        'data-test-geometry-review': '',
      }),
    })
    const markup = renderToStaticMarkup(createElement(AnimationTimeline, props))
    for (const marker of [
      'data-animation-timeline=""',
      'data-animation-clip-picker=""',
      'data-animation-create-clip=""',
      'data-animation-play=""',
      'data-animation-rows=""',
      'data-animation-scrub=""',
      'data-animation-set-key=""',
      'data-animation-cut-lane=""',
      'data-animation-markers=""',
      'data-camera-preset-panel=""',
      'data-camera-follow-panel=""',
      'data-camera-flythrough-panel=""',
      'data-test-geometry-review=""',
    ]) {
      expect(occurrences(markup, marker), marker).toBe(1)
    }

    const controller = new AnimationTimelineController(props)
    const transport = renderToStaticMarkup(
      createElement(AnimationTimelineTransport, { controller }),
    )
    const tracks = renderToStaticMarkup(
      createElement(AnimationTimelineTracks, { controller }),
    )
    const inspector = renderToStaticMarkup(
      createElement(AnimationTimelineInspector, { controller }),
    )
    expect(transport).toContain('data-animation-create-clip=""')
    expect(transport).not.toContain('data-animation-rows=""')
    expect(transport).not.toContain('data-animation-set-key=""')
    expect(tracks).toContain('data-animation-rows=""')
    expect(tracks).not.toContain('data-animation-create-clip=""')
    expect(tracks).not.toContain('data-camera-preset-panel=""')
    expect(inspector).toContain('data-animation-set-key=""')
    expect(inspector).not.toContain('data-animation-play=""')
    const combined = renderSurfaceComposition(controller)
    expect(occurrences(combined, 'data-animation-set-key=""')).toBe(1)
    expect(occurrences(combined, 'data-animation-create-clip=""')).toBe(1)
    expect(occurrences(combined, 'data-animation-cut-lane=""')).toBe(1)
  })

  it('accepts inspector slots without rendering duplicate built-in panels', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1), key(24, 1)])
    const props = timelineProps(document, clip)
    const controller = new AnimationTimelineController(props)
    const markup = renderToStaticMarkup(
      createElement(AnimationTimelineInspector, {
        controller,
        slots: {
          textureLane: createElement('div', { 'data-slot': 'texture' }),
          geometryReview: createElement('div', { 'data-slot': 'geometry' }),
          markers: createElement('div', { 'data-slot': 'markers' }),
          cameraCuts: createElement('div', { 'data-slot': 'cuts' }),
          cameraMotion: createElement('div', { 'data-slot': 'motion' }),
          cameraFollow: createElement('div', { 'data-slot': 'follow' }),
          cameraFlythrough: createElement('div', { 'data-slot': 'path' }),
        },
      }),
    )
    expect(markup).toContain('data-slot="texture"')
    expect(markup).toContain('data-slot="geometry"')
    expect(markup).toContain('data-slot="markers"')
    expect(markup).toContain('data-slot="cuts"')
    expect(markup).toContain('data-slot="motion"')
    expect(markup).toContain('data-slot="follow"')
    expect(markup).toContain('data-slot="path"')
    expect(markup).not.toContain('Texture changes')
    expect(markup).not.toContain('data-animation-cut-lane=""')
    expect(markup).not.toContain('data-camera-preset-panel=""')
    expect(markup).not.toContain('data-camera-follow-panel=""')
    expect(markup).not.toContain('data-camera-flythrough-panel=""')
    expect(occurrences(markup, 'data-animation-set-key=""')).toBe(1)
  })
})

describe('AnimationTimeline empty, playback and disabled states', () => {
  it('renders the empty-project state with disabled clip and playback actions', () => {
    const { document } = documentWithClip(false, [key(0, 1), key(24, 1)])
    const emptyDocument: ProjectDocument = { ...document, clips: [] }
    const markup = renderToStaticMarkup(
      createElement(
        AnimationTimeline,
        timelineProps(emptyDocument, null, {
          selectedNodeId: null,
          selectedNodeName: null,
        }),
      ),
    )
    expect(markup).toContain('data-active-clip-id=""')
    expect(markup).toContain('data-animation-row-count="0"')
    expect(markup).toContain('>No clips</option>')
    expect(markup).toContain('Add a clip to start.')
    expect(markup).not.toContain('data-animation-cut-lane=""')
    expect(markup).not.toContain('data-animation-markers=""')
    expect(markup).not.toContain('data-animation-rows-empty=""')
    expect(markup).not.toContain('data-animation-playhead=""')
    for (const control of [
      'data-animation-play=""',
      'data-animation-loop=""',
      'data-animation-frame-input=""',
      'data-animation-length-input=""',
      'data-animation-rename-clip=""',
      'data-animation-delete-clip=""',
      'data-animation-scrub=""',
      'data-animation-set-key=""',
      'data-animation-set-camera-key=""',
    ]) {
      expect(markup, control).toMatch(
        new RegExp(`${control}[^>]*disabled=""`),
      )
    }
    expect(markup).not.toMatch(
      /data-animation-create-clip=""[^>]*disabled=""/,
    )
  })

  it('shows empty-clip guidance when an active clip has no keyed targets', () => {
    const { document } = documentWithClip(false, [key(0, 1)])
    const emptyClip: AnimationClip = {
      id: 'clip-empty',
      name: 'Empty',
      endFrame: 12,
      loop: false,
      tracks: [],
    }
    const markup = renderToStaticMarkup(
      createElement(
        AnimationTimeline,
        timelineProps(
          { ...document, clips: [emptyClip] },
          emptyClip,
          { selectedNodeId: null, selectedNodeName: null },
        ),
      ),
    )
    expect(markup).toContain('data-animation-row-count="0"')
    expect(markup).toContain('data-animation-rows-empty=""')
    expect(markup).toContain('No keyed targets')
    expect(markup).toContain('data-animation-row-count="0"')
  })

  it('renders playing and paused transport states with playback-disabled edits', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1), key(24, 1)])
    const playingMarkup = renderToStaticMarkup(
      createElement(
        AnimationTimeline,
        timelineProps(document, clip, { playing: true, frame: 6 }),
      ),
    )
    expect(playingMarkup).toContain('data-animation-playing="true"')
    expect(playingMarkup).toContain('data-animation-frame="6"')
    expect(playingMarkup).toMatch(
      /data-animation-play=""[^>]*aria-pressed="true"/,
    )
    expect(playingMarkup).toContain('>Pause</button>')
    for (const control of [
      'data-animation-set-key=""',
      'data-animation-delete-key=""',
      'data-animation-move-key=""',
      'data-animation-insert-cut=""',
      'data-animation-cut-frame-input=""',
    ]) {
      expect(playingMarkup, control).toMatch(
        new RegExp(`${control}[^>]*disabled=""`),
      )
    }
    expect(playingMarkup).toMatch(
      /disabled="" data-animation-key-frame="0"/,
    )

    const pausedMarkup = renderToStaticMarkup(
      createElement(
        AnimationTimeline,
        timelineProps(document, clip, { playing: false }),
      ),
    )
    expect(pausedMarkup).toContain('data-animation-playing="false"')
    expect(pausedMarkup).toMatch(
      /data-animation-play=""[^>]*aria-pressed="false"/,
    )
    expect(pausedMarkup).toContain('>Play</button>')
    expect(pausedMarkup).not.toMatch(
      /data-animation-set-key=""[^>]*disabled=""/,
    )
  })

  it('disables target keying and key edit actions when no target or key is selected', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1), key(24, 1)])
    const props = timelineProps(document, clip, {
      selectedNodeId: 'part-door',
      selectedNodeEditable: false,
    })
    const controller = new AnimationTimelineController(props)
    const markup = renderToStaticMarkup(
      createElement(AnimationTimeline, props),
    )
    expect(markup).toMatch(
      /data-animation-set-key=""[^>]*disabled=""/,
    )
    expect(markup).toMatch(
      /data-animation-delete-key=""[^>]*disabled=""/,
    )
    expect(markup).toMatch(
      /data-animation-move-key=""[^>]*disabled=""/,
    )
    controller.selectedKey = {
      targetKind: 'node',
      nodeId: 'part-door',
      frame: 0,
    }
    const selectedMarkup = renderToStaticMarkup(
      createElement(AnimationTimelineInspector, { controller }),
    )
    expect(selectedMarkup).not.toMatch(
      /data-animation-delete-key=""[^>]*disabled=""/,
    )
    expect(selectedMarkup).not.toMatch(
      /data-animation-move-key=""[^>]*disabled=""/,
    )
  })
})

describe('AnimationTimeline markers, texture lane and geometry review hooks', () => {
  it('renders marker annotations with add, go-to, update and remove controls', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1), key(24, 1)])
    const marked: AnimationClip = {
      ...clip,
      markers: [{ id: 'marker-1', name: 'Beat', frame: 12 }],
    }
    const markup = renderTimeline(
      { ...document, clips: [marked] },
      marked,
      { frame: 6, onEditMarker: vi.fn() },
    )
    expect(markup).toContain('data-animation-markers=""')
    expect(markup).toContain('data-animation-marker-count="1"')
    expect(markup).toContain('Markers (1)')
    expect(markup).toContain('value="Beat"')
    expect(markup).toContain('Go to 12')
    expect(markup).toContain('Add at 6')
    expect(markup).toContain('>Update</button>')
    expect(markup).toContain('>Remove</button>')

    const withoutHook = renderTimeline(document, clip)
    expect(withoutHook).not.toContain('data-animation-markers=""')
  })

  it('renders the texture lane when an edit hook is supplied and clips texture keys', () => {
    const base = documentWithClip(false, [key(0, 1), key(24, 1)])
    const clip: AnimationClip = {
      ...base.clip,
      textureKeys: [{ frame: 0, textureId: 'tex-paint', variantId: null }],
    }
    const document: ProjectDocument = {
      ...base.document,
      clips: [clip],
      textures: [
        {
          id: 'tex-paint',
          ownerPartId: 'part-door',
          width: 2,
          height: 2,
          pixels: new Uint8Array(16),
        },
      ],
    }
    const markup = renderTimeline(document, clip, {
      applyTextureEdit: vi.fn(),
    })
    expect(markup).toContain('Texture changes (1)')
    expect(markup).toContain('tex-paint')
    expect(markup).toContain('Key at 0')

    const withoutHook = renderTimeline(document, clip)
    expect(withoutHook).not.toContain('Texture changes')
  })

  it('renders the geometry review slot content exactly once', () => {
    const { document, clip } = documentWithClip(false, [key(0, 1), key(24, 1)])
    const markup = renderTimeline(document, clip, {
      geometryReview: createElement('div', {
        'data-test-geometry-review': 'panel',
      }),
    })
    expect(occurrences(markup, 'data-test-geometry-review="panel"')).toBe(1)
  })
})

describe('AnimationTimeline long clips and many tracks', () => {
  it('renders every keyed target once with bounded ruler ticks on a long clip', () => {
    const parts = Array.from({ length: 40 }, (_, index) =>
      createPart({
        id: `part-${index}`,
        name: `Part ${index}`,
      }),
    )
    const tracks = parts.map((part, index) => ({
      nodeId: part.id,
      keys: [key(0, index), key(500, index), key(10000, index)],
    }))
    const clip: AnimationClip = {
      id: 'clip-long',
      name: 'Long',
      endFrame: 10000,
      loop: false,
      tracks,
    }
    const document = createProject({ parts, clips: [clip] })
    const markup = renderToStaticMarkup(
      createElement(
        AnimationTimeline,
        timelineProps(document, clip, {
          selectedNodeId: null,
          selectedNodeName: null,
          frame: 5000,
        }),
      ),
    )

    expect(markup).toContain('data-animation-row-count="40"')
    expect(occurrences(markup, 'data-animation-row-kind="part"')).toBe(40)
    expect(occurrences(markup, 'data-animation-row-label=""')).toBe(40)
    expect(occurrences(markup, 'data-animation-key-frame=')).toBe(120)
    const ticks = occurrences(markup, 'class="timeline-tick"')
    expect(ticks).toBeGreaterThan(1)
    expect(ticks).toBeLessThanOrEqual(41)
    expect(markup).toContain('data-animation-frame="5000"')
    expect(markup).not.toContain('NaN')
  })
})

describe('M05 grouped timeline editing and shot regions', () => {
  function m05Fixture(loop = false, fps?: AnimationClip['fps']) {
    const group = createGroup({ id: 'group-rig', name: 'Rig' })
    const door = createPart({ id: 'part-door', name: 'Door', parentGroupId: group.id })
    const arm = createPart({ id: 'part-arm', name: 'Arm', parentGroupId: group.id })
    const clip: AnimationClip = {
      id: 'clip-m05',
      name: 'M05',
      endFrame: 72,
      loop,
      ...(fps === undefined ? {} : { fps }),
      tracks: [
        { nodeId: 'part-door', keys: [key(0, 0), key(12, 1), key(24, 2), key(48, 3)] },
        { nodeId: 'part-arm', keys: [key(24, 4), key(60, 5)] },
        // Keyed group row so the folder itself renders as a track folder.
        { nodeId: 'group-rig', keys: [key(0, 6)] },
      ],
      cameraCuts: [
        { frame: 0, cameraId: 'camera-wide', id: 'shot-open', name: 'Open' },
        { frame: 24, cameraId: 'camera-hero', id: 'shot-push', name: 'Push' },
        { frame: 48, cameraId: 'camera-wide', id: 'shot-return', name: 'Return' },
      ],
      markers: [{ id: 'm-snap', name: 'Snap target', frame: 26 }],
    }
    const document = createProject({
      groups: [group],
      parts: [door, arm],
      cameras: [
        { id: 'camera-wide', name: 'Wide', position: { x: 0, y: 1, z: 10 }, target: { x: 0, y: 0, z: 0 }, projection: 'perspective', fovDegrees: 50 },
        { id: 'camera-hero', name: 'Hero', position: { x: 0, y: 1, z: 5 }, target: { x: 0, y: 0, z: 0 }, projection: 'perspective', fovDegrees: 50 },
      ],
      clips: [clip],
    })
    return { document, clip }
  }

  function sessionHarness(document: ProjectDocument, frame = 0) {
    const session = new EditorSession(document)
    const applyClipEdit = (edit: Parameters<NonNullable<AnimationTimelineProps['applyClipEdit']>>[0]) =>
      session.apply(edit)
    const propsFor = (overrides: Partial<AnimationTimelineProps> = {}) =>
      timelineProps(session.document, session.document.clips[0], {
        frame,
        applyClipEdit,
        ...overrides,
      })
    return { session, applyClipEdit, propsFor }
  }

  it('collapses track folders session-locally and keeps them through playback ticks', () => {
    const { document, clip } = m05Fixture()
    const controller = new AnimationTimelineController(timelineProps(document, clip))
    expect(controller.visibleRows.map((r) => r.nodeId)).toEqual([
      'group-rig', 'part-door', 'part-arm',
    ])
    controller.toggleGroupCollapsed('group-rig')
    expect(controller.visibleRows.map((r) => r.nodeId)).toEqual(['group-rig'])
    const markup = renderToStaticMarkup(
      createElement(AnimationTimelineTracks, { controller }),
    )
    expect(markup).toContain('data-animation-folder-toggle=""')
    expect(markup).toContain('data-animation-visible-row-count="1"')
    expect(markup).toContain('data-animation-shot-count="3"')
    expect(markup).toContain('data-animation-shot-persisted-id="shot-push"')
    // Frame-only playback sync never resets disclosure.
    controller.syncProps(timelineProps(document, clip, { frame: 30.5, playing: true }))
    expect(controller.collapsedGroupIds.has('group-rig')).toBe(true)
    expect(controller.visibleRows.map((r) => r.nodeId)).toEqual(['group-rig'])
  })

  it('moves a multi-lane key set as one undoable edit, with optional marker snapping', () => {
    const { document } = m05Fixture()
    const { session, propsFor } = sessionHarness(document)
    const controller = new AnimationTimelineController(propsFor())

    controller.selectKey('node', 'part-door', 12)
    controller.toggleKeySelection('node', 'part-arm', 24)
    expect(controller.selectedKeys).toHaveLength(2)
    // Toggle back out and in again: set semantics stay stable.
    controller.toggleKeySelection('node', 'part-arm', 24)
    expect(controller.selectedKeys).toHaveLength(1)
    controller.toggleKeySelection('node', 'part-arm', 24)

    controller.setDraft('groupMoveDelta', '2')
    controller.moveSelectedKeysByDelta()
    expect(session.revision).toBe(1)
    const moved = session.document.clips[0]
    expect(moved.tracks[0].keys.map((k) => k.frame)).toEqual([0, 14, 24, 48])
    expect(moved.tracks[1].keys.map((k) => k.frame)).toEqual([26, 60])
    expect(controller.selectedKeys.map((s) => s.frame)).toEqual([14, 26])
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].tracks[0].keys.map((k) => k.frame)).toEqual([0, 12, 24, 48])

    // Marker snapping: door 24 + 3 = 27 snaps back to the marker at 26.
    const props2 = propsFor()
    const controller2 = new AnimationTimelineController(props2)
    controller2.selectKey('node', 'part-door', 24)
    controller2.setMarkerSnapEnabled(true)
    controller2.setDraft('groupMoveDelta', '3')
    controller2.moveSelectedKeysByDelta()
    expect(session.document.clips[0].tracks[0].keys.map((k) => k.frame)).toEqual([0, 12, 26, 48])
  })

  it('falls back to the generic DocumentEdit applier when applyClipEdit is unwired', () => {
    const { document } = m05Fixture()
    const session = new EditorSession(document)
    const controller = new AnimationTimelineController(
      timelineProps(document, document.clips[0], {
        applyTextureEdit: (edit) => {
          session.apply(edit as never)
        },
      }),
    )
    controller.selectKey('node', 'part-door', 12)
    controller.setDraft('groupMoveDelta', '3')
    controller.moveSelectedKeysByDelta()
    expect(session.revision).toBe(1)
    expect(session.document.clips[0].tracks[0].keys.map((k) => k.frame)).toEqual([0, 15, 24, 48])
  })

  it('locks refuse single and grouped moves until unlocked', () => {
    const { document } = m05Fixture()
    const { session, propsFor } = sessionHarness(document)
    const controller = new AnimationTimelineController(propsFor())
    const doorRow = controller.rows.find((row) => row.nodeId === 'part-door')!
    controller.toggleRowLock(doorRow)
    expect(controller.isRowLocked(doorRow)).toBe(true)

    expect(controller.attemptMove(doorRow, 12, 14)).toBe(false)
    expect(controller.keyError).toMatch(/locked/)

    controller.selectKey('node', 'part-door', 12)
    controller.setDraft('groupMoveDelta', '2')
    expect(controller.groupedMoveReason).toMatch(/locked/)
    controller.moveSelectedKeysByDelta()
    expect(session.revision).toBe(0)

    controller.toggleRowLock(doorRow)
    expect(controller.groupedMoveReason).toBeNull()
    controller.moveSelectedKeysByDelta()
    expect(session.revision).toBe(1)
    expect(session.document.clips[0].tracks[0].keys.map((k) => k.frame)).toContain(14)
  })

  it('keyboard transport steps source frames independent of authored fps and drives workspace speed', () => {
    const { document, clip } = m05Fixture(true, 60)
    const onScrub = vi.fn()
    const controller = new AnimationTimelineController(
      timelineProps(document, clip, { frame: 71, onScrub }),
    )
    // Loop wrap at the shared clock policy.
    controller.stepFrameBy(1)
    expect(onScrub).toHaveBeenLastCalledWith(0)
    // One authored frame at 60 fps — stepping never uses output samples.
    controller.syncProps(timelineProps(document, clip, { frame: 10, onScrub }))
    controller.stepFrameBy(1)
    expect(onScrub).toHaveBeenLastCalledWith(11)
    // Shift = ten frames; form fields, key buttons and modified keys refuse.
    expect(controller.handleTransportKeyDown({ key: 'ArrowRight', shiftKey: true })).toBe(true)
    expect(onScrub).toHaveBeenLastCalledWith(20)
    expect(controller.handleTransportKeyDown({ key: 'ArrowRight', formField: true })).toBe(false)
    expect(controller.handleTransportKeyDown({ key: 'ArrowRight', keyTarget: true })).toBe(false)
    expect(controller.handleTransportKeyDown({ key: 'ArrowRight', metaKey: true })).toBe(false)
    expect(controller.handleTransportKeyDown({ key: 'x' })).toBe(false)

    // Play-once terminal hold: frame 71 + 10 clamps to the terminal 72.
    const once = m05Fixture(false)
    const onceScrub = vi.fn()
    const onceController = new AnimationTimelineController(
      timelineProps(once.document, once.clip, { frame: 71, onScrub: onceScrub }),
    )
    onceController.stepFrameBy(10)
    expect(onceScrub).toHaveBeenLastCalledWith(72)

    // Speed ladder drives the live workspace multiplier.
    expect(controller.handleTransportKeyDown({ key: '+' })).toBe(true)
    expect(controller.playbackSpeed).toBe(2)
    expect(controller.handleTransportKeyDown({ key: '-' })).toBe(true)
    expect(controller.playbackSpeed).toBe(1)
  })

  it('workspace speed scales advancement without touching authored rate or cadence accounting', () => {
    const { document, clip } = m05Fixture(true, 60)
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 1)
    workspace.setActive(true)
    workspace.setActiveClip(clip.id)
    const controller = new AnimationTimelineController(
      timelineProps(document, clip, { animationWorkspace: workspace }),
    )
    controller.setPlaybackSpeed(2)
    expect(workspace.getPlaybackSpeed()).toBe(2)
    expect(workspace.getSnapshot().playbackSpeed).toBe(2)
    workspace.play()
    workspace.advance(1 / 60)
    // 1/60 s at 60 fps is one authored frame; speed 2 advances two.
    expect(workspace.getSnapshot().frame).toBeCloseTo(2, 9)
    expect(workspace.getSnapshot().authoredFps).toBe(60)
    expect(() => workspace.setPlaybackSpeed(0)).toThrow(/positive/)
  })

  it('splits, renames and reorders shots as single undoable edits preserving keys and cues', () => {
    const { document } = m05Fixture()
    const { session, propsFor } = sessionHarness(document, 36)
    const controller = new AnimationTimelineController(propsFor())

    controller.selectShotRegion('shot-push')
    expect(controller.selectedShot?.shotId).toBe('shot-push')
    controller.splitSelectedShot()
    expect(session.revision).toBe(1)
    let current = session.document.clips[0]
    expect(current.cameraCuts?.map((c) => c.frame)).toEqual([0, 24, 36, 48])
    expect(current.cameraCuts?.[2].cameraId).toBe('camera-hero')
    expect(current.markers).toEqual([{ id: 'm-snap', name: 'Snap target', frame: 26 }])

    controller.syncProps(propsFor())
    controller.setDraft('shotNameDraft', 'Push B2')
    controller.commitSelectedShotMetadata()
    expect(session.revision).toBe(2)
    current = session.document.clips[0]
    expect(current.cameraCuts?.find((c) => c.frame === 36)?.name).toBe('Push B2')

    controller.syncProps(propsFor())
    controller.selectShotRegion('shot-return')
    controller.moveSelectedShot(-1)
    expect(session.revision).toBe(3)
    current = session.document.clips[0]
    // shot-return swapped earlier past shot-push-b (36-48, length 12): it now
    // owns frames 36-60 and shot-push-b owns the final 60-72.
    expect(current.cameraCuts?.map((c) => c.id)).toEqual([
      'shot-open', 'shot-push', 'shot-return', 'clip-m05-shot-36',
    ])
    expect(current.cameraCuts?.map((c) => c.frame)).toEqual([0, 24, 36, 60])
    // Keys and the marker rode their shots.
    expect(current.tracks[0].keys.map((k) => k.frame)).toEqual([0, 12, 24, 36])
    expect(current.tracks[1].keys.map((k) => k.frame)).toEqual([24, 48])
    expect(current.markers?.[0].frame).toBe(26)

    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0]).toEqual(document.clips[0])
  })

  it('previews stretch and rate conversion through the M04 planner and applies them as one edit each', () => {
    const { document } = m05Fixture()
    const { session, propsFor } = sessionHarness(document)
    const controller = new AnimationTimelineController(propsFor())

    controller.selectShotRegion('shot-push')
    controller.setDraft('stretchDurationDraft', '48')
    const stretch = controller.stretchPreview
    expect(stretch?.ok).toBe(true)
    expect(stretch?.plan?.after?.endFrame).toBe(96)
    expect(controller.stretchPreviewSummary).toMatch(/Stretch shot frames 24-48 to 48 frames/)
    controller.applyStretchPreview()
    expect(session.revision).toBe(1)
    expect(session.document.clips[0].endFrame).toBe(96)
    expect(session.undo()).toBe(true)

    controller.syncProps(propsFor())
    controller.setDraft('rateTargetFps', '60')
    const rate = controller.ratePreview
    expect(rate?.ok).toBe(true)
    expect(rate?.plan?.after).toMatchObject({ fps: 60, endFrame: 180 })
    controller.applyRatePreview()
    // Monotonic revision: apply(1) + undo(2) + apply(3).
    expect(session.revision).toBe(3)
    expect(session.document.clips[0]).toMatchObject({ fps: 60, endFrame: 180 })
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].endFrame).toBe(72)
  })

  it('split inherits the containing (playhead) shot camera, not the selected shot camera', () => {
    const { document } = m05Fixture()
    const { session, propsFor } = sessionHarness(document, 36)
    const controller = new AnimationTimelineController(propsFor())
    // Select shot-open (camera-wide) but park the playhead in shot-push
    // (camera-hero, frames 24-48). The split cut must take camera-hero.
    controller.selectShotRegion('shot-open')
    expect(controller.selectedShot?.cameraId).toBe('camera-wide')
    controller.splitSelectedShot()
    expect(session.revision).toBe(1)
    const cuts = session.document.clips[0].cameraCuts!
    const split = cuts.find((cut) => cut.frame === 36)!
    expect(split.cameraId).toBe('camera-hero')
  })

  it('locks refuse delete (button, direct and keyboard paths) and add-key until unlocked', () => {
    const { document } = m05Fixture()
    const onDeleteKey = vi.fn()
    const onSetKey = vi.fn()
    const props = timelineProps(document, document.clips[0], {
      frame: 12,
      onDeleteKey,
      onSetKey,
    })
    const controller = new AnimationTimelineController(props)
    const doorRow = controller.rows.find((row) => row.nodeId === 'part-door')!
    controller.toggleRowLock(doorRow)
    controller.selectKey('node', 'part-door', 12)

    // Direct delete, selected-key delete and keyboard Delete all refuse.
    controller.deleteKey('node', 'part-door', 12)
    expect(onDeleteKey).not.toHaveBeenCalled()
    expect(controller.keyError).toMatch(/locked/)
    controller.deleteSelectedKey()
    expect(onDeleteKey).not.toHaveBeenCalled()
    controller.handleKeyDown(doorRow, 12, 'Delete')
    expect(onDeleteKey).not.toHaveBeenCalled()

    // Add-key on the locked selected lane refuses too.
    controller.addKey()
    expect(onSetKey).not.toHaveBeenCalled()
    expect(controller.keyError).toMatch(/locked/)

    // Inspector reflects the lock on delete/add buttons.
    const markup = renderToStaticMarkup(
      createElement(AnimationTimelineInspector, { controller }),
    )
    expect(markup).toMatch(/data-animation-delete-key=""[^>]*disabled/)
    expect(markup).toContain('unlock it before deleting keys')
    expect(markup).toMatch(/data-animation-set-key=""[^>]*disabled/)

    // Unlocking restores both paths.
    controller.toggleRowLock(doorRow)
    controller.deleteSelectedKey()
    expect(onDeleteKey).toHaveBeenCalledWith('part-door', 12)
    controller.addKey()
    expect(onSetKey).toHaveBeenCalledTimes(1)
  })

  it('renders a dense 4800-key timeline with bounded rows', () => {
    const group = createGroup({ id: 'group-dense', name: 'Dense' })
    const parts = Array.from({ length: 120 }, (_, index) =>
      createPart({ id: `part-dense-${index}`, name: `Dense ${index}`, parentGroupId: group.id }),
    )
    const denseClip: AnimationClip = {
      id: 'clip-dense',
      name: 'Dense',
      endFrame: 480,
      loop: true,
      tracks: [
        { nodeId: 'group-dense', keys: [key(0, 0)] },
        ...parts.map((part) => ({
          nodeId: part.id,
          keys: Array.from({ length: 40 }, (_, k) => key(k * 12, k)),
        })),
      ],
    }
    const document = createProject({ groups: [group], parts, clips: [denseClip] })
    const markup = renderTimeline(document, denseClip)
    expect(markup).toContain('data-animation-row-count="121"')
    expect(markup.match(/data-animation-key-frame=/g)).toHaveLength(4801)
    // Rows identity survives fractional playback ticks (no rebuild churn).
    const controller = new AnimationTimelineController(timelineProps(document, denseClip))
    const rows = controller.rows
    controller.syncProps(timelineProps(document, denseClip, { frame: 100.5, playing: true }))
    expect(controller.rows).toBe(rows)
  })

  it('keeps selection, locks and shot choice stable across playback-time syncs', () => {
    const { document, clip } = m05Fixture()
    const controller = new AnimationTimelineController(timelineProps(document, clip))
    controller.selectKey('node', 'part-door', 12)
    controller.toggleKeySelection('node', 'part-arm', 24)
    const doorRow = controller.rows.find((row) => row.nodeId === 'part-door')!
    controller.toggleRowLock(doorRow)
    controller.toggleGroupCollapsed('group-rig')
    controller.selectShotRegion('shot-push')

    controller.syncProps(timelineProps(document, clip, { frame: 40.25, playing: true }))
    expect(controller.selectedKeys).toHaveLength(2)
    expect(controller.selectedKey).toEqual({ targetKind: 'node', nodeId: 'part-arm', frame: 24 })
    expect(controller.isRowLocked(doorRow)).toBe(true)
    expect(controller.collapsedGroupIds.has('group-rig')).toBe(true)
    expect(controller.selectedShot?.shotId).toBe('shot-push')
    expect(controller.playbackSpeed).toBe(1)

    // A clip switch is the only sync that clears clip-scoped selection.
    const other: AnimationClip = { ...clip, id: 'clip-other', cameraCuts: undefined }
    controller.syncProps(timelineProps(document, other, { frame: 0 }))
    expect(controller.selectedKeys).toEqual([])
    expect(controller.selectedShotId).toBeNull()
    // Session-local disclosure/locks/speed survive the switch by design.
    expect(controller.collapsedGroupIds.has('group-rig')).toBe(true)
    expect(controller.isRowLocked(doorRow)).toBe(true)
  })
})
