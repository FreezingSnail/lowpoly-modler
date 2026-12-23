import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  anyEscapePreviewOwnerActive,
  contextCommandsForTarget,
  isContextMenuKeyboardInvocation,
  resolveDoubleActivation,
  resolveEscapeRoute,
  resolveRightClickOutcome,
  type EscapePreviewOwners,
} from './viewportContextMenuModel'
import type { EditorCommand } from './CommandSearch'

const base = { button: 2, pointerType: 'mouse', shiftKey: false, isPrimary: true, distance: 0 }

describe('X5 right-click outcome (4px A2 threshold)', () => {
  it('stationary release opens menu; threshold crossing pans (no menu)', () => {
    expect(resolveRightClickOutcome({ ...base, distance: 3.9 })).toBe('menu')
    expect(resolveRightClickOutcome({ ...base, distance: 4 })).toBe('pan')
    expect(resolveRightClickOutcome({ ...base, distance: 40 })).toBe('pan')
  })
  it('Shift+right preserves existing pan and never opens menu', () => {
    expect(resolveRightClickOutcome({ ...base, shiftKey: true, distance: 0 })).toBe('pan')
  })
  it('pen/touch/non-primary/left are untouched (existing behaviour)', () => {
    expect(resolveRightClickOutcome({ ...base, pointerType: 'pen' })).toBe('none')
    expect(resolveRightClickOutcome({ ...base, pointerType: 'touch' })).toBe('none')
    expect(resolveRightClickOutcome({ ...base, isPrimary: false })).toBe('none')
    expect(resolveRightClickOutcome({ ...base, button: 0 })).toBe('none')
    expect(resolveRightClickOutcome({ ...base, button: 1 })).toBe('none')
  })
})

describe('X5 double activation', () => {
  it('same target within interval drills; different/empty/expired do not', () => {
    expect(resolveDoubleActivation({ id: 'p1', time: 1000 }, 'p1', 1200)).toBe(true)
    expect(resolveDoubleActivation({ id: 'p1', time: 1000 }, 'p2', 1200)).toBe(false)
    expect(resolveDoubleActivation({ id: 'p1', time: 1000 }, null, 1200)).toBe(false)
    expect(resolveDoubleActivation(null, 'p1', 1200)).toBe(false)
    expect(resolveDoubleActivation({ id: 'p1', time: 1000 }, 'p1', 2000)).toBe(false)
  })
})

describe('X5 Escape cascade (exactly one level per press)', () => {
  const s = { textFocused: false, overlayOpen: false, menuOpen: false, previewActive: false, componentScope: false, hasSelection: false }
  it('menu -> preview -> scope -> selection in order', () => {
    expect(resolveEscapeRoute({ ...s, menuOpen: true, previewActive: true, componentScope: true, hasSelection: true })).toBe('menu')
    expect(resolveEscapeRoute({ ...s, previewActive: true, componentScope: true, hasSelection: true })).toBe('preview')
    expect(resolveEscapeRoute({ ...s, componentScope: true, hasSelection: true })).toBe('scope')
    expect(resolveEscapeRoute({ ...s, hasSelection: true })).toBe('selection')
    expect(resolveEscapeRoute(s)).toBe('none')
  })
  it('HIGH-1: every enumerated preview owner defers (router does nothing)', () => {
    const none: EscapePreviewOwners = {
      sessionEditing: false, stagedGeometryPreview: false, lightGesture: false,
      cameraPilot: false, lightingPreview: false, sidebarResize: false,
      paintStroke: false, propPlacementDraft: false, viewportInternal: false,
      shapePreview2d: false, inPanelDraft: false,
    }
    expect(anyEscapePreviewOwnerActive(none)).toBe(false)
    for (const key of Object.keys(none) as (keyof EscapePreviewOwners)[]) {
      const owners = { ...none, [key]: true }
      expect(anyEscapePreviewOwnerActive(owners), key).toBe(true)
      // Deferral: even with scope+selection present, route is preview —
      // App performs no action; the existing owner handler consumes it.
      expect(resolveEscapeRoute({
        textFocused: false, overlayOpen: false, menuOpen: false,
        previewActive: anyEscapePreviewOwnerActive(owners),
        componentScope: true, hasSelection: true,
      }), key).toBe('preview')
    }
    // Menu still wins over preview (App-owned, close only).
    expect(resolveEscapeRoute({
      ...s, menuOpen: true, previewActive: true, componentScope: true, hasSelection: true,
    })).toBe('menu')
  })
  it('text field Escape reverts the field only; overlays keep their owner', () => {
    expect(resolveEscapeRoute({ ...s, textFocused: true, menuOpen: true, hasSelection: true })).toBe('none')
    expect(resolveEscapeRoute({ ...s, overlayOpen: true, componentScope: true })).toBe('none')
  })
})

