import { describe, expect, it } from 'vitest'
import { resolveCameraKeyCommand } from '../viewport/cameraGesture'
import {
  createInitialWorkspaceState,
  MODEL_SUBMODES,
  reduceWorkspace,
  resolveWorkspaceShortcut,
  WORKSPACES,
  workspaceEditorMode,
  workspaceShowsAnimation,
  type WorkspaceAction,
  type WorkspaceState,
  type WorkspaceTransitionContext,
} from './workspaceState'

function apply(
  state: WorkspaceState,
  action: WorkspaceAction,
  context: WorkspaceTransitionContext = {},
) {
  const result = reduceWorkspace(state, action, context)
  expect(result.ok).toBe(true)
  if (!result.ok) {
    throw new Error(result.reason)
  }
  return result
}

function blocked(
  state: WorkspaceState,
  action: WorkspaceAction,
  context: WorkspaceTransitionContext,
): string {
  const result = reduceWorkspace(state, action, context)
  expect(result.ok).toBe(false)
  if (result.ok) {
    throw new Error('expected transition to be blocked')
  }
  expect(result.state).toBe(state)
  expect(result.effects).toEqual([])
  return result.reason
}

describe('workspace navigation state', () => {
  it('starts in Model/Object with no pending Render return path', () => {
    const state = createInitialWorkspaceState()
    expect(state).toEqual({
      workspace: 'model',
      modelSubmode: 'object',
      renderReturn: null,
    })
    expect(WORKSPACES).toEqual(['model', 'paint', 'animate', 'render'])
    expect(MODEL_SUBMODES).toEqual(['object', 'shape'])
    expect(workspaceEditorMode(state)).toBe('object')
  })

  it('maps workspaces to existing editor modes', () => {
    expect(
      workspaceEditorMode({ workspace: 'model', modelSubmode: 'shape', renderReturn: null }),
    ).toBe('shape')
    expect(
      workspaceEditorMode({ workspace: 'paint', modelSubmode: 'object', renderReturn: null }),
    ).toBe('paint')
    expect(
      workspaceEditorMode({ workspace: 'animate', modelSubmode: 'object', renderReturn: null }),
    ).toBe('animate')
    expect(
      workspaceEditorMode({ workspace: 'render', modelSubmode: 'shape', renderReturn: 'animate' }),
    ).toBe('object')
  })

  it('preserves the last Model submode across Paint, Animate and Render', () => {
    let state = createInitialWorkspaceState()
    state = apply(state, { type: 'toggle-shape' }).state
    expect(state.workspace).toBe('model')
    expect(state.modelSubmode).toBe('shape')

    state = apply(state, { type: 'toggle-paint' }).state
    expect(state.workspace).toBe('paint')
    expect(state.modelSubmode).toBe('shape')

    state = apply(state, { type: 'select-workspace', workspace: 'animate' }).state
    expect(state.workspace).toBe('animate')
    expect(state.modelSubmode).toBe('shape')

    state = apply(state, { type: 'select-workspace', workspace: 'render' }).state
    expect(state.renderReturn).toBe('animate')
    expect(state.modelSubmode).toBe('shape')

    state = apply(state, { type: 'return-from-render' }).state
    expect(state.workspace).toBe('animate')
    expect(state.renderReturn).toBe(null)

    state = apply(state, { type: 'select-workspace', workspace: 'model' }).state
    expect(state.workspace).toBe('model')
    expect(state.modelSubmode).toBe('shape')
  })

  it('keeps existing toggle-shape, toggle-paint and toggle-animate semantics', () => {
    let state = createInitialWorkspaceState()

    state = apply(state, { type: 'toggle-shape' }).state
    expect(state).toMatchObject({ workspace: 'model', modelSubmode: 'shape' })
    state = apply(state, { type: 'toggle-shape' }).state
    expect(state).toMatchObject({ workspace: 'model', modelSubmode: 'object' })

    state = apply(state, { type: 'select-model-submode', submode: 'shape' }).state
    state = apply(state, { type: 'toggle-paint' }).state
    expect(state).toMatchObject({ workspace: 'paint', modelSubmode: 'shape' })
    state = apply(state, { type: 'toggle-paint' }).state
    expect(state).toMatchObject({ workspace: 'model', modelSubmode: 'object' })

    state = apply(state, { type: 'toggle-animate' }).state
    expect(state.workspace).toBe('animate')
    state = apply(state, { type: 'toggle-animate' }).state
    expect(state).toMatchObject({ workspace: 'model', modelSubmode: 'object' })

    // Shape/Paint shortcuts enter their workspace from any other workspace.
    state = apply(state, { type: 'toggle-shape' }).state
    state = apply(state, { type: 'toggle-paint' }).state
    expect(state.workspace).toBe('paint')
    state = apply(state, { type: 'toggle-shape' }).state
    expect(state).toMatchObject({ workspace: 'model', modelSubmode: 'shape' })
  })

  it('defines a Render presentation view with a reversible source path', () => {
    let state = createInitialWorkspaceState()
    state = apply(state, { type: 'toggle-paint' }).state
    state = apply(state, { type: 'select-workspace', workspace: 'render' }).state
    expect(state).toEqual({
      workspace: 'render',
      modelSubmode: 'object',
      renderReturn: 'paint',
    })

    const paused = apply(state, { type: 'return-from-render' }, { playing: true })
    expect(paused.state).toEqual({
      workspace: 'paint',
      modelSubmode: 'object',
      renderReturn: null,
    })
    // Returning does not need to pause already-paused playback.
    expect(paused.effects).toEqual([])
  })

  it('pauses playback when entering Render and never commits', () => {
    let state = createInitialWorkspaceState()
    state = apply(state, { type: 'select-workspace', workspace: 'animate' }).state

    const entered = apply(
      state,
      { type: 'select-workspace', workspace: 'render' },
      { playing: true },
    )
    expect(entered.state.workspace).toBe('render')
    expect(entered.state.renderReturn).toBe('animate')
    expect(entered.effects).toEqual(['pause-playback'])
    // No effect represents a document/undo/pose commit.
    expect(entered.effects).toEqual(['pause-playback'])

    const returned = apply(
      entered.state,
      { type: 'return-from-render' },
      { playing: false },
    )
    expect(returned.state.workspace).toBe('animate')
    expect(returned.state.renderReturn).toBe(null)
    expect(returned.effects).toEqual([])
  })

  it('keeps animation active through Render entered from Animate', () => {
    const animate: WorkspaceState = {
      workspace: 'animate',
      modelSubmode: 'object',
      renderReturn: null,
    }
    expect(workspaceShowsAnimation(animate)).toBe(true)
    const render = apply(animate, {
      type: 'select-workspace',
      workspace: 'render',
    }).state
    expect(workspaceShowsAnimation(render)).toBe(true)
    const paint = apply(render, {
      type: 'select-workspace',
      workspace: 'paint',
    }).state
    expect(workspaceShowsAnimation(paint)).toBe(false)
    const renderFromModel = apply(createInitialWorkspaceState(), {
      type: 'select-workspace',
      workspace: 'render',
    }).state
    expect(workspaceShowsAnimation(renderFromModel)).toBe(false)
    expect(workspaceShowsAnimation(createInitialWorkspaceState())).toBe(false)
  })

  it('allows explicit navigation out of Render and clears its return path', () => {
    let state = apply(createInitialWorkspaceState(), {
      type: 'select-workspace',
      workspace: 'render',
    }).state
    state = apply(state, { type: 'select-workspace', workspace: 'animate' }).state
    expect(state).toEqual({
      workspace: 'animate',
      modelSubmode: 'object',
      renderReturn: null,
    })
    const noop = apply(state, { type: 'return-from-render' })
    expect(noop.changed).toBe(false)
    expect(noop.state).toBe(state)
  })

  it('blocks Render entry while a staged pose would be discarded', () => {
    const animate: WorkspaceState = {
      workspace: 'animate',
      modelSubmode: 'object',
      renderReturn: null,
    }
    const reason = blocked(
      animate,
      { type: 'select-workspace', workspace: 'render' },
      { stagedPose: true },
    )
    expect(reason).toContain('staged pose')
    expect(reason).toContain('Add Keyframe')
  })

  it('allows same-workspace actions even with staged pose', () => {
    const animate: WorkspaceState = {
      workspace: 'animate',
      modelSubmode: 'object',
      renderReturn: null,
    }
    const result = reduceWorkspace(
      animate,
      { type: 'select-workspace', workspace: 'animate' },
      { stagedPose: true },
    )
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(false)
  })

  it('blocks unsafe transitions with actionable reasons', () => {
    const shape: WorkspaceState = {
      workspace: 'model',
      modelSubmode: 'shape',
      renderReturn: null,
    }
    expect(
      blocked(
        shape,
        { type: 'select-workspace', workspace: 'paint' },
        { modalDialog: 'GIF export dialog' },
      ),
    ).toBe('Close the GIF export dialog before switching workspaces.')
    expect(
      blocked(
        shape,
        { type: 'toggle-paint' },
        { activeGesture: true },
      ),
    ).toContain('Escape')

    const animate: WorkspaceState = {
      workspace: 'animate',
      modelSubmode: 'object',
      renderReturn: null,
    }
    for (const action of [
      { type: 'select-workspace', workspace: 'model' } as const,
      { type: 'select-workspace', workspace: 'paint' } as const,
      { type: 'toggle-animate' } as const,
    ]) {
      expect(blocked(animate, action, { stagedPose: true })).toContain(
        'Add Keyframe',
      )
    }
    // Switching among model submodes does not leave Animate.
    expect(
      reduceWorkspace(
        animate,
        { type: 'select-workspace', workspace: 'animate' },
        { stagedPose: true },
      ).ok,
    ).toBe(true)
  })

  it('allows switching with unsaved changes without touching project state', () => {
    const state = createInitialWorkspaceState()
    const result = apply(
      state,
      { type: 'toggle-paint' },
      { projectDirty: true },
    )
    expect(result.state.workspace).toBe('paint')
    expect(result.effects).toEqual([])
    expect(state.workspace).toBe('model')
  })

  it('pauses playback when leaving Animate for another workspace', () => {
    const animate: WorkspaceState = {
      workspace: 'animate',
      modelSubmode: 'object',
      renderReturn: null,
    }
    const left = apply(
      animate,
      { type: 'select-workspace', workspace: 'paint' },
      { playing: true },
    )
    expect(left.state.workspace).toBe('paint')
    expect(left.effects).toEqual(['pause-playback'])
    const leftPaused = apply(
      animate,
      { type: 'select-workspace', workspace: 'paint' },
      { playing: false },
    )
    expect(leftPaused.effects).toEqual([])
  })

  it('restores the exact editor mode for camera-pilot cancel', () => {
    let state = createInitialWorkspaceState()
    state = apply(state, { type: 'select-workspace', workspace: 'render' }).state
    const restored = reduceWorkspace(
      state,
      { type: 'restore-editor-mode', editorMode: 'shape' },
      { modalDialog: 'dirty dialog', activeGesture: true, stagedPose: true },
    )
    expect(restored.ok).toBe(true)
    expect(restored.state).toEqual({
      workspace: 'model',
      modelSubmode: 'shape',
      renderReturn: null,
    })
    expect(workspaceEditorMode(restored.state)).toBe('shape')
  })

  it('resets to Model/Object on project replacement', () => {
    let state = apply(createInitialWorkspaceState(), {
      type: 'select-workspace',
      workspace: 'render',
    }).state
    const replaced = reduceWorkspace(
      state,
      { type: 'project-replaced' },
      { modalDialog: 'dirty dialog', activeGesture: true, stagedPose: true },
    )
    expect(replaced.ok).toBe(true)
    expect(replaced.state).toEqual(createInitialWorkspaceState())
  })
})

