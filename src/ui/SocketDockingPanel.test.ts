/**
 * Socket docking panel (lowpoly-modler-2qk.2): pickers, fit readout, stale
 * selection and no-socket states, plus the keyboard cancel affordance.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { createBoxMesh } from '../editor/primitives'
import SocketDockingPanel, {
  type SocketDockingPanelProps,
} from './SocketDockingPanel'

const transform = () => createIdentityTransform()

function socketGroup(id: string, parentGroupId: string | null, role: string) {
  return createGroup({
    id,
    name: id,
    parentGroupId,
    transform: transform(),
    extras: { socket: { version: 1 as const, name: id, role } },
  })
}

function dockingDocument(): ProjectDocument {
  return createProject({
    id: 'project-docking-panel',
    name: 'Docking panel',
    groups: [
      createGroup({ id: 'g-port', name: 'Port', parentGroupId: null }),
      socketGroup('s-port', 'g-port', 'mount'),
      createGroup({ id: 'g-shuttle', name: 'Shuttle', parentGroupId: null }),
      socketGroup('s-shuttle', 'g-shuttle', 'hitch'),
    ],
    parts: [
      createPart({
        id: 'part-hull',
        name: 'Hull',
        parentGroupId: 'g-shuttle',
        transform: transform(),
        mesh: createBoxMesh({ idPrefix: 'part-hull' }),
      }),
    ],
  })
}

function renderPanel(
  overrides: Partial<SocketDockingPanelProps> = {},
): string {
  const props: SocketDockingPanelProps = {
    document: dockingDocument(),
    viewState: createPartViewState(),
    selection: { partId: null, groupId: 's-shuttle' },
    preview: vi.fn(() => ({ ok: true, message: 'Previewing' })),
    apply: vi.fn(() => ({ ok: true, message: 'Applied' })),
    cancel: vi.fn(),
    ...overrides,
  }
  return renderToStaticMarkup(createElement(SocketDockingPanel, props))
}

describe('SocketDockingPanel', () => {
  it('seeds the pickers from the selected socket and its assembly', () => {
    const markup = renderPanel()
    expect(markup).toContain('data-socket-dock-panel=""')
    expect(markup).toContain('data-socket-dock-status="ready"')
    expect(markup).toContain('data-socket-moving-root="g-shuttle"')
    expect(markup).toContain('data-socket-moving-socket="s-shuttle"')
    expect(markup).toContain('data-socket-target-socket="s-port"')
    expect(markup).toContain('Shuttle')
    expect(markup).toContain('s-shuttle')
    expect(markup).toContain('hitch')
    expect(markup).toContain('s-port')
    expect(markup).toContain('mount')
    expect(markup).toContain('Target:')
  })

  it('offers preview, apply and keyboard-cancel actions', () => {
    const markup = renderPanel()
    expect(markup).toContain('data-socket-preview=""')
    expect(markup).toContain('aria-keyshortcuts="Enter"')
    expect(markup).toContain('data-socket-apply=""')
    expect(markup).toMatch(/<button[^>]*data-socket-apply=""[^>]*disabled=""/)
    expect(markup).toContain('data-socket-cancel=""')
    expect(markup).toContain('aria-keyshortcuts="Escape"')
    expect(markup).toContain('Escape cancels')
  })

  it('shows the transient distance, angle, span and residual readout', () => {
    const markup = renderPanel({
      initialFeedback: {
        ok: true,
        message: 'Previewing · Apply to commit, Cancel to restore',
        distanceM: 3.2504,
        angleDegrees: 128.4,
        span: { movingM: 0.25, targetM: 0.2, differenceM: 0.05 },
        residual: { distanceM: 0.0001, angleDegrees: 0.2 },
        changed: true,
      },
    })
    expect(markup).toContain('data-socket-fit="ok"')
    expect(markup).toContain('data-socket-distance=""')
    expect(markup).toContain('3.250 m')
    expect(markup).toContain('data-socket-angle=""')
    expect(markup).toContain('128.4°')
    expect(markup).toContain('data-socket-span=""')
    expect(markup).toContain('Span 0.250 m → 0.200 m (+0.050 m)')
    expect(markup).toContain('data-socket-residual=""')
    expect(markup).toMatch(/<button[^>]*data-socket-apply=""(?![^>]*disabled)/)
  })

  it('surfaces planner refusals with their code and field', () => {
    const markup = renderPanel({
      initialFeedback: {
        ok: false,
        code: 'role-mismatch',
        field: 'targetSocketId',
        message: 'socket roles do not mate',
      },
    })
    expect(markup).toContain('data-socket-fit="error"')
    expect(markup).toContain('data-socket-code="role-mismatch"')
    expect(markup).toContain('data-socket-field="targetSocketId"')
    expect(markup).toContain('socket roles do not mate')
  })

  it('keeps pickers usable with a stale selection notice', () => {
    const markup = renderPanel({
      selection: { partId: 'part-hull', groupId: null },
    })
    expect(markup).toContain('data-socket-dock-status="stale"')
    expect(markup).toContain('data-socket-stale=""')
    expect(markup).toContain('Parts cannot carry sockets')
    expect(markup).toContain('data-socket-moving-root="g-port"')
  })

  it('marks hidden and locked parts that ride along without blocking sockets', () => {
    const markup = renderPanel({
      viewState: createPartViewState({
        hiddenPartIds: ['part-hull'],
        lockedPartIds: ['part-hull'],
      }),
    })
    expect(markup).toContain('data-socket-view-state=""')
    expect(markup).toContain('hidden part')
    expect(markup).toContain('still moves with this assembly')
    expect(markup).toContain('locked part')
    expect(markup).toContain('blocks the fit')
  })

  it('labels the one-time fit Align and offers Attach to follow when legal', () => {
    const markup = renderPanel({
      attach: vi.fn(() => ({ ok: true, message: 'Attached' })),
    })
    expect(markup).toContain('Align (one-time)')
    expect(markup).toContain('does not follow later poses')
    expect(markup).toContain('data-socket-attach=""')
    expect(markup).toMatch(/<button[^>]*data-socket-attach=""(?![^>]*disabled)/)
    expect(markup).not.toContain('data-socket-attach-reason=""')
  })

  it('disables Attach with a reason when no attach handler is wired', () => {
    const markup = renderPanel()
    expect(markup).toMatch(/<button[^>]*data-socket-attach=""[^>]*disabled=""/)
    expect(markup).toContain('data-socket-attach-reason=""')
    expect(markup).toContain('Attach unavailable')
  })

  it('disables Attach with the planner reason for a locked moving assembly', () => {
    const markup = renderPanel({
      viewState: createPartViewState({ lockedPartIds: ['part-hull'] }),
      attach: vi.fn(() => ({ ok: true, message: 'Attached' })),
    })
    expect(markup).toMatch(/<button[^>]*data-socket-attach=""[^>]*disabled=""/)
    expect(markup).toContain('data-socket-attach-reason=""')
    expect(markup).toContain('Moving assembly part &quot;Hull&quot; is locked.')
    expect(markup).toContain('Attach refuses locked parts')
  })

  it('renders an honest empty state when no sockets exist', () => {
    const markup = renderPanel({
      document: createProject({ groups: [], parts: [] }),
      selection: { partId: null, groupId: null },
    })
    expect(markup).toContain('data-socket-dock-status="no-sockets"')
    expect(markup).toContain('data-socket-empty=""')
    expect(markup).toContain('No sockets in this project')
  })
})
