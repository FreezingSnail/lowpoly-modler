/**
 * Pure session-only workspace navigation for the editor shell (vxdf.1).
 *
 * A workspace is either Model (which owns the Object/Shape submodes), Paint,
 * Animate or Render. The reducer never touches the project document or the
 * undo stack: every transition only rearranges transient navigation state and
 * reports at most the transient effects the shell must apply.
 *
 * Render is a presentation view. Entering it remembers the editable workspace
 * it came from so returning does not invent a destination, and playback is
 * paused at the current frame without committing anything.
 */

export type Workspace = 'model' | 'paint' | 'animate' | 'render'
export type EditableWorkspace = Exclude<Workspace, 'render'>
export type ModelSubmode = 'object' | 'shape'
/** Mirrors the viewport's EditorMode; Render presents as non-editing Object. */
export type WorkspaceEditorMode = 'object' | 'shape' | 'paint' | 'animate'

export const WORKSPACES: readonly Workspace[] = [
  'model',
  'paint',
  'animate',
  'render',
]
export const MODEL_SUBMODES: readonly ModelSubmode[] = ['object', 'shape']

export interface WorkspaceState {
  readonly workspace: Workspace
  /** Last Model submode; preserved while visiting other workspaces. */
  readonly modelSubmode: ModelSubmode
  /** Editable workspace Render returns to, while Render is active. */
  readonly renderReturn: EditableWorkspace | null
}

export function createInitialWorkspaceState(): WorkspaceState {
  return {
    workspace: 'model',
    modelSubmode: 'object',
    renderReturn: null,
  }
}

export type WorkspaceAction =
  | { readonly type: 'select-workspace'; readonly workspace: Workspace }
  | { readonly type: 'select-model-submode'; readonly submode: ModelSubmode }
  | { readonly type: 'toggle-shape' }
  | { readonly type: 'toggle-paint' }
  | { readonly type: 'toggle-animate' }
  | { readonly type: 'return-from-render' }
  | { readonly type: 'restore-editor-mode'; readonly editorMode: WorkspaceEditorMode }
  | { readonly type: 'project-replaced' }

/**
 * Session facts that can make a workspace transition unsafe. Dialog labels
 * are short user-facing nouns ("GIF export dialog") used in actionable
 * blocked reasons.
 */
export interface WorkspaceTransitionContext {
  readonly activeGesture?: boolean
  readonly stagedPose?: boolean
  readonly playing?: boolean
  readonly modalDialog?: string | null
  readonly projectDirty?: boolean
}

/** Transient shell effects; deliberately contains no document/commit action. */
export type WorkspaceEffect = 'pause-playback'

export type WorkspaceTransitionResult =
  | {
      readonly ok: true
      readonly changed: boolean
      readonly state: WorkspaceState
      readonly effects: readonly WorkspaceEffect[]
      readonly reason: null
    }
  | {
      readonly ok: false
      readonly changed: false
      readonly state: WorkspaceState
      readonly effects: readonly []
      readonly reason: string
    }

const EMPTY_CONTEXT: WorkspaceTransitionContext = {}

function sameWorkspaceState(a: WorkspaceState, b: WorkspaceState): boolean {
  return (
    a.workspace === b.workspace &&
    a.modelSubmode === b.modelSubmode &&
    a.renderReturn === b.renderReturn
  )
}

function stateForEditorMode(
  state: WorkspaceState,
  editorMode: WorkspaceEditorMode,
): WorkspaceState {
  switch (editorMode) {
    case 'object':
      return {
        workspace: 'model',
        modelSubmode: 'object',
        renderReturn: null,
      }
    case 'shape':
      return {
        workspace: 'model',
        modelSubmode: 'shape',
        renderReturn: null,
      }
    case 'paint':
      return {
        workspace: 'paint',
        modelSubmode: state.modelSubmode,
        renderReturn: null,
      }
    case 'animate':
      return {
        workspace: 'animate',
        modelSubmode: state.modelSubmode,
        renderReturn: null,
      }
  }
}

function nextWorkspaceState(
  state: WorkspaceState,
  action: WorkspaceAction,
): WorkspaceState {
  switch (action.type) {
    case 'select-workspace': {
      if (action.workspace === state.workspace) {
        return state
      }
      if (action.workspace === 'render') {
        // state.workspace is editable here because render returned above.
        return {
          ...state,
          workspace: 'render',
          renderReturn: state.workspace as EditableWorkspace,
        }
      }
      return {
        ...state,
        workspace: action.workspace,
        renderReturn: null,
      }
    }
    case 'select-model-submode':
      return {
        ...state,
        workspace: 'model',
        modelSubmode: action.submode,
        renderReturn: null,
      }
    case 'toggle-shape':
      if (state.workspace === 'model' && state.modelSubmode === 'shape') {
        return { ...state, modelSubmode: 'object' }
      }
      return {
        ...state,
        workspace: 'model',
        modelSubmode: 'shape',
        renderReturn: null,
      }
    case 'toggle-paint':
      if (state.workspace === 'paint') {
        return {
          ...state,
          workspace: 'model',
          modelSubmode: 'object',
          renderReturn: null,
        }
      }
      return { ...state, workspace: 'paint', renderReturn: null }
    case 'toggle-animate':
      if (state.workspace === 'animate') {
        return {
          ...state,
          workspace: 'model',
          modelSubmode: 'object',
          renderReturn: null,
        }
      }
      return { ...state, workspace: 'animate', renderReturn: null }
    case 'return-from-render':
      if (state.workspace !== 'render') {
        return state
      }
      return {
        ...state,
        workspace: state.renderReturn ?? 'model',
        renderReturn: null,
      }
    case 'restore-editor-mode':
      return stateForEditorMode(state, action.editorMode)
    case 'project-replaced':
      return createInitialWorkspaceState()
  }
}

