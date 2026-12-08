import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type {
  DesktopSceneClientState,
  SceneApprovalDecision,
} from '../scripting/desktopSceneClient'
import {
  createAgentAccessController,
  normalizeMcpSetup,
  openCodeConfig,
  serializeOpenCodeConfig,
  shortId,
  visiblePending,
  type AgentAccessSnapshot,
  type SceneAccessClient,
} from './agentAccess'
import {
  AgentAccessPanelView,
  type AgentAccessPanelViewProps,
} from './AgentAccessPanel'

function sceneState(
  overrides: Partial<DesktopSceneClientState> = {},
): DesktopSceneClientState {
  return {
    status: 'ready',
    registrationId: 'registration-abcdef123456',
    projectGeneration: 3,
    projectName: 'Forest cabin',
    pending: [],
    activeGrant: null,
    error: null,
    ...overrides,
  }
}

function pending(
  attachmentId: string,
  clientName = 'modler-mcp',
  expiresAt = 10_000,
) {
  return { attachmentId, clientName, expiresAt }
}

function setup(options: {
  state?: DesktopSceneClientState
  setupValue?: unknown
  setupError?: unknown
  clipboard?: { writeText: (text: string) => Promise<void> } | null
  now?: () => number
  approval?: (
    attachmentId: string,
    decision: SceneApprovalDecision,
  ) => Promise<unknown>
  revoke?: (grantId: string) => Promise<unknown>
} = {}) {
  let state = options.state ?? sceneState()
  const listeners = new Set<(next: DesktopSceneClientState) => void>()
  const approval =
    options.approval ??
    (async (attachmentId: string) => {
      state = sceneState({
        pending: state.pending.filter(
          (attachment) => attachment.attachmentId !== attachmentId,
        ),
      })
      emit()
      return {}
    })
  const revoke =
    options.revoke ??
    (async () => {
      state = sceneState({ activeGrant: null })
      emit()
      return {}
    })
  const approvalSpy = vi.fn(approval)
  const revokeSpy = vi.fn(revoke)
  const client: SceneAccessClient = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    approval: approvalSpy as SceneAccessClient['approval'],
    revoke: revokeSpy as SceneAccessClient['revoke'],
  }
  function emit(): void {
    for (const listener of listeners) {
      listener(state)
    }
  }
  const loadSetup = vi.fn(async () => {
    if (options.setupError !== undefined) {
      throw options.setupError
    }
    return (
      options.setupValue ?? {
        status: 'ready',
        executable: '/Applications/Modler Space "Final"/Contents/MacOS/modler-mcp',
        args: [],
        development: false,
      }
    )
  })
  const controller = createAgentAccessController({
    client,
    loadSetup,
    clipboard: options.clipboard ?? null,
    now: options.now ?? (() => 1_000),
  })
  return {
    controller,
    client,
    approvalSpy,
    revokeSpy,
    loadSetup,
    emit,
    setState(next: DesktopSceneClientState) {
      state = next
      emit()
    },
  }
}

function view(
  snapshot: AgentAccessSnapshot,
  overrides: Partial<AgentAccessPanelViewProps> = {},
): string {
  return renderToStaticMarkup(
    createElement(AgentAccessPanelView, {
      snapshot,
      onAllow: () => {},
      onDeny: () => {},
      onDisconnect: () => {},
      onCopy: () => {},
      ...overrides,
    }),
  )
}

