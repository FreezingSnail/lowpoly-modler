import { describe, expect, it, vi } from 'vitest'
import {
  guidedCapabilities,
  invalidCapabilities,
  isolatedCapabilities,
  roleFilteredCapabilities,
  standardCapabilities,
} from '../ui/agentAccess'
import {
  ACP_SPECIALIST_ROLES,
  createDesktopAcpSession,
  isAcpSpecialistRole,
  type AcpBinding,
  type AcpEvent,
  type AcpProfilesView,
  type AcpSessionInfo,
  type AgentProfileView,
  type DesktopAcpService,
  type PromptStarted,
} from './desktopAcpClient'

const BINDING: AcpBinding = {
  registrationId: 'registration-1',
  projectGeneration: 1,
}

function profile(overrides: Partial<AgentProfileView> = {}): AgentProfileView {
  return {
    id: 'opencode',
    displayName: 'OpenCode',
    executable: '/opt/opencode',
    args: ['acp'],
    available: true,
    ...overrides,
  }
}

function profileView(overrides: Partial<AcpProfilesView> = {}): AcpProfilesView {
  return {
    workspace: '/app/agent-workspace',
    profiles: [profile()],
    ...overrides,
  }
}

function sessionInfo(overrides: Partial<AcpSessionInfo> = {}): AcpSessionInfo {
  return {
    sessionId: 'session-1',
    profileId: 'opencode',
    displayName: 'OpenCode',
    workspace: '/app/agent-workspace',
    ...overrides,
  }
}

function promptStarted(overrides: Partial<PromptStarted> = {}): PromptStarted {
  return { sessionId: 'session-1', turnId: 'turn-1', ...overrides }
}

function status(
  value: AcpEvent extends infer _T ? 'starting' | 'ready' | 'prompting' | 'cancelling' | 'stopped' | 'failed' : never,
  overrides: Record<string, unknown> = {},
): AcpEvent {
  return {
    type: 'status',
    seq: 1,
    sessionId: 'session-1',
    status: value,
    ...overrides,
  } as AcpEvent
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((next, fail) => {
    resolve = next
    reject = fail
  })
  return { promise, resolve, reject }
}

function setup(options: { profiles?: AcpProfilesView } = {}) {
  const handlers: Array<(event: AcpEvent) => void> = []
  const calls: Array<{ command: string; args: unknown[] }> = []
  const service = {
    profiles: vi.fn(async () => options.profiles ?? profileView()),
    chooseExecutable: vi.fn(async () => profile()),
    subscribe: vi.fn(async (binding: AcpBinding, onEvent: (event: AcpEvent) => void) => {
      calls.push({ command: 'subscribe', args: [binding] })
      handlers.push(onEvent)
      return { ...binding }
    }),
    start: vi.fn(
      async (
        binding: AcpBinding,
        profileId: string,
        workspace: string | undefined,
        consent: boolean,
      ) => {
        calls.push({ command: 'start', args: [binding, profileId, workspace, consent] })
        return sessionInfo()
      },
    ),
    setConfig: vi.fn(async () => {}),
    prompt: vi.fn(async (binding: AcpBinding, sessionId: string, text: string) => {
      calls.push({ command: 'prompt', args: [binding, sessionId, text] })
      return promptStarted()
    }),
    cancel: vi.fn(async (binding: AcpBinding, sessionId: string, turnId: string) => {
      calls.push({ command: 'cancel', args: [binding, sessionId, turnId] })
    }),
    permission: vi.fn(
      async (
        binding: AcpBinding,
        sessionId: string,
        turnId: string | null,
        permissionId: string,
        optionId: string | null,
      ) => {
        calls.push({
          command: 'permission',
          args: [binding, sessionId, turnId, permissionId, optionId],
        })
      },
    ),
    stop: vi.fn(async (binding: AcpBinding, sessionId: string) => {
      calls.push({ command: 'stop', args: [binding, sessionId] })
    }),
  } satisfies DesktopAcpService
  const client = createDesktopAcpSession({ service })
  const emit = (event: AcpEvent, index = handlers.length - 1): void => {
    handlers[index]?.(event)
  }
  return { client, service, emit, handlers, calls }
}