describe('X5 keyboard invocation + shared commands', () => {
  it('Menu key and Shift+F10 only', () => {
    expect(isContextMenuKeyboardInvocation({ key: 'ContextMenu', shiftKey: false })).toBe(true)
    expect(isContextMenuKeyboardInvocation({ key: 'F10', shiftKey: true })).toBe(true)
    expect(isContextMenuKeyboardInvocation({ key: 'F10', shiftKey: false })).toBe(false)
  })
  it('filters the shared EditorCommand registry per target kind (no duplicate registry)', () => {
    const commands: EditorCommand[] = [
      { id: 'frame-scene', label: 'Frame scene', aliases: [], title: 't', run: vi.fn() },
      { id: 'duplicate', label: 'Duplicate', aliases: [], title: 't', disabled: true, unavailableReason: 'locked', run: vi.fn() },
      { id: 'bevel', label: 'Bevel', aliases: [], title: 't', run: vi.fn() },
    ]
    expect(contextCommandsForTarget(commands, { kind: 'part', id: 'p1' }).map((c) => c.id)).toEqual(['duplicate'])
    expect(contextCommandsForTarget(commands, { kind: 'face', id: 'f1' }).map((c) => c.id)).toEqual(['bevel'])
    expect(contextCommandsForTarget(commands, { kind: 'empty', id: null }).map((c) => c.id)).toEqual(['frame-scene'])
    const dup = contextCommandsForTarget(commands, { kind: 'part', id: 'p1' })[0]!
    expect(dup.disabled).toBe(true)
    expect(dup.unavailableReason).toBe('locked')
  })
})

describe('X5 repair wiring (MED-2/3/4 + LOWs)', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const app = readFileSync(path.join(dir, '../App.tsx'), 'utf8')
  const viewport = readFileSync(path.join(dir, '../viewport/Viewport.tsx'), 'utf8')
  const menu = readFileSync(path.join(dir, 'ViewportContextMenu.tsx'), 'utf8')

  it('HIGH-1: App enumerates placement + viewport-internal owners and defers on preview', () => {
    // LOW-1: router defers on hit-independent draft-active, not ghost
    // (ghost is null while the pointer is off-surface).
    expect(app).toContain('propPlacementDraft: propPlacement.placementActive')
    expect(app).not.toContain('propPlacementDraft: propPlacement.ghost')
    const placementHook = readFileSync(path.join(dir, 'usePropPlacement.tsx'), 'utf8')
    expect(placementHook).toContain('const placementActive = active !== null')
    expect(placementHook).toContain('ghost, placementActive, controls:')
    expect(app).toContain('viewportInternal: viewportRef.current?.isEscapePreviewActive() ?? false')
    expect(app).toContain("route === 'menu'")
    expect(app).not.toContain("route === 'preview'")
    expect(viewport).toContain('isEscapePreviewActive = (): boolean =>')
    expect(viewport).toContain('isCameraInteractionActive() || pivotPickArmed')
  })
  it('MED-2a: rig joint is picked read-only on right mouse press', () => {
    expect(viewport).toContain("clickButton || (event.button === 2 && event.pointerType === 'mouse')")
  })
  it('MED-2b: shape mode picks face first; paint mode is scene-only', () => {
    expect(viewport).toContain("modeRef.current === 'paint'\n            ? { kind: 'empty', id: null }")
    expect(app).toContain('!effectiveFaceIds.includes(target.id)')
  })
  it('MED-3: multi-selection preserved; plain select reuses left-click entry', () => {
    expect(app).toContain('if (!selectedPartIds.includes(target.id)) handleViewportSelectPart(target.id, false)')
  })
  it('MED-4: canvas press focuses host; Shift+F10 is global except text/dialogs', () => {
    expect(viewport).toContain('host.focus({ preventScroll: true })')
    expect(app).toContain("closest('dialog[open], [role=\"dialog\"]')")
    expect(app).toContain('trigger !== window.document.body')
  })
  it('LOWs: press-time Shift, subgroup scope, ArrowUp-from-none guard, resize close', () => {
    expect(viewport).toContain('shiftKey: finished.shiftKey')
    expect(app).toContain('propRootFor(document, selectedGroupId) === activeProp')
    expect(menu).toContain('index === -1')
    expect(menu).toContain("window.addEventListener('resize', onResize)")
  })
})