describe('openCode setup', () => {
  it('serializes the actual executable as one argv element with spaces and escapes', () => {
    const command = normalizeMcpSetup({
      status: 'ready',
      executable: '/Applications/Modler Space "Final"/Contents/MacOS/modler-mcp',
      args: ['--flag with space', 'back\\slash'],
      development: false,
    })
    expect(command.status).toBe('ready')
    if (command.status !== 'ready') {
      throw new Error('expected ready setup')
    }

    const json = serializeOpenCodeConfig(command)
    const parsed = JSON.parse(json) as {
      mcp: {
        servers: Record<
          string,
          { type: string; command: string[]; codemode: boolean }
        >
      }
    }
    expect(parsed.mcp.servers.lowpoly_modler).toEqual({
      type: 'local',
      command: [
        '/Applications/Modler Space "Final"/Contents/MacOS/modler-mcp',
        '--flag with space',
        'back\\slash',
      ],
      codemode: false,
    })
    expect(json).toContain('modler-mcp')
    expect(json).not.toContain('cmd /c')
    expect(openCodeConfig(command).$schema).toBe(
      'https://opencode.ai/config.json',
    )
  })

  it('rejects an unexpected packaged command shape with a readable recovery', async () => {
    const { controller } = setup({ setupValue: { status: 'weird' } })
    await controller.refreshSetup()
    const state = controller.getState()
    expect(state.setup.status).toBe('unavailable')
    if (state.setup.status !== 'unavailable') {
      throw new Error('expected unavailable setup')
    }
    expect(state.setup.command.code).toBe('mcp-setup-incompatible')
    const markup = view(state)
    expect(markup).toContain('Reinstall')
  })

  it('shows development and installed recovery text for an unavailable helper', async () => {
    const { controller } = setup({
      setupValue: {
        status: 'unavailable',
        code: 'mcp-sidecar-missing',
        message: 'helper not found',
        development: false,
      },
    })
    await controller.refreshSetup()
    expect(view(controller.getState())).toContain(
      'Reinstall the app from a fresh build',
    )
  })
})

