/**
 * X5 trial (lowpoly-modler-c6e1.5): pure decisions for the viewport context
 * menu, double-activation drill-down and the Escape cascade. DOM-free so the
 * precedence matrix is unit-testable without WebGL; Viewport/App feed it
 * pointer facts and execute the verdict with existing handlers only.
 */
import { shiftOrbitThresholdReached } from '../viewport/cameraGesture'
import type { EditorCommand } from './CommandSearch'

export type ContextTargetKind = 'part' | 'group' | 'joint' | 'face' | 'empty'
export interface ContextTarget {
  readonly kind: ContextTargetKind
  readonly id: string | null
  /** Owning part for face targets. */
  readonly partId?: string | null
}

/**
 * Right-button release outcome. A stationary mouse release (< the shared
 * 4px A2 click threshold) opens the menu; crossing it is the existing
 * right-drag pan, unchanged. Shift+right keeps pan (Shift reserves
 * left-button orbit per A2; right+Shift never opens the menu). Pen/touch
 * report button 0 / no right button here and keep existing behaviour.
 */
export function resolveRightClickOutcome(input: {
  button: number
  pointerType: string
  shiftKey: boolean
  isPrimary: boolean
  distance: number
}): 'menu' | 'pan' | 'none' {
  if (!input.isPrimary || input.pointerType !== 'mouse' || input.button !== 2) return 'none'
  if (input.shiftKey) return 'pan'
  return shiftOrbitThresholdReached(input.distance) ? 'pan' : 'menu'
}

/** Double activation interval for drill-down (same target only). */
export const DOUBLE_ACTIVATION_MS = 450
export function resolveDoubleActivation(
  previous: { readonly id: string; readonly time: number } | null,
  targetId: string | null,
  now: number,
  intervalMs: number = DOUBLE_ACTIVATION_MS,
): boolean {
  return (
    previous !== null &&
    targetId !== null &&
    previous.id === targetId &&
    now >= previous.time &&
    now - previous.time <= intervalMs
  )
}

/** Keyboard invocation: dedicated Menu key, or Shift+F10 (standard). */
export function isContextMenuKeyboardInvocation(event: {
  key: string
  shiftKey: boolean
}): boolean {
  return event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)
}

/**
 * Every known Escape owner that must preempt the scope/selection levels
 * (HIGH-1 enumeration). When any is true the router defers ('preview'):
 * existing bubble-phase/capture handlers consume the press exactly once
 * and this router does nothing.
 */
export interface EscapePreviewOwners {
  readonly sessionEditing: boolean
  readonly stagedGeometryPreview: boolean
  readonly lightGesture: boolean
  readonly cameraPilot: boolean
  readonly lightingPreview: boolean
  readonly sidebarResize: boolean
  readonly paintStroke: boolean
  readonly propPlacementDraft: boolean
  readonly viewportInternal: boolean
  readonly shapePreview2d: boolean
  readonly inPanelDraft: boolean
}
export function anyEscapePreviewOwnerActive(owners: EscapePreviewOwners): boolean {
  return Object.values(owners).some(Boolean)
}

export type EscapeRoute = 'none' | 'menu' | 'preview' | 'scope' | 'selection'
/**
 * Escape cascade, highest first: text fields keep native revert (none —
 * the field handler reverts and the event must not cascade); an open
 * overlay/dialog/popover keeps its existing owner (none); then context
 * menu -> preview/draft (delegated to the existing gizmo/shape/session
 * Escape handlers, which fire after this capture-phase router passes) ->
 * component scope (Edit parts) -> selection. Each level consumes once.
 */
export function resolveEscapeRoute(input: {
  textFocused: boolean
  overlayOpen: boolean
  menuOpen: boolean
  previewActive: boolean
  componentScope: boolean
  hasSelection: boolean
}): EscapeRoute {
  if (input.textFocused || input.overlayOpen) return 'none'
  if (input.menuOpen) return 'menu'
  if (input.previewActive) return 'preview'
  if (input.componentScope) return 'scope'
  if (input.hasSelection) return 'selection'
  return 'none'
}

/** Shared EditorCommand ids surfaced per picked-target kind (no duplicates). */
const IDS_BY_KIND: Readonly<Record<ContextTargetKind, readonly string[]>> = {
  part: ['frame-selection', 'duplicate', 'repeat-last', 'mirror-x', 'drop-ground', 'group', 'snap'],
  group: ['frame-selection', 'repeat-around', 'mirror-x', 'drop-ground', 'snap'],
  joint: ['frame-selection'],
  face: ['frame-selection', 'pull-face', 'bevel', 'snap'],
  empty: ['frame-scene', 'add-prop', 'snap'],
}
/** Filter the shared command registry to those relevant to the target. */
export function contextCommandsForTarget(
  commands: readonly EditorCommand[],
  target: ContextTarget,
): EditorCommand[] {
  const wanted = new Set(IDS_BY_KIND[target.kind])
  return commands.filter((command) => wanted.has(command.id))
}
