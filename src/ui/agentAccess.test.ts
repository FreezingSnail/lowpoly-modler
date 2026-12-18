import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { DesktopSceneClientState } from '../scripting/desktopSceneClient'
import {
  createAgentAccessController,
  guidedCapabilities,
  invalidCapabilities,
  isolatedCapabilities,
  normalizeCapabilities,
  normalizeMcpSetup,
  openCodeConfig,
  roleFilteredCapabilities,
  serializeOpenCodeConfig,
  standardCapabilities,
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
    activeGrant: null,
    error: null,
    ...overrides,
  }
}

function setup(options: {
  state?: DesktopSceneClientState
  setupValue?: unknown
  setupError?: unknown
  capabilitiesValue?: unknown
  capabilitiesError?: unknown
  clipboard?: { writeText: (text: string) => Promise<void> } | null
  revoke?: (grantId: string) => Promise<unknown>
} = {}) {
  let state = options.state ?? sceneState()
  const listeners = new Set<(next: DesktopSceneClientState) => void>()
  const revoke =
    options.revoke ??
    (async () => {
      state = sceneState({ activeGrant: null })
      emit()
      return {}
    })
  const revokeSpy = vi.fn(revoke)
  const client: SceneAccessClient = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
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
  const loadCapabilities = vi.fn(async () => {
    if (options.capabilitiesError !== undefined) {
      throw options.capabilitiesError
    }
    return options.capabilitiesValue ?? standardCapabilities('full')
  })
  const controller = createAgentAccessController({
    client,
    loadSetup,
    loadCapabilities,
    clipboard: options.clipboard ?? null,
  })
  return {
    controller,
    client,
    revokeSpy,
    loadSetup,
    loadCapabilities,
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
  it('renders one copyable setup for a disconnected project', async () => {
    const { controller } = setup()
    await controller.refreshSetup()
    const markup = view(controller.getState())
    expect(markup).toContain('data-agent-access-config')
    expect(markup).toContain('Copy setup')
    expect(markup).toContain('inspect_scene')
    expect(markup).toContain('Manual setup fields')
    expect(markup).toContain('If you move the app, copy this setup again')
    expect(markup).not.toContain('pairing')
    expect(markup).not.toContain('Loopback URL')
    expect(markup).not.toContain('<input')
  })

  it('keeps setup collapsed by default and the copy button reachable', async () => {
    const { controller } = setup()
    await controller.refreshSetup()
    const markup = view(controller.getState())
    const disclosure =
      markup.match(/<details[^>]*data-agent-access-setup-details[^>]*>/)?.[0] ??
      ''
    expect(disclosure).not.toContain('open')
    expect(markup).toContain('data-agent-access-copy')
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

describe('helper capabilities and specialist setup guidance', () => {
  it('shows the full 13-tool standard default and absent specialist roles', async () => {
    const { controller } = setup()
    await controller.refreshSetup()
    const state = controller.getState()
    expect(state.capabilities).toEqual(standardCapabilities('full'))
    const markup = view(state)
    expect(markup).toContain('data-agent-access-capabilities')
    expect(markup).toContain('data-capability-profile="full"')
    expect(markup).toContain('data-capability-mode="standard"')
    expect(markup).toContain('data-capability-configuration="unconfigured"')
    expect(markup).toContain('data-capability-enforcement="none"')
    expect(markup).toContain('data-capability-review="false"')
    expect(markup).toContain('data-capability-writer="single-native-grant"')
    expect(markup).toContain('Full (13-tool default catalog)')
    expect(markup).toContain('Standard (unconfigured default)')
    expect(markup).toContain('Advertised tools (13)')
    expect(markup).toContain('inspect_scene')
    expect(markup).toContain('absent roles: director, blockout, geometry, surface, animation, reviewer')
    expect(markup).toContain('data-agent-access-guided-startup')
    expect(markup).toContain('--specialist-config')
    expect(markup).toContain('data-agent-access-role-startup')
    expect(markup).toContain('data-agent-access-isolated-explanation')
    expect(markup).toContain('host orchestration required')
  })

  it('shows compact guided single-context capabilities and guidance-only enforcement', async () => {
    const { controller } = setup({
      capabilitiesValue: guidedCapabilities('compact'),
    })
    await controller.refreshSetup()
    const state = controller.getState()
    expect(state.capabilities.catalogProfile).toBe('compact')
    expect(state.capabilities.baseToolCount).toBe(21)
    expect(state.capabilities.reviewAvailable).toBe(true)
    expect(state.capabilities.enforcement).toBe('guidance-only')
    expect(state.capabilities.writerOwnership).toBe('single-native-grant')
    expect(state.capabilities.advertisedTools).toHaveLength(25)
    const markup = view(state)
    expect(markup).toContain('data-capability-profile="compact"')
    expect(markup).toContain('Compact (21-tool catalog; in-app ACP selects compact explicitly)')
    expect(markup).toContain('data-capability-mode="staged-single-context"')
    expect(markup).toContain('data-capability-enforcement="guidance-only"')
    expect(markup).toContain('data-capability-review="true"')
    expect(markup).toContain('specialist_review')
    expect(markup).toContain('role-filtered contexts are absent')
    expect(markup).toContain('never')
  })

  it('shows restricted role enforcement, writer ownership and narrowed tools', async () => {
    const { controller } = setup({
      capabilitiesValue: roleFilteredCapabilities('compact', 'animation'),
    })
    await controller.refreshSetup()
    const capabilities = controller.getState().capabilities
    expect(capabilities.mode).toBe('role-filtered')
    expect(capabilities.role).toBe('animation')
    expect(capabilities.roleConfigured).toBe(true)
    expect(capabilities.enforcement).toBe('role-enforced')
    expect(capabilities.writerOwnership).toBe('one-delegated-writer')
    expect(capabilities.reviewAvailable).toBe(true)
    expect(capabilities.advertisedTools).toContain('specialist_review')
    expect(capabilities.advertisedTools).not.toContain('style_parts')
    expect(capabilities.absentRoles).toContain('geometry')
    expect(capabilities.absentRoles).not.toContain('animation')
    const markup = view(controller.getState())
    expect(markup).toContain('data-capability-mode="role-filtered"')
    expect(markup).toContain('data-capability-role="animation"')
    expect(markup).toContain('Role-filtered specialist (animation)')
    expect(markup).toContain('data-capability-writer="one-delegated-writer"')
    expect(markup).toContain('Active role: animation')
    expect(markup).toContain('data-agent-access-role="animation"')
    expect(markup).toContain('data-role-export-authorized="true"')
  })

  it('shows isolated-capable configuration as host orchestrated and refuses a single launch', async () => {
    const { controller } = setup({
      capabilitiesValue: isolatedCapabilities('compact'),
    })
    await controller.refreshSetup()
    const capabilities = controller.getState().capabilities
    expect(capabilities.mode).toBe('isolated-specialists')
    expect(capabilities.enforcement).toBe('host-orchestrated')
    expect(capabilities.reviewAvailable).toBe(true)
    expect(capabilities.writerOwnership).toBe('host-coordinated-one-writer')
    expect(capabilities.requiresHostOrchestration).toBe(true)
    expect(capabilities.singleSessionLaunchable).toBe(false)
    expect(capabilities.advertisedTools).toEqual([])
    const markup = view(controller.getState())
    expect(markup).toContain('data-capability-mode="isolated-specialists"')
    expect(markup).toContain('data-capability-host-orchestration="true"')
    expect(markup).toContain('data-capability-launchable="false"')
    expect(markup).toContain('Isolated specialists (mode C; host orchestrated)')
    expect(markup).toContain('none — no single session is launched')
    expect(markup).toContain('not a single MCP configuration or single session launch')
    expect(markup).toContain('host-coordinated-one-writer')
  })

  it('shows invalid config as a safe fail-closed error without leaking paths or credentials', async () => {
    const { controller } = setup({
      capabilitiesValue: invalidCapabilities(
        'full',
        'invalid_specialist_config',
        'The trusted specialist configuration is missing, invalid or contains unsupported fields.',
      ),
    })
    await controller.refreshSetup()
    const markup = view(controller.getState())
    expect(markup).toContain('data-capability-configuration="invalid"')
    expect(markup).toContain('data-agent-access-config-error')
    expect(markup).toContain('invalid_specialist_config')
    expect(markup).toContain('data-capability-launchable="false"')
    expect(markup).not.toContain('credentials')
    expect(markup).not.toContain('specialist-config.json')
    expect(markup).not.toContain('/Users/')
    expect(markup).not.toContain('token=')
  })

  it('normalizes unexpected capability payloads to the standard fallback and ignores a failed capability read', async () => {
    expect(normalizeCapabilities({ status: 'weird' }, 'compact')).toEqual(
      standardCapabilities('compact'),
    )
    const { controller } = setup({
      capabilitiesError: new Error('unavailable'),
      setupValue: {
        status: 'ready',
        executable: '/opt/modler-mcp',
        args: ['--profile', 'compact'],
        development: false,
      },
    })
    await controller.refreshSetup()
    expect(controller.getState().capabilities).toEqual(
      standardCapabilities('compact'),
    )
    expect(controller.getState().setup.status).toBe('ready')
  })
})