describe('project access panel state', () => {
  it('has no automatic approval and renders one copyable setup for a disconnected project', async () => {
    const { controller, approvalSpy } = setup()
    await controller.refreshSetup()
    const markup = view(controller.getState())
    expect(approvalSpy).not.toHaveBeenCalled()
    expect(markup).toContain('data-agent-access-config')
    expect(markup).toContain('Copy setup')
    expect(markup).toContain('inspect_scene')
    expect(markup).toContain('Manual setup fields')
    expect(markup).toContain('If you move the app, copy this setup again')
    expect(markup).not.toContain('pairing')
    expect(markup).not.toContain('Loopback URL')
    expect(markup).not.toContain('<input')
  })

  it('keeps setup collapsed by default while copy and pending requests stay reachable', async () => {
    const { controller } = setup({
      state: sceneState({ pending: [pending('attachment-aaa111')] }),
    })
    await controller.refreshSetup()
    const markup = view(controller.getState())
    const disclosure =
      markup.match(/<details[^>]*data-agent-access-setup-details[^>]*>/)?.[0] ??
      ''
    expect(disclosure).not.toContain('open')
    expect(markup).toContain('data-agent-access-copy')
    expect(markup).toContain('data-agent-access-pending')
    expect(markup).toContain('Configuration JSON')
    expect(markup).toContain('Manual setup fields')
    expect(markup).toContain('data-agent-access-config')
  })

  it('copies the serialized setup exactly and reports a clipboard failure without success', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {})
    const { controller } = setup({ clipboard: { writeText } })
    await controller.refreshSetup()
    await controller.copySetup()
    expect(writeText).toHaveBeenCalledTimes(1)
    const copied = writeText.mock.calls[0][0] as string
    expect(JSON.parse(copied).mcp.servers.lowpoly_modler.type).toBe('local')
    expect(controller.getState().copied).toBe(true)

    const failing = setup({
      clipboard: {
        writeText: async () => {
          throw new Error('denied')
        },
      },
    })
    await failing.controller.refreshSetup()
    await failing.controller.copySetup()
    expect(failing.controller.getState().copied).toBe(false)
    expect(failing.controller.getState().error).toBe('denied')
    expect(view(failing.controller.getState())).not.toContain(
      'Setup copied to the clipboard.',
    )

    const absent = setup({ clipboard: null })
    await absent.controller.refreshSetup()
    await absent.controller.copySetup()
    expect(absent.controller.getState().copied).toBe(false)
    expect(absent.controller.getState().error).toContain(
      'Clipboard is unavailable',
    )
  })

  it('shows two competing pending clients with exact ids and native keyboard buttons', () => {
    const snapshot: AgentAccessSnapshot = {
      scene: sceneState({
        pending: [pending('attachment-aaa111'), pending('attachment-bbb222', 'other-host')],
      }),
      setup: { status: 'loading' },
      deciding: [],
      disconnecting: false,
      copied: false,
      error: null,
      now: 1_000,
    }
    const markup = view(snapshot)
    expect(markup).toContain('data-attachment-id="attachment-aaa111"')
    expect(markup).toContain('data-attachment-id="attachment-bbb222"')
    expect(markup).toContain(shortId('attachment-aaa111'))
    expect(markup).toContain(shortId('attachment-bbb222'))
    expect(markup).toContain('other-host')
    expect(markup).toContain('generation 3')
    expect(markup).toContain('window 123456')
    // Native buttons are keyboard-focusable and activate with Enter/Space.
    expect(markup).toContain('<button type="button" data-agent-access-allow="">Allow</button>')
    expect(markup).toContain('<button type="button" data-agent-access-deny="">Deny</button>')
    expect(markup).not.toContain('data-agent-access-grant')
  })

  it('denies only the selected attachment and leaves the other pending request', async () => {
    const initial = sceneState({
      pending: [
        pending('attachment-aaa111'),
        pending('attachment-bbb222', 'other-host'),
      ],
    })
    const { controller, approvalSpy } = setup({ state: initial })
    await controller.deny('attachment-aaa111')
    expect(approvalSpy).toHaveBeenCalledWith('attachment-aaa111', 'deny')
    const state = controller.getState()
    expect(state.scene.pending.map((item) => item.attachmentId)).toEqual([
      'attachment-bbb222',
    ])
    expect(view(state)).toContain('data-attachment-id="attachment-bbb222"')
    expect(view(state)).not.toContain('data-attachment-id="attachment-aaa111"')
  })

  it('disables both decision buttons while one decision completes', async () => {
    let resolve!: () => void
    const approvalDone = new Promise<void>((done) => {
      resolve = done
    })
    const { controller } = setup({
      state: sceneState({ pending: [pending('attachment-aaa111')] }),
      approval: async () => {
        await approvalDone
        return {}
      },
    })
    const running = controller.approve('attachment-aaa111')
    expect(controller.getState().deciding).toEqual(['attachment-aaa111'])
    expect(view(controller.getState())).toContain(
      '<button type="button" data-agent-access-allow="" disabled="">Allow</button>',
    )
    expect(view(controller.getState())).toContain('Finishing this decision')
    resolve()
    await running
    expect(controller.getState().deciding).toEqual([])
  })

  it('removes an expired request without touching local UI state', () => {
    const snapshot: AgentAccessSnapshot = {
      scene: sceneState({
        pending: [pending('attachment-expired', 'modler-mcp', 1_000)],
      }),
      setup: { status: 'loading' },
      deciding: [],
      disconnecting: false,
      copied: false,
      error: null,
      now: 1_000,
    }
    expect(visiblePending(snapshot.scene.pending, snapshot.now)).toHaveLength(0)
    const markup = view(snapshot)
    expect(markup).not.toContain('data-agent-access-pending')
    expect(markup).not.toContain('data-agent-access-allow')
    expect(markup).toContain('data-agent-access-status="disconnected"')
  })

  it('shows the connected grant, exposed project and disconnects by grant id', async () => {
    const grant = {
      grantId: 'grant-xyz789',
      attachmentId: 'attachment-aaa111',
      clientName: 'modler-mcp',
      projectGeneration: 3,
    }
    const { controller, revokeSpy } = setup({
      state: sceneState({ activeGrant: grant }),
    })
    const connected = view(controller.getState())
    expect(connected).toContain('data-agent-access-status="connected"')
    expect(connected).toContain('Forest cabin')
    expect(connected).toContain('Session xyz789')
    expect(connected).not.toContain('data-agent-access-config')

    await controller.disconnect('grant-xyz789')
    expect(revokeSpy).toHaveBeenCalledWith('grant-xyz789')
    expect(controller.getState().scene.activeGrant).toBeNull()
    expect(view(controller.getState())).toContain(
      'data-agent-access-status="disconnected"',
    )
  })

  it('updates to disconnected when the project is replaced or access is revoked', () => {
    const { controller, setState } = setup({
      state: sceneState({
        activeGrant: {
          grantId: 'grant-old',
          attachmentId: 'attachment-old',
          clientName: 'modler-mcp',
          projectGeneration: 3,
        },
      }),
    })
    setState(
      sceneState({
        projectGeneration: 4,
        projectName: 'Replacement project',
        activeGrant: null,
      }),
    )
    const snapshot = controller.getState()
    expect(snapshot.scene.activeGrant).toBeNull()
    expect(snapshot.scene.projectGeneration).toBe(4)
    const markup = view(snapshot)
    expect(markup).toContain('data-agent-access-status="disconnected"')
    expect(markup).toContain('Replacement project')
  })
})