async function ready(
  client: ReturnType<typeof setup>['client'],
  emit: ReturnType<typeof setup>['emit'],
) {
  await client.setBinding(BINDING)
  await client.refreshProfiles()
  client.setConsent(true)
  await client.start()
  emit(status('ready'))
  return client
}

describe('desktop ACP session adapter', () => {
  it('tracks model choices and sends selections for the current session', async () => {
    const { client, service, emit } = setup()
    await ready(client, emit)
    const options = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'a', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] }]
    emit({ type: 'configOptions', seq: 2, sessionId: 'session-1', options })
    expect(client.getState().configOptions).toEqual(options)
    await client.setConfig('model', 'b')
    expect(service.setConfig).toHaveBeenCalledWith(BINDING, 'session-1', 'model', 'b')
    emit({ type: 'configOptions', seq: 3, sessionId: 'other', options: [] })
    expect(client.getState().configOptions).toEqual(options)
  })

  it('retries a generation that races the scene controller once it settles', async () => {
    const { client, service } = setup()
    service.subscribe
      .mockRejectedValueOnce({
        code: 'stale_generation',
        message: 'The project changed; reopen agent settings.',
      })
      .mockResolvedValueOnce({ ...BINDING })
    await client.setBinding(BINDING)
    expect(service.subscribe).toHaveBeenCalledTimes(2)
    expect(client.getState().status).toBe('idle')
    expect(client.getState().error).toBeNull()
  })

  it('subscribes once per registration and ignores a stale channel', async () => {
    const { client, service, emit, handlers } = setup()
    await client.setBinding(BINDING)
    await client.setBinding(BINDING)
    expect(service.subscribe).toHaveBeenCalledTimes(1)

    await client.refreshProfiles()
    expect(client.getState().workspace).toBe('/app/agent-workspace')
    client.setConsent(true)
    await client.start()
    expect(service.start).toHaveBeenLastCalledWith(
      BINDING,
      'opencode',
      '/app/agent-workspace',
      true,
    )
    expect(client.getState().session?.sessionId).toBe('session-1')

    const old = handlers[0]
    await client.setBinding({ ...BINDING, projectGeneration: 2 })
    expect(service.subscribe).toHaveBeenCalledTimes(2)
    expect(service.stop).toHaveBeenCalledWith(BINDING, 'session-1')
    expect(client.getState().session).toBeNull()

    old({
      type: 'message',
      seq: 1,
      sessionId: 'session-1',
      turnId: 'turn-1',
      role: 'agent',
      text: 'late',
    })
    emit({
      type: 'message',
      seq: 2,
      sessionId: 'session-1',
      turnId: 'turn-1',
      role: 'agent',
      text: 'stale session',
    })
    expect(client.getState().transcript).toHaveLength(0)
  })

  it('buffers start and prompt events until their typed result arrives', async () => {
    const { client, service, emit } = setup()
    const started = deferred<AcpSessionInfo>()
    service.start.mockImplementationOnce(async () => started.promise)
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    client.setConsent(true)

    const starting = client.start()
    emit(status('starting'))
    emit(status('ready'))
    expect(client.getState().status).toBe('starting')
    started.resolve(sessionInfo())
    await starting
    expect(client.getState().status).toBe('ready')
    expect(client.getState().session?.sessionId).toBe('session-1')

    const prompted = deferred<PromptStarted>()
    service.prompt.mockImplementationOnce(async () => prompted.promise)
    const pending = client.prompt('Hello')
    emit({
      type: 'message',
      seq: 2,
      sessionId: 'session-1',
      turnId: 'turn-1',
      role: 'agent',
      text: 'Hel',
    })
    emit({
      type: 'message',
      seq: 3,
      sessionId: 'session-1',
      turnId: 'turn-1',
      role: 'agent',
      text: 'lo',
    })
    prompted.resolve(promptStarted())
    await pending
    expect(client.getState().turnId).toBe('turn-1')
    expect(
      client.getState().transcript.map((entry) => [entry.role, entry.text]),
    ).toEqual([
      ['user', 'Hello'],
      ['agent', 'Hello'],
    ])
  })

  it('merges streamed replies, tool status and exact permission IDs', async () => {
    const { client, service, emit } = setup()
    await ready(client, emit)
    await client.prompt('Hello')

    emit({
      type: 'message',
      seq: 2,
      sessionId: 'session-1',
      turnId: 'turn-1',
      messageId: 'msg-1',
      role: 'agent',
      text: 'Hel',
    })
    emit({
      type: 'message',
      seq: 3,
      sessionId: 'session-1',
      turnId: 'turn-1',
      messageId: 'msg-1',
      role: 'agent',
      text: 'lo',
    })
    emit({
      type: 'toolCall',
      seq: 4,
      sessionId: 'session-1',
      turnId: 'turn-1',
      toolCall: {
        toolCallId: 'tool-1',
        title: 'Echo input',
        kind: 'read',
        status: 'pending',
      },
    })
    emit({
      type: 'toolCall',
      seq: 5,
      sessionId: 'session-1',
      turnId: 'turn-1',
      toolCall: {
        toolCallId: 'tool-1',
        title: 'Echo input',
        kind: 'read',
        status: 'completed',
      },
    })
    emit({
      type: 'permission',
      seq: 6,
      sessionId: 'session-1',
      turnId: 'turn-1',
      permissionId: 'permission-1',
      toolCallId: 'tool-1',
      title: 'Echo input',
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allowOnce' },
        { optionId: 'reject-once', name: 'Reject once', kind: 'rejectOnce' },
      ],
    })

    expect(client.getState().transcript.at(-1)?.text).toBe('Hello')
    expect(client.getState().tools).toEqual([
      {
        toolCallId: 'tool-1',
        title: 'Echo input',
        kind: 'read',
        status: 'completed',
      },
    ])
    expect(client.getState().pendingPermission?.permissionId).toBe('permission-1')
    expect(
      client.getState().pendingPermission?.options.map((option) => option.optionId),
    ).toEqual(['allow-once', 'reject-once'])

    const first = client.permission('allow-once')
    const duplicate = client.permission('reject-once')
    await Promise.all([first, duplicate])
    expect(service.permission).toHaveBeenCalledTimes(1)
    expect(service.permission).toHaveBeenCalledWith(
      BINDING,
      'session-1',
      'turn-1',
      'permission-1',
      'allow-once',
    )
    expect(client.getState().pendingPermission).toBeNull()
  })

  it('keeps partial replies on cancel and clears the pending permission', async () => {
    const { client, service, emit } = setup()
    await ready(client, emit)
    await client.prompt('Hello')
    emit({
      type: 'message',
      seq: 2,
      sessionId: 'session-1',
      turnId: 'turn-1',
      role: 'agent',
      text: 'Partial',
    })
    emit({
      type: 'permission',
      seq: 3,
      sessionId: 'session-1',
      turnId: 'turn-1',
      permissionId: 'permission-1',
      toolCallId: 'tool-1',
      title: 'Echo input',
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allowOnce' }],
    })
    await client.cancel()
    expect(service.cancel).toHaveBeenCalledWith(BINDING, 'session-1', 'turn-1')
    expect(client.getState().status).toBe('cancelling')
    expect(client.getState().pendingPermission).toBeNull()
    expect(
      client.getState().transcript.find((entry) => entry.role === 'agent')?.text,
    ).toBe('Partial')

    emit({
      type: 'turnEnded',
      seq: 4,
      sessionId: 'session-1',
      turnId: 'turn-1',
      stopReason: 'cancelled',
    })
    expect(client.getState().status).toBe('ready')
    expect(client.getState().turnId).toBeNull()
  })

  it('ignores a stale turn and ends the child on stop', async () => {
    const { client, service, emit } = setup()
    await ready(client, emit)
    await client.prompt('Hello')
    emit({
      type: 'message',
      seq: 2,
      sessionId: 'session-1',
      turnId: 'turn-old',
      role: 'agent',
      text: 'stale',
    })
    expect(client.getState().transcript.some((entry) => entry.text === 'stale')).toBe(
      false,
    )

    await client.stop()
    expect(service.stop).toHaveBeenCalledWith(BINDING, 'session-1')
    expect(client.getState().status).toBe('stopped')
    expect(client.getState().session).toBeNull()
    emit({
      type: 'message',
      seq: 3,
      sessionId: 'session-1',
      turnId: 'turn-1',
      role: 'agent',
      text: 'after stop',
    })
    expect(
      client.getState().transcript.some((entry) => entry.text === 'after stop'),
    ).toBe(false)
  })

  it('surfaces errors and deliberately restarts with clean display state', async () => {
    const { client, service, emit } = setup()
    await ready(client, emit)
    await client.prompt('Hello')
    emit({
      type: 'error',
      seq: 2,
      sessionId: 'session-1',
      turnId: 'turn-1',
      error: { code: 'agent_exited', message: 'OpenCode exited during the prompt.' },
    })
    emit(status('failed', { seq: 3, turnId: 'turn-1', error: { code: 'agent_exited', message: 'OpenCode exited during the prompt.' } }))
    expect(client.getState().status).toBe('failed')
    expect(client.getState().error).toContain('agent_exited')

    await client.start()
    expect(service.start).toHaveBeenCalledTimes(2)
    expect(client.getState().status).toBe('starting')
    expect(client.getState().error).toBeNull()
    expect(client.getState().transcript).toHaveLength(0)
  })

  it('requires explicit consent before starting an agent', async () => {
    const { client, service } = setup()
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    await client.start()
    expect(service.start).not.toHaveBeenCalled()
    expect(client.getState().status).toBe('idle')
    expect(client.getState().error).toContain('Confirm that this agent')

    client.setConsent(true)
    expect(client.getState().consent).toBe(true)
    await client.start()
    expect(service.start).toHaveBeenCalledTimes(1)
  })

  it('loads capability summaries across profiles without changing session behavior', async () => {
    const guided = guidedCapabilities('compact')
    const { client, service, emit } = setup({
      profiles: profileView({
        specialist: {
          mode: 'staged-single-context',
          roleConfigured: false,
          activeRole: 'blockout',
          stage: 'blockout',
          revision: 7,
          findings: [],
          cancelled: false,
          resumeAvailable: false,
        },
        capabilities: guided,
      }),
    })
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    expect(client.getState().capabilities).toEqual(guided)
    expect(client.getState().specialist?.mode).toBe('staged-single-context')
    client.setConsent(true)
    await client.start()
    expect(service.start).toHaveBeenCalledTimes(1)
    emit(status('ready'))
    expect(client.getState().capabilities?.mode).toBe('staged-single-context')

    const role = roleFilteredCapabilities('compact', 'reviewer')
    service.profiles.mockResolvedValueOnce(profileView({ capabilities: role }))
    await client.refreshProfiles()
    expect(client.getState().capabilities).toEqual(role)
    expect(client.getState().capabilities?.readOnly).toBe(true)

    service.profiles.mockResolvedValueOnce(profileView({ capabilities: standardCapabilities('compact') }))
    await client.refreshProfiles()
    expect(client.getState().capabilities?.mode).toBe('standard')
  })

  it('refuses a single-session launch for isolated host-orchestrated capabilities', async () => {
    const isolated = isolatedCapabilities('compact')
    const { client, service } = setup({
      profiles: profileView({ capabilities: isolated }),
    })
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    expect(client.getState().capabilities).toEqual(isolated)
    client.setConsent(true)
    await client.start()
    expect(service.start).not.toHaveBeenCalled()
    expect(client.getState().status).toBe('idle')
    expect(client.getState().error).toContain('specialist_orchestration_required')
    expect(client.getState().error).toContain('will not launch')
    expect(client.getState().error).not.toContain('/app/')
  })

  it('fails closed before launch for invalid config or unconsented guided capabilities', async () => {
    const invalid = invalidCapabilities(
      'compact',
      'invalid_specialist_config',
      'The trusted specialist configuration is missing, invalid or contains unsupported fields.',
    )
    const { client, service } = setup({
      profiles: profileView({ capabilities: invalid }),
    })
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    client.setConsent(true)
    await client.start()
    expect(service.start).not.toHaveBeenCalled()
    expect(client.getState().error).toContain('invalid_specialist_config')
    expect(client.getState().error).not.toContain('specialist-config.json')

    const guidedSetup = setup({
      profiles: profileView({ capabilities: guidedCapabilities('compact') }),
    })
    await guidedSetup.client.setBinding(BINDING)
    await guidedSetup.client.refreshProfiles()
    await guidedSetup.client.start()
    expect(guidedSetup.service.start).not.toHaveBeenCalled()
    expect(guidedSetup.client.getState().error).toContain('Confirm that this agent')
    expect(guidedSetup.client.getState().capabilities?.mode).toBe(
      'staged-single-context',
    )
  })

  it('clears consent when the project generation or harness changes', async () => {
    const { client, service } = setup({
      profiles: profileView({
        profiles: [
          profile(),
          profile({ id: 'other', displayName: 'Other harness' }),
        ],
      }),
    })
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    client.setConsent(true)
    await client.setBinding({ ...BINDING, projectGeneration: 2 })
    expect(client.getState().consent).toBe(false)

    client.setConsent(true)
    client.selectProfile('other')
    expect(client.getState().consent).toBe(false)

    client.setConsent(true)
    service.profiles.mockResolvedValueOnce(profileView({ profiles: [profile()] }))
    service.chooseExecutable.mockResolvedValueOnce(profile())
    await client.chooseExecutable()
    expect(client.getState().consent).toBe(false)
  })

  it('surfaces guided and role-filtered specialist status updates without accepting role claims', async () => {
    const specialist = {
      mode: 'staged-single-context' as const,
      roleConfigured: false,
      activeRole: 'animation',
      stage: 'animation',
      revision: 10,
      findings: [],
      cancelled: false,
      resumeAvailable: false,
    }
    const { client, service, emit } = setup({
      profiles: profileView({ specialist }),
    })
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    expect(client.getState().specialist).toEqual(specialist)
    client.setConsent(true)
    service.start.mockResolvedValueOnce(
      sessionInfo({ specialist: { ...specialist, revision: 11 } }),
    )
    await client.start()
    expect(client.getState().specialist?.revision).toBe(11)
    emit({ ...status('ready'), specialist } as AcpEvent)

    await client.prompt('Animate the indicator')
    emit({
      type: 'specialist',
      seq: 2,
      sessionId: 'session-1',
      turnId: 'turn-1',
      specialist: {
        ...specialist,
        stage: 'reviewer',
        findings: [
          {
            code: 'sampled-pose',
            severity: 'warning',
            ownerRole: 'geometry',
            affectedIds: ['part-window'],
          },
        ],
      },
    })
    expect(client.getState().specialist?.stage).toBe('reviewer')
    expect(client.getState().specialist?.roleConfigured).toBe(false)
    expect(client.getState().specialist?.findings[0].ownerRole).toBe('geometry')

    // A stale-session event cannot mutate the visible specialist status.
    emit({
      type: 'specialist',
      seq: 3,
      sessionId: 'other-session',
      specialist: { ...specialist, role: 'director', roleConfigured: true },
    })
    expect(client.getState().specialist?.roleConfigured).toBe(false)

    await client.cancel()
    expect(client.getState().specialist).toEqual({
      ...specialist,
      stage: 'reviewer',
      findings: [
        {
          code: 'sampled-pose',
          severity: 'warning',
          ownerRole: 'geometry',
          affectedIds: ['part-window'],
        },
      ],
    })
    emit({
      type: 'specialist',
      seq: 4,
      sessionId: 'session-1',
      turnId: 'turn-1',
      specialist: {
        ...specialist,
        stage: 'reviewer',
        cancelled: true,
        resumeAvailable: true,
      },
    })
    expect(client.getState().specialist?.cancelled).toBe(true)
    expect(client.getState().specialist?.resumeAvailable).toBe(true)
  })

  it('surfaces the optional cinematographer role, camera-only capabilities and camera finding routing', async () => {
    expect(ACP_SPECIALIST_ROLES).toContain('cinematographer')
    expect(isAcpSpecialistRole('cinematographer')).toBe(true)
    expect(isAcpSpecialistRole('camera')).toBe(false)
    const cameraCapabilities = roleFilteredCapabilities(
      'compact',
      'cinematographer',
    )
    expect(cameraCapabilities.role).toBe('cinematographer')
    expect(cameraCapabilities.roleConfigured).toBe(true)
    expect(cameraCapabilities.readOnly).toBe(false)
    expect(cameraCapabilities.enforcement).toBe('role-enforced')
    expect(cameraCapabilities.writerOwnership).toBe('one-delegated-writer')
    expect(cameraCapabilities.advertisedTools).toContain('apply_edits')
    expect(cameraCapabilities.advertisedTools).toContain('render_preview')
    expect(cameraCapabilities.advertisedTools).not.toContain('export_scene')
    expect(cameraCapabilities.advertisedTools).not.toContain('style_parts')
    expect(cameraCapabilities.absentRoles).toContain('animation')
    expect(cameraCapabilities.absentRoles).not.toContain('cinematographer')
    const row = cameraCapabilities.capabilityMatrix.find(
      (entry) => entry.role === 'cinematographer',
    )
    expect(row).toMatchObject({
      readOnly: false,
      authoring: true,
      exportAuthorized: false,
      allowedCommandCount: 7,
    })
    expect(cameraCapabilities.capabilityMatrix).toHaveLength(8)

    const specialist = {
      mode: 'role-filtered' as const,
      role: 'cinematographer' as const,
      roleConfigured: true,
      activeRole: 'cinematographer' as const,
      stage: 'cinematographer' as const,
      revision: 10,
      findings: [],
      cancelled: false,
      resumeAvailable: false,
    }
    const { client, service, emit } = setup({
      profiles: profileView({
        specialist,
        capabilities: cameraCapabilities,
      }),
    })
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    expect(client.getState().capabilities).toEqual(cameraCapabilities)
    expect(client.getState().specialist).toEqual(specialist)
    client.setConsent(true)
    service.start.mockResolvedValueOnce(sessionInfo({ specialist }))
    await client.start()
    emit(status('ready'))
    expect(client.getState().specialist).toEqual(specialist)
    emit({
      type: 'specialist',
      seq: 2,
      sessionId: 'session-1',
      specialist: {
        ...specialist,
        stage: 'reviewer',
        revision: 11,
        findings: [
          {
            code: 'subject-out-of-frame',
            severity: 'warning',
            ownerRole: 'cinematographer',
            affectedIds: ['part-window'],
          },
        ],
      },
    })
    const updated = client.getState().specialist
    expect(updated?.role).toBe('cinematographer')
    expect(updated?.stage).toBe('reviewer')
    expect(updated?.revision).toBe(11)
    expect(updated?.findings[0].ownerRole).toBe('cinematographer')
  })

  it('surfaces the optional sequence-director role with planning-only capabilities and no raw edits', async () => {
    expect(ACP_SPECIALIST_ROLES).toContain('sequence-director')
    expect(isAcpSpecialistRole('sequence-director')).toBe(true)
    expect(isAcpSpecialistRole('sequence')).toBe(false)
    const sequenceCapabilities = roleFilteredCapabilities(
      'compact',
      'sequence-director',
    )
    expect(sequenceCapabilities.role).toBe('sequence-director')
    expect(sequenceCapabilities.roleConfigured).toBe(true)
    expect(sequenceCapabilities.readOnly).toBe(true)
    expect(sequenceCapabilities.enforcement).toBe('role-enforced')
    expect(sequenceCapabilities.writerOwnership).toBe('no-authoring-writer')
    expect(sequenceCapabilities.advertisedTools).toContain('inspect_scene')
    expect(sequenceCapabilities.advertisedTools).toContain('render_preview')
    expect(sequenceCapabilities.advertisedTools).toContain('review_model')
    expect(sequenceCapabilities.advertisedTools).not.toContain('apply_edits')
    expect(sequenceCapabilities.advertisedTools).not.toContain('export_scene')
    expect(sequenceCapabilities.advertisedTools).not.toContain('save_project')
    expect(sequenceCapabilities.absentRoles).toContain('animation')
    expect(sequenceCapabilities.absentRoles).not.toContain('sequence-director')
    const row = sequenceCapabilities.capabilityMatrix.find(
      (entry) => entry.role === 'sequence-director',
    )
    expect(row).toMatchObject({
      readOnly: true,
      authoring: false,
      exportAuthorized: false,
      allowedCommandCount: 0,
    })
    expect(row?.roleGuidance).toBe(
      'Sequence-director: planning and review only; inspect, render and review to coordinate narrative timing; no raw edit batches, authoring commands, save, export or file operations.',
    )
    expect(sequenceCapabilities.capabilityMatrix).toHaveLength(8)

    const specialist = {
      mode: 'role-filtered' as const,
      role: 'sequence-director' as const,
      roleConfigured: true,
      activeRole: 'sequence-director' as const,
      stage: 'sequence-director' as const,
      revision: 10,
      findings: [],
      cancelled: false,
      resumeAvailable: false,
    }
    const { client, service, emit } = setup({
      profiles: profileView({
        specialist,
        capabilities: sequenceCapabilities,
      }),
    })
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    expect(client.getState().capabilities).toEqual(sequenceCapabilities)
    expect(client.getState().specialist).toEqual(specialist)
    client.setConsent(true)
    service.start.mockResolvedValueOnce(sessionInfo({ specialist }))
    await client.start()
    emit(status('ready'))
    expect(client.getState().specialist).toEqual(specialist)
    emit({
      type: 'specialist',
      seq: 2,
      sessionId: 'session-1',
      specialist: {
        ...specialist,
        stage: 'reviewer',
        revision: 11,
        findings: [
          {
            code: 'delayed-awakening',
            severity: 'warning',
            ownerRole: 'sequence-director',
            affectedIds: ['clip-escort'],
          },
        ],
      },
    })
    const updated = client.getState().specialist
    expect(updated?.role).toBe('sequence-director')
    expect(updated?.stage).toBe('reviewer')
    expect(updated?.revision).toBe(11)
    expect(updated?.findings[0].ownerRole).toBe('sequence-director')
  })

  it('disposes by stopping the active child and ignores later updates', async () => {
    const { client, service, emit } = setup()
    await ready(client, emit)
    const active = client.getState()

    client.dispose()
    expect(service.stop).toHaveBeenCalledWith(BINDING, 'session-1')

    client.setConsent(false)
    expect(client.getState()).toBe(active)
  })

  it('does not adopt events after a failed launch', async () => {
    const { client, service, emit } = setup()
    service.start.mockRejectedValueOnce({
      code: 'missing_executable',
      message: 'OpenCode was not found.',
    })
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    client.setConsent(true)
    await client.start()
    expect(client.getState().status).toBe('failed')
    expect(client.getState().error).toContain('missing_executable')
    emit({
      type: 'message',
      seq: 1,
      sessionId: 'session-1',
      turnId: 'turn-1',
      role: 'agent',
      text: 'late',
    })
    expect(client.getState().transcript).toHaveLength(0)
  })

  it('refreshes an unavailable profile after an explicit executable choice', async () => {
    const unavailable = profile({
      available: false,
      problem: '/opt/opencode is not executable.',
    })
    const { client, service } = setup({
      profiles: profileView({ profiles: [unavailable] }),
    })
    await client.setBinding(BINDING)
    await client.refreshProfiles()
    expect(client.getState().profiles[0].available).toBe(false)

    service.profiles.mockResolvedValueOnce(profileView({ profiles: [profile()] }))
    await client.chooseExecutable()
    expect(service.chooseExecutable).toHaveBeenCalledWith('opencode')
    expect(client.getState().profiles[0].available).toBe(true)
  })
})
