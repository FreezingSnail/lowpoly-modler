import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { DesktopSceneClientState } from '../scripting/desktopSceneClient'
import {
  argsForProfile,
  capabilitiesForProfile,
  catalogIdentities,
  catalogIdentityFor,
  createAgentAccessController,
  guidedCapabilities,
  invalidCapabilities,
  isolatedCapabilities,
  normalizeCapabilities,
  normalizeMcpSetup,
  openCodeConfig,
  profileFromArgs,
  roleFilteredCapabilities,
  serializeOpenCodeConfig,
  setupFields,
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
    return options.capabilitiesValue ?? standardCapabilities('compact')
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
  it('shows the compact 22-tool standard default and absent specialist roles', async () => {
    const { controller } = setup()
    await controller.refreshSetup()
    const state = controller.getState()
    expect(state.capabilities).toEqual(standardCapabilities('compact'))
    const markup = view(state)
    expect(markup).toContain('data-agent-access-capabilities')
    expect(markup).toContain('data-capability-profile="compact"')
    expect(markup).toContain('data-capability-mode="standard"')
    expect(markup).toContain('data-capability-configuration="unconfigured"')
    expect(markup).toContain('data-capability-enforcement="none"')
    expect(markup).toContain('data-capability-review="false"')
    expect(markup).toContain('data-capability-writer="single-native-grant"')
    expect(markup).toContain('Compact (22-tool catalog; in-app ACP selects compact explicitly)')
    expect(markup).toContain('Standard (unconfigured default)')
    expect(markup).toContain('Advertised tools (22)')
    expect(markup).toContain('inspect_scene')
    expect(markup).toContain('absent roles: director, blockout, geometry, surface, animation, cinematographer, sequence-director, reviewer')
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
    expect(state.capabilities.baseToolCount).toBe(22)
    expect(state.capabilities.reviewAvailable).toBe(true)
    expect(state.capabilities.enforcement).toBe('guidance-only')
    expect(state.capabilities.writerOwnership).toBe('single-native-grant')
    expect(state.capabilities.advertisedTools).toHaveLength(26)
    const markup = view(state)
    expect(markup).toContain('data-capability-profile="compact"')
    expect(markup).toContain('Compact (22-tool catalog; in-app ACP selects compact explicitly)')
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

  it('shows the optional cinematographer role with camera-only grants and no export', async () => {
    const { controller } = setup({
      capabilitiesValue: roleFilteredCapabilities('compact', 'cinematographer'),
    })
    await controller.refreshSetup()
    const capabilities = controller.getState().capabilities
    expect(capabilities.mode).toBe('role-filtered')
    expect(capabilities.role).toBe('cinematographer')
    expect(capabilities.roleConfigured).toBe(true)
    expect(capabilities.readOnly).toBe(false)
    expect(capabilities.enforcement).toBe('role-enforced')
    expect(capabilities.writerOwnership).toBe('one-delegated-writer')
    expect(capabilities.reviewAvailable).toBe(true)
    expect(capabilities.advertisedTools).toContain('apply_edits')
    expect(capabilities.advertisedTools).toContain('render_preview')
    expect(capabilities.advertisedTools).not.toContain('export_scene')
    expect(capabilities.advertisedTools).not.toContain('save_project')
    expect(capabilities.absentRoles).toContain('animation')
    expect(capabilities.absentRoles).not.toContain('cinematographer')
    expect(capabilities.capabilityMatrix).toHaveLength(8)
    const row = capabilities.capabilityMatrix.find(
      (entry) => entry.role === 'cinematographer',
    )
    expect(row).toMatchObject({
      readOnly: false,
      authoring: true,
      exportAuthorized: false,
      allowedCommandCount: 7,
    })
    const markup = view(controller.getState())
    expect(markup).toContain('data-capability-role="cinematographer"')
    expect(markup).toContain('Role-filtered specialist (cinematographer)')
    expect(markup).toContain('Active role: cinematographer')
    expect(markup).toContain('data-agent-access-role="cinematographer"')
    expect(markup).toContain('data-role-export-authorized="false"')
    expect(markup).toContain('sequence-director or reviewer')
    // Disabling/omitting the role still shows the standard default catalog.
    const standard = setup({ capabilitiesValue: standardCapabilities('full') })
    await standard.controller.refreshSetup()
    expect(standard.controller.getState().capabilities.mode).toBe('standard')
    expect(standard.controller.getState().capabilities.advertisedTools).toHaveLength(14)
    expect(standard.controller.getState().capabilities.role).toBeUndefined()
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

describe('external startup catalog full and compact examples', () => {
  it('offers explicit full and compact examples with aligned config, manual fields, copy and identity', async () => {
    const executable =
      '/Applications/Modler Space "Final"/Contents/MacOS/modler-mcp'
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {})
    const { controller } = setup({
      clipboard: { writeText },
      setupValue: {
        status: 'ready',
        executable,
        args: ['--profile', 'full'],
        development: false,
      },
      capabilitiesValue: standardCapabilities('full'),
    })
    await controller.refreshSetup()
    const initial = controller.getState()
    expect(initial.selectedProfile).toBe('full')
    expect(initial.setup.status).toBe('ready')
    if (initial.setup.status !== 'ready') {
      throw new Error('expected ready setup')
    }
    expect(initial.setup.command.args).toEqual(['--profile', 'full'])
    expect(initial.capabilities.catalogProfile).toBe('full')
    expect(initial.capabilities.baseToolCount).toBe(14)
    expect(initial.capabilities.catalogFingerprint).toBe(
      catalogIdentityFor('full').catalogFingerprint,
    )
    const fullMarkup = view(initial)
    expect(fullMarkup).toContain('data-agent-access-profile-select="full"')
    expect(fullMarkup).toContain('data-agent-access-profile-select="compact"')
    expect(fullMarkup).toContain('aria-pressed="true"')
    expect(fullMarkup).toContain('data-startup-profile="full"')
    expect(fullMarkup).toContain('data-startup-tool-count="14"')
    expect(fullMarkup).toContain(
      `data-startup-catalog-fingerprint="${catalogIdentityFor('full').catalogFingerprint}"`,
    )
    expect(fullMarkup).toContain('explicit --profile full')
    expect(fullMarkup.toLowerCase()).not.toContain('toon')

    controller.selectProfile('compact')
    const compact = controller.getState()
    expect(compact.selectedProfile).toBe('compact')
    expect(compact.setup.status).toBe('ready')
    if (compact.setup.status !== 'ready') {
      throw new Error('expected ready compact setup')
    }
    expect(compact.setup.command.executable).toBe(executable)
    expect(compact.setup.command.args).toEqual(['--profile', 'compact'])
    expect(compact.capabilities.catalogProfile).toBe('compact')
    expect(compact.capabilities.baseToolCount).toBe(22)
    expect(compact.capabilities.advertisedTools).toHaveLength(22)
    expect(compact.capabilities.catalogFingerprint).toBe(
      catalogIdentityFor('compact').catalogFingerprint,
    )

    const config = serializeOpenCodeConfig(compact.setup.command)
    const parsed = JSON.parse(config) as {
      mcp: { servers: Record<string, { command: string[] }> }
    }
    expect(parsed.mcp.servers.lowpoly_modler.command).toEqual([
      executable,
      '--profile',
      'compact',
    ])
    const fields = setupFields(compact.setup.command)
    const commandField = fields.find(
      (field) => field.label === 'Command (JSON array)',
    )
    expect(commandField?.value).toBe(
      JSON.stringify(parsed.mcp.servers.lowpoly_modler.command),
    )
    const profileField = fields.find(
      (field) => field.label === 'Catalog profile',
    )
    expect(profileField?.value).toContain('compact')
    expect(
      fields.find((field) => field.label === 'Diagnostic catalog identity')
        ?.value,
    ).toBe(
      `catalogProfile=compact, baseTools=22, catalogFingerprint=${catalogIdentityFor('compact').catalogFingerprint}`,
    )
    expect(
      fields.find((field) => field.label === 'Diagnostic check')?.value,
    ).toContain('--catalog-profile compact')

    const compactMarkup = view(compact)
    expect(compactMarkup).toContain('data-startup-profile="compact"')
    expect(compactMarkup).toContain('data-startup-tool-count="22"')
    expect(compactMarkup).toContain('explicit --profile compact')
    expect(compactMarkup).toContain('data-config-profile="compact"')
    expect(compactMarkup).toContain('data-capability-profile="compact"')
    expect(compactMarkup).toContain('data-capability-catalog-fingerprint=')
    expect(compactMarkup).toContain(
      'npm run mcp:verify -- --config opencode.json --catalog-profile compact',
    )
    expect(compactMarkup).toContain('catalog-fingerprint')
    expect(compactMarkup).toContain('catalog-profile')
    expect(compactMarkup).toContain('loaded lazily')
    expect(compactMarkup).toContain('unconfigured compact catalog example')
    expect(compactMarkup).not.toContain('unconfigured full catalog example')
    expect(compactMarkup.toLowerCase()).not.toContain('toon')

    await controller.copySetup()
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText.mock.calls[0][0]).toBe(config)
    expect(controller.getState().copied).toBe(true)

    controller.selectProfile('full')
    const backToFull = controller.getState()
    expect(backToFull.setup.status).toBe('ready')
    if (backToFull.setup.status !== 'ready') {
      throw new Error('expected ready full setup')
    }
    expect(backToFull.setup.command.args).toEqual(['--profile', 'full'])
    expect(backToFull.capabilities.catalogProfile).toBe('full')
    expect(backToFull.capabilities.baseToolCount).toBe(14)
    expect(backToFull.copied).toBe(false)
  })

  it('handles paths with spaces, quotes and backslashes across compact copy and manual fields', async () => {
    const executable = '/Users/example/Lowpoly "Modler" Space\\Final/modler-mcp'
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {})
    const { controller } = setup({
      clipboard: { writeText },
      setupValue: {
        status: 'ready',
        executable,
        args: [],
        development: false,
      },
    })
    await controller.refreshSetup()
    controller.selectProfile('compact')
    const state = controller.getState()
    const ready = state.setup
    if (ready.status !== 'ready') {
      throw new Error('expected ready setup')
    }
    const json = serializeOpenCodeConfig(ready.command)
    const parsed = JSON.parse(json) as {
      mcp: { servers: Record<string, { command: string[] }> }
    }
    expect(parsed.mcp.servers.lowpoly_modler.command).toEqual([
      executable,
      '--profile',
      'compact',
    ])
    expect(json).toContain('Space\\\\Final')
    const manual = setupFields(ready.command).find(
      (field) => field.label === 'Command (JSON array)',
    )
    expect(JSON.parse(manual?.value ?? '[]')).toEqual(
      parsed.mcp.servers.lowpoly_modler.command,
    )
    await controller.copySetup()
    expect(writeText).toHaveBeenCalledWith(json)
  })

  it('reports clipboard unavailable for the selected compact example without claiming success', async () => {
    const { controller } = setup({ clipboard: null })
    await controller.refreshSetup()
    controller.selectProfile('compact')
    await controller.copySetup()
    const state = controller.getState()
    expect(state.copied).toBe(false)
    expect(state.error).toContain('Clipboard is unavailable')
    expect(state.setup.status).toBe('ready')
    if (state.setup.status === 'ready') {
      expect(state.setup.command.args).toEqual(['--profile', 'compact'])
    }
    const markup = view(state)
    expect(markup).not.toContain('Setup copied to the clipboard.')
    expect(markup).toContain('data-agent-access-error="action"')
  })

  it('preserves an unavailable missing-helper state and does not invent a setup command', async () => {
    const { controller } = setup({
      setupValue: {
        status: 'unavailable',
        code: 'mcp-sidecar-missing',
        message: 'The bundled MCP helper was not found next to the app executable.',
        development: true,
      },
    })
    await controller.refreshSetup()
    controller.selectProfile('compact')
    const state = controller.getState()
    expect(state.selectedProfile).toBe('compact')
    expect(state.setup.status).toBe('unavailable')
    expect(state.capabilities.catalogProfile).toBe('compact')
    expect(state.capabilities.baseToolCount).toBe(22)
    const markup = view(state)
    expect(markup).toContain('data-agent-access-unavailable')
    expect(markup).toContain('development build has no staged MCP helper')
    expect(markup).not.toContain('data-agent-access-config')
    expect(markup).not.toContain('data-agent-access-copy')
  })

  it('shows role configuration alongside the selected catalog without leaking config paths or credentials', async () => {
    const { controller } = setup({
      capabilitiesValue: roleFilteredCapabilities('compact', 'animation'),
    })
    await controller.refreshSetup()
    controller.selectProfile('full')
    const fullRole = controller.getState()
    expect(fullRole.capabilities.mode).toBe('role-filtered')
    expect(fullRole.capabilities.role).toBe('animation')
    expect(fullRole.capabilities.roleConfigured).toBe(true)
    expect(fullRole.capabilities.enforcement).toBe('role-enforced')
    expect(fullRole.capabilities.writerOwnership).toBe('one-delegated-writer')
    expect(fullRole.capabilities.catalogProfile).toBe('full')
    expect(fullRole.capabilities.baseToolCount).toBe(14)
    expect(fullRole.capabilities.advertisedTools).toHaveLength(18)
    const fullMarkup = view(fullRole)
    expect(fullMarkup).toContain('data-agent-access-role-config')
    expect(fullMarkup).toContain('trusted role animation is configured')
    expect(fullMarkup).toContain('--specialist-config')
    expect(fullMarkup).not.toContain('specialist-config.json')
    expect(fullMarkup).not.toContain('/Users/')
    expect(fullMarkup).not.toContain('credentials:')

    controller.selectProfile('compact')
    const compactRole = controller.getState()
    expect(compactRole.capabilities.catalogProfile).toBe('compact')
    expect(compactRole.capabilities.mode).toBe('role-filtered')
    expect(compactRole.capabilities.role).toBe('animation')
    expect(compactRole.capabilities.writerOwnership).toBe('one-delegated-writer')
    expect(compactRole.capabilities.advertisedTools).not.toContain('style_parts')
    expect(compactRole.capabilities.advertisedTools).toContain(
      'specialist_review',
    )
    const compactMarkup = view(compactRole)
    expect(compactMarkup).toContain('trusted role animation is configured')
    expect(compactMarkup).not.toContain('/Users/')
  })

  it('preserves existing specialist flags when switching examples and refreshes on reconnect', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {})
    const harness = setup({
      clipboard: { writeText },
      setupValue: {
        status: 'ready',
        executable: '/Applications/First Space.app/Contents/MacOS/modler-mcp',
        args: [
          '--specialist-config',
          '/trusted/My Role Config.json',
          '--flag with space',
        ],
        development: false,
      },
      capabilitiesValue: roleFilteredCapabilities('compact', 'animation'),
    })
    await harness.controller.refreshSetup()
    harness.controller.selectProfile('compact')
    let state = harness.controller.getState()
    if (state.setup.status !== 'ready') {
      throw new Error('expected ready')
    }
    expect(state.setup.command.args).toEqual([
      '--specialist-config',
      '/trusted/My Role Config.json',
      '--flag with space',
      '--profile',
      'compact',
    ])
    expect(view(state)).toContain(
      'preserves the existing specialist configuration flags',
    )
    expect(view(state)).toContain('selected compact catalog example')
    expect(view(state)).not.toContain('unconfigured full catalog example')
    await harness.controller.copySetup()
    const copied = JSON.parse(writeText.mock.calls[0][0] as string) as {
      mcp: { servers: Record<string, { command: string[] }> }
    }
    expect(copied.mcp.servers.lowpoly_modler.command).toEqual([
      '/Applications/First Space.app/Contents/MacOS/modler-mcp',
      '--specialist-config',
      '/trusted/My Role Config.json',
      '--flag with space',
      '--profile',
      'compact',
    ])

    // Refresh/reconnect reads the new helper path and keeps the user's
    // explicit compact selection aligned across command, copy and identity.
    harness.loadSetup.mockResolvedValueOnce({
      status: 'ready',
      executable: '/Applications/Moved Space.app/Contents/MacOS/modler-mcp',
      args: [],
      development: false,
    })
    await harness.controller.refreshSetup()
    state = harness.controller.getState()
    expect(state.selectedProfile).toBe('compact')
    if (state.setup.status !== 'ready') {
      throw new Error('expected ready after refresh')
    }
    expect(state.setup.command.executable).toBe(
      '/Applications/Moved Space.app/Contents/MacOS/modler-mcp',
    )
    expect(state.setup.command.args).toEqual(['--profile', 'compact'])
    expect(state.capabilities.catalogProfile).toBe('compact')
    expect(state.capabilities.role).toBe('animation')
    expect(state.capabilities.advertisedTools).not.toContain('style_parts')
    expect(view(state)).toContain('Moved Space.app')

    harness.loadSetup.mockResolvedValueOnce({
      status: 'unavailable',
      code: 'mcp-sidecar-missing',
      message: 'helper disappeared',
      development: false,
    })
    await harness.controller.refreshSetup()
    state = harness.controller.getState()
    expect(state.setup.status).toBe('unavailable')
    expect(view(state)).not.toContain('data-agent-access-config')

    harness.loadSetup.mockResolvedValueOnce({
      status: 'ready',
      executable: '/Applications/Returned Space.app/Contents/MacOS/modler-mcp',
      args: [],
      development: false,
    })
    await harness.controller.refreshSetup()
    state = harness.controller.getState()
    expect(state.selectedProfile).toBe('compact')
    if (state.setup.status !== 'ready') {
      throw new Error('expected ready after reconnect')
    }
    expect(state.setup.command.args).toEqual(['--profile', 'compact'])
  })

  it('derives profile args, preserves flags and transforms capability summaries safely', () => {
    expect(profileFromArgs([])).toBe('compact')
    expect(profileFromArgs(['--specialist-config', '--profile'])).toBe('compact')
    expect(profileFromArgs(['--profile', 'compact'])).toBe('compact')
    expect(profileFromArgs(['--profile=full'])).toBe('full')
    expect(
      argsForProfile(
        [
          '--profile=compact',
          '--specialist-config',
          'path with space/role.json',
          '--profile',
          'full',
          '--flag',
        ],
        'full',
      ),
    ).toEqual([
      '--specialist-config',
      'path with space/role.json',
      '--flag',
      '--profile',
      'full',
    ])
    expect(
      argsForProfile(
        ['--specialist-config=/trusted/guided config.json'],
        'compact',
      ),
    ).toEqual([
      '--specialist-config=/trusted/guided config.json',
      '--profile',
      'compact',
    ])

    expect(catalogIdentities()).toHaveLength(2)
    const full = standardCapabilities('full')
    const compact = capabilitiesForProfile(full, 'compact')
    expect(compact.catalogProfile).toBe('compact')
    expect(compact.baseToolCount).toBe(22)
    expect(compact.advertisedTools).toHaveLength(22)
    expect(compact.catalogFingerprint).toBe(
      catalogIdentityFor('compact').catalogFingerprint,
    )
    expect(capabilitiesForProfile(compact, 'full')).toEqual(full)

    const guidedFull = capabilitiesForProfile(
      guidedCapabilities('compact'),
      'full',
    )
    expect(guidedFull.mode).toBe('staged-single-context')
    expect(guidedFull.enforcement).toBe('guidance-only')
    expect(guidedFull.advertisedTools).toHaveLength(14 + 4)
    const guidedCompact = capabilitiesForProfile(guidedFull, 'compact')
    expect(guidedCompact.advertisedTools).toHaveLength(22 + 4)

    const isolated = capabilitiesForProfile(
      isolatedCapabilities('compact'),
      'full',
    )
    expect(isolated.mode).toBe('isolated-specialists')
    expect(isolated.requiresHostOrchestration).toBe(true)
    expect(isolated.advertisedTools).toEqual([])
    expect(isolated.catalogProfile).toBe('full')

    const invalid = capabilitiesForProfile(
      invalidCapabilities('compact', 'invalid_specialist_config', 'bad config'),
      'full',
    )
    expect(invalid.configuration).toBe('invalid')
    expect(invalid.advertisedTools).toEqual([])
    expect(invalid.configError?.code).toBe('invalid_specialist_config')
    expect(invalid.catalogProfile).toBe('full')

    const normalized = normalizeCapabilities(
      {
        ...standardCapabilities('compact'),
        catalogFingerprint: catalogIdentityFor('compact').catalogFingerprint,
        catalogIdentities: catalogIdentities(),
      },
      'full',
    )
    expect(normalized.catalogProfile).toBe('compact')
    expect(normalized.catalogIdentities).toEqual(catalogIdentities())
  })
})