describe('workspace shortcut priority', () => {
  const base = {
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    textFocused: false,
    dialogOpen: false,
    editing: false,
  }

  it('maps Digit1-6 to existing tool and mode semantics', () => {
    expect(resolveWorkspaceShortcut({ ...base, code: 'Digit1' })).toEqual({
      kind: 'tool',
      digit: '1',
      tool: 'move',
    })
    expect(resolveWorkspaceShortcut({ ...base, code: 'Digit2' })).toEqual({
      kind: 'tool',
      digit: '2',
      tool: 'rotate',
    })
    expect(resolveWorkspaceShortcut({ ...base, code: 'Digit3' })).toEqual({
      kind: 'tool',
      digit: '3',
      tool: 'resize',
    })
    expect(resolveWorkspaceShortcut({ ...base, code: 'Digit4' })).toEqual({
      kind: 'mode',
      digit: '4',
      mode: 'shape',
    })
    expect(resolveWorkspaceShortcut({ ...base, code: 'Digit5' })).toEqual({
      kind: 'mode',
      digit: '5',
      mode: 'paint',
    })
    expect(resolveWorkspaceShortcut({ ...base, code: 'Digit6' })).toEqual({
      kind: 'mode',
      digit: '6',
      mode: 'animate',
    })
  })

  it('ignores inputs, dialogs, active edits, modifiers, repeats and other keys', () => {
    for (const override of [
      { textFocused: true },
      { dialogOpen: true },
      { editing: true },
      { metaKey: true },
      { ctrlKey: true },
      { altKey: true },
      { shiftKey: true },
      { repeat: true },
      { defaultPrevented: true },
    ]) {
      expect(
        resolveWorkspaceShortcut({ ...base, code: 'Digit4', ...override }),
      ).toBeNull()
    }
    for (const code of ['Escape', 'KeyW', 'KeyF', 'Digit0', 'Digit7', 'Numpad4']) {
      expect(resolveWorkspaceShortcut({ ...base, code })).toBeNull()
    }
    // Undo/redo stay with their dedicated handler and never switch workspace.
    expect(
      resolveWorkspaceShortcut({ ...base, code: 'KeyZ', metaKey: true }),
    ).toBeNull()
    expect(
      resolveWorkspaceShortcut({ ...base, code: 'KeyZ', ctrlKey: true, shiftKey: true }),
    ).toBeNull()
    expect(resolveWorkspaceShortcut({ ...base, code: 'Escape' })).toBeNull()
  })

  it('leaves camera Fly W/F to cameraGesture.ts', () => {
    const cameraInput = {
      key: 'w',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      textFocused: false,
      dialogOpen: false,
      activeDrag: false,
      editing: false,
      editorMode: 'object' as const,
      interactionMode: 'fly' as const,
    }
    expect(
      resolveCameraKeyCommand({ ...cameraInput, code: 'KeyW' }),
    ).toEqual({
      kind: 'move',
      code: 'KeyW',
      forward: 1,
      right: 0,
      up: 0,
    })
    expect(
      resolveCameraKeyCommand({ ...cameraInput, code: 'KeyF', key: 'f' }),
    ).toEqual({ kind: 'focus' })
    // Workspace resolver never claims either key, so no preventDefault races.
    expect(resolveWorkspaceShortcut({ ...base, code: 'KeyW' })).toBeNull()
    expect(resolveWorkspaceShortcut({ ...base, code: 'KeyF' })).toBeNull()
  })
})