/**
 * Reduce one workspace action with safety guards.
 *
 * Unsafe transitions leave the state untouched and return an actionable
 * reason: open modal dialogs and active gestures block every switch, and a
 * staged pose blocks leaving Animate so it is never silently discarded.
 * Dirty projects are allowed (the document is untouched, so nothing is
 * committed or discarded). Render and leaving Animate pause playback when
 * playing. Project replacement and camera-pilot restore bypass user guards
 * because they restore a known safe boundary.
 */
export function reduceWorkspace(
  state: WorkspaceState,
  action: WorkspaceAction,
  context: WorkspaceTransitionContext = EMPTY_CONTEXT,
): WorkspaceTransitionResult {
  const next = nextWorkspaceState(state, action)
  const changed = !sameWorkspaceState(state, next)

  if (!changed) {
    return {
      ok: true,
      changed: false,
      state,
      effects: [],
      reason: null,
    }
  }

  if (action.type === 'project-replaced' || action.type === 'restore-editor-mode') {
    return {
      ok: true,
      changed: true,
      state: next,
      effects: [],
      reason: null,
    }
  }

  const dialog = context.modalDialog?.trim() ?? ''
  if (dialog !== '') {
    return {
      ok: false,
      changed: false,
      state,
      effects: [],
      reason: `Close the ${dialog} before switching workspaces.`,
    }
  }

  if (context.activeGesture === true) {
    return {
      ok: false,
      changed: false,
      state,
      effects: [],
      reason: 'Finish the active gesture or press Escape before switching workspaces.',
    }
  }

  const leavingAnimate = state.workspace === 'animate' && next.workspace !== 'animate'
  if (leavingAnimate && context.stagedPose === true) {
    return {
      ok: false,
      changed: false,
      state,
      effects: [],
      reason:
        'Add Keyframe to save or discard the staged pose before leaving Animate.',
    }
  }

  const effects: WorkspaceEffect[] = []
  const enteringRender =
    next.workspace === 'render' && state.workspace !== 'render'
  if (context.playing === true && (enteringRender || leavingAnimate)) {
    effects.push('pause-playback')
  }

  return {
    ok: true,
    changed: true,
    state: next,
    effects,
    reason: null,
  }
}

/** EditorMode equivalent used by the existing viewport and tool logic. */
export function workspaceEditorMode(state: WorkspaceState): WorkspaceEditorMode {
  switch (state.workspace) {
    case 'model':
      return state.modelSubmode
    case 'paint':
      return 'paint'
    case 'animate':
      return 'animate'
    case 'render':
      return 'object'
  }
}

/**
 * The animation controller stays active while Animate is visible, including
 * Render entered from Animate, so the paused current frame remains visible
 * for presentation. Returning to Animate keeps the same frame.
 */
export function workspaceShowsAnimation(state: WorkspaceState): boolean {
  return (
    state.workspace === 'animate' ||
    (state.workspace === 'render' && state.renderReturn === 'animate')
  )
}

export type WorkspaceShortcut =
  | {
      readonly kind: 'tool'
      readonly digit: '1' | '2' | '3'
      readonly tool: 'move' | 'rotate' | 'resize'
    }
  | {
      readonly kind: 'mode'
      readonly digit: '4' | '5' | '6'
      readonly mode: 'shape' | 'paint' | 'animate'
    }

export interface WorkspaceShortcutInput {
  readonly code: string
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
  readonly repeat: boolean
  readonly defaultPrevented: boolean
  readonly textFocused: boolean
  readonly dialogOpen: boolean
  readonly editing: boolean
}

/**
 * Resolve the legacy 1–6 shortcuts only when no text field, modal dialog,
 * active edit, modifier or repeat owns the key. Non-digit codes (including
 * camera Fly W/F) always return null so Viewport's camera key handler keeps
 * precedence.
 */
export function resolveWorkspaceShortcut(
  input: WorkspaceShortcutInput,
): WorkspaceShortcut | null {
  if (
    input.defaultPrevented ||
    input.repeat ||
    input.metaKey ||
    input.ctrlKey ||
    input.altKey ||
    input.shiftKey ||
    input.textFocused ||
    input.dialogOpen ||
    input.editing
  ) {
    return null
  }
  const match = /^Digit([1-6])$/.exec(input.code)
  if (match === null) {
    return null
  }
  switch (match[1]) {
    case '1':
      return { kind: 'tool', digit: '1', tool: 'move' }
    case '2':
      return { kind: 'tool', digit: '2', tool: 'rotate' }
    case '3':
      return { kind: 'tool', digit: '3', tool: 'resize' }
    case '4':
      return { kind: 'mode', digit: '4', mode: 'shape' }
    case '5':
      return { kind: 'mode', digit: '5', mode: 'paint' }
    case '6':
      return { kind: 'mode', digit: '6', mode: 'animate' }
    default:
      return null
  }
}
