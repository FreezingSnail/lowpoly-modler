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
import AnimationTimeline from './AnimationTimeline'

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
  } = {},
): string {
  return renderToStaticMarkup(
    createElement(AnimationTimeline, {
      document,
      activeClip: clip,
      selectedNodeId: 'part-door',
      selectedNodeName: 'Door',
      selectedScale: options.selectedScale ?? null,
      frame: options.frame ?? 0,
      playing: false,
      staged: false,
      onCreateClip: vi.fn(),
      onSelectClip: vi.fn(),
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
    }),
  )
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
