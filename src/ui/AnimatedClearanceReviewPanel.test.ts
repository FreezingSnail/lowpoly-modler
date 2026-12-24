// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { createPart, createProject } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { reviewAnimatedClearance } from '../editor/animatedClearanceReview'
import { AnimatedClearanceReviewPanel } from './AnimatedClearanceReviewPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const identity = { x: 0, y: 0, z: 0, w: 1 }
const tr = (x: number) => ({ position: { x, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } })
function crossing() {
  return createProject({
    id: 'p-ui', name: 'UI',
    parts: [
      createPart({ id: 'wall', name: 'Wall', transform: tr(0), mesh: createBoxMesh({ idPrefix: 'wall' }) }),
      createPart({ id: 'mover', name: 'Mover', transform: tr(2), mesh: createBoxMesh({ idPrefix: 'mover' }) }),
    ],
    clips: [{
      id: 'cross', name: 'Cross', endFrame: 10, loop: false,
      tracks: [{ nodeId: 'mover', keys: [
        { frame: 0, position: { x: 2, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
        { frame: 10, position: { x: -2, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
      ] }],
    }],
  })
}
function touching(gap: number) {
  return createProject({
    id: 'p-ui-touch', name: 'UITouch',
    parts: [
      createPart({ id: 'wall', name: 'Wall', transform: tr(0), mesh: createBoxMesh({ idPrefix: 'wall' }) }),
      createPart({ id: 'mover', name: 'Mover', transform: tr(1 + gap), mesh: createBoxMesh({ idPrefix: 'mover' }) }),
    ],
    clips: [{
      id: 'touch', name: 'Touch', endFrame: 10, loop: false,
      tracks: [{ nodeId: 'mover', keys: [
        { frame: 0, position: { x: 1 + gap, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
        { frame: 10, position: { x: 1 + gap, y: 0, z: 0 }, rotation: identity, scale: { x: 1, y: 1, z: 1 } },
      ] }],
    }],
  })
}
function render(el: React.ReactElement) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(el))
  return { host, unmount: () => act(() => root.unmount()) }
}

describe('AnimatedClearanceReviewPanel', () => {
  it('jumps to the first colliding frame with affected part/face ids', () => {
    const review = reviewAnimatedClearance(crossing(), { clipId: 'cross', start: 0, end: 10, step: 2.5, tolerance: 0.01, clearance: 0.05 })
    const onJump = vi.fn()
    const { host, unmount } = render(createElement(AnimatedClearanceReviewPanel, { review, onJumpToFrame: onJump }))
    const first = host.querySelector('[data-testid="clearance-jump-first"]') as HTMLButtonElement
    expect(first.textContent).toContain('mover')
    expect(first.textContent).toContain(String(review.firstCollision!.frame))
    act(() => first.click())
    expect(onJump).toHaveBeenCalledWith(review.firstCollision!.frame, ['mover', 'wall'], review.firstCollision!.faceIds)
    const finding = host.querySelector('[data-testid="clearance-finding"]') as HTMLButtonElement
    act(() => finding.click())
    expect(onJump).toHaveBeenLastCalledWith(Number(finding.dataset.frame), ['mover', 'wall'], expect.any(Array))
    unmount()
  })

  it('surfaces unresolved within-tolerance contact (not clear, not intentional) with jump', () => {
    const review = reviewAnimatedClearance(touching(0.005), { clipId: 'touch', start: 0, end: 0, step: 1, tolerance: 0.01, clearance: 0.05 })
    expect(review.firstContact).not.toBeNull()
    expect(review.firstCollision).toBeNull()
    const onJump = vi.fn()
    const { host, unmount } = render(createElement(AnimatedClearanceReviewPanel, { review, onJumpToFrame: onJump }))
    const contacts = host.querySelector('[data-testid="clearance-unresolved-contacts"]')!
    expect(contacts).not.toBeNull()
    expect(contacts.textContent).toContain('Unresolved contacts: 1')
    expect(contacts.textContent).toContain('not clear')
    expect(contacts.textContent).not.toContain('grip')
    expect(host.querySelector('[data-testid="clearance-no-collision"]')).toBeNull()
    const btn = host.querySelector('[data-testid="clearance-jump-first-contact"]') as HTMLButtonElement
    expect(btn).not.toBeNull()
    expect(btn.textContent).toContain('First unresolved contact at frame 0')
    expect(btn.textContent).toContain('mover')
    act(() => btn.click())
    expect(onJump).toHaveBeenCalledWith(0, ['mover', 'wall'], review.firstContact!.faceIds)
    expect(host.querySelector('[data-testid="clearance-coverage"]')!.textContent).toContain('1 unresolved contact(s)')
    expect(host.querySelector('[data-testid="clearance-intentional"]')).toBeNull()
    unmount()
  })

  it('shows incomplete range + intentional contacts separately, no all-clear language', () => {
    const review = reviewAnimatedClearance(crossing(), {
      clipId: 'cross', start: 0, end: 10, step: 2.5, tolerance: 0.01, clearance: 0.05, maxPairFrames: 1,
      intentionalContacts: [{ partIds: ['wall', 'mover'], reason: 'grip grasp' }],
    })
    const { host, unmount } = render(createElement(AnimatedClearanceReviewPanel, { review }))
    expect(host.querySelector('[data-testid="clearance-status"]')!.textContent).toBe('incomplete')
    const inc = host.querySelector('[data-testid="clearance-incomplete"]')!
    expect(inc.textContent).toContain('not an all-clear')
    expect(inc.textContent).toContain('Untested')
    expect(host.querySelector('[data-testid="clearance-intentional"]')!.textContent).toContain('grip grasp')
    unmount()
  })
})
