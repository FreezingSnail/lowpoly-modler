/**
 * Renderer half of the Tauri ACP host.
 *
 * Rust remains authoritative for the child process, turn and permission state
 * (`.1`). This adapter owns only display state: profiles, ordered events,
 * streamed transcript chunks, tool rows and the one pending permission card.
 * Every event is checked against the current session and turn so a late event
 * from a replaced project or an ended turn cannot mutate the visible panel.
 */

import { Channel, invoke as tauriInvoke } from '@tauri-apps/api/core'

export type AcpStatus =
  | 'starting'
  | 'ready'
  | 'prompting'
  | 'cancelling'
  | 'stopped'
  | 'failed'

export type AcpPanelStatus = 'idle' | AcpStatus

export type MessageRole = 'agent' | 'thought' | 'user'

export interface AgentProfileView {
  id: string
  displayName: string
  executable: string
  args: string[]
  available: boolean
  problem?: string
}

export type AcpCapabilityMode =
  | 'standard'
  | 'staged-single-context'
  | 'role-filtered'
  | 'isolated-specialists'

export type AcpCapabilityConfiguration = 'unconfigured' | 'configured' | 'invalid'

export type AcpCapabilityEnforcement =
  | 'none'
  | 'guidance-only'
  | 'role-enforced'
  | 'host-orchestrated'

export type AcpWriterOwnership =
  | 'single-native-grant'
  | 'one-delegated-writer'
  | 'no-authoring-writer'
  | 'host-coordinated-one-writer'

export interface AcpCapabilityRole {
  role: string
  readOnly: boolean
  authoring: boolean
  exportAuthorized: boolean
  allowedTools: string[]
  allowedCommandCount: number
  authoringPaths: string[]
  roleGuidance: string
}

export interface AcpCapabilityError {
  code: string
  message: string
}

/** Bounded static setup/session capability summary; never contains paths or secrets. */
export interface AcpCapabilitySummary {
  catalogProfile: 'full' | 'compact'
  baseToolCount: number
  advertisedTools: string[]
  specialistTools: string[]
  mode: AcpCapabilityMode
  configuration: AcpCapabilityConfiguration
  role?: string
  roleConfigured: boolean
  readOnly: boolean
  enforcement: AcpCapabilityEnforcement
  reviewAvailable: boolean
  writerOwnership: AcpWriterOwnership
  requiresHostOrchestration: boolean
  singleSessionLaunchable: boolean
  absentRoles: string[]
  configError?: AcpCapabilityError
  capabilityMatrix: AcpCapabilityRole[]
}

export interface AcpProfilesView {
  workspace: string
  profiles: AgentProfileView[]
  specialist?: AcpSpecialistStatus
  capabilities?: AcpCapabilitySummary
}

export interface AcpSessionInfo {
  sessionId: string
  profileId: string
  displayName: string
  workspace: string
  specialist?: AcpSpecialistStatus
}

export interface PromptStarted {
  sessionId: string
  turnId: string
}

export interface AcpSnapshot {
  registrationId: string
  projectGeneration: number
  specialist?: AcpSpecialistStatus
}

export const ACP_SPECIALIST_ROLES = [
  'director',
  'blockout',
  'geometry',
  'surface',
  'animation',
  'cinematographer',
  'sequence-director',
  'reviewer',
] as const

export type AcpSpecialistRole = (typeof ACP_SPECIALIST_ROLES)[number]

export function isAcpSpecialistRole(value: unknown): value is AcpSpecialistRole {
  return (
    typeof value === 'string' &&
    (ACP_SPECIALIST_ROLES as readonly string[]).includes(value)
  )
}

export interface AcpReviewFinding {
  code: string
  severity: 'info' | 'warning' | 'blocking'
  ownerRole?: string
  affectedIds: string[]
}

export type AcpSpecialistMode =
  | 'staged-single-context'
  | 'role-filtered'
  | 'isolated-specialists'

export interface AcpSpecialistStatus {
  mode: AcpSpecialistMode
  role?: string
  roleConfigured: boolean
  activeRole?: string
  stage?: string
  revision?: number
  findings: AcpReviewFinding[]
  cancelled: boolean
  resumeAvailable: boolean
}

export interface AcpBinding {
  registrationId: string
  projectGeneration: number
}

export interface AcpToolCall {
  toolCallId: string
  title: string
  kind?: string
  status?: string
}

export interface AcpPermissionOption {
  optionId: string
  name: string
  kind: string
}

export interface ProtocolError {
  code: string
  message: string
}

export interface AcpConfigOption {
  id: string
  name: string
  category?: string
  type: string
  currentValue: string
  options: Array<{ value: string; name: string } | { name: string; options: Array<{ value: string; name: string }> }>
}

export type AcpEvent =
  | { type: 'configOptions'; seq: number; sessionId: string; options: AcpConfigOption[] }
  | {
      type: 'status'
      seq: number
      sessionId: string
      turnId?: string
      status: AcpStatus
      error?: ProtocolError
      capabilities?: unknown
      specialist?: AcpSpecialistStatus
    }
  | {
      type: 'specialist'
      seq: number
      sessionId: string
      turnId?: string
      specialist: AcpSpecialistStatus
    }
  | {
      type: 'message'
      seq: number
      sessionId: string
      turnId?: string
      messageId?: string
      role: MessageRole
      text: string
    }
  | {
      type: 'turnEnded'
      seq: number
      sessionId: string
      turnId?: string
      stopReason: string
    }
  | {
      type: 'toolCall'
      seq: number
      sessionId: string
      turnId?: string
      toolCall: AcpToolCall
    }
  | {
      type: 'permission'
      seq: number
      sessionId: string
      turnId?: string
      permissionId: string
      toolCallId: string
      title: string
      options: AcpPermissionOption[]
    }
  | {
      type: 'error'
      seq: number
      sessionId: string
      turnId?: string
      error: ProtocolError
    }
  | {
      type: 'diagnostic'
      seq: number
      sessionId: string
      turnId?: string
      lines: string[]
    }

export interface AcpChannel<T> {
  onmessage: ((message: T) => void) | null
}

/** Narrow typed surface of the `.1` Tauri commands. Tests mock this. */
export interface DesktopAcpService {
  profiles(): Promise<AcpProfilesView>
  chooseExecutable(profileId: string): Promise<AgentProfileView | null>
  subscribe(
    binding: AcpBinding,
    onEvent: (event: AcpEvent) => void,
  ): Promise<AcpSnapshot>
  start(
    binding: AcpBinding,
    profileId: string,
    workspace: string | undefined,
    consent: boolean,
  ): Promise<AcpSessionInfo>
  setConfig(binding: AcpBinding, sessionId: string, configId: string, value: string): Promise<void>
  prompt(binding: AcpBinding, sessionId: string, text: string): Promise<PromptStarted>
  cancel(binding: AcpBinding, sessionId: string, turnId: string): Promise<void>
  permission(
    binding: AcpBinding,
    sessionId: string,
    turnId: string | null,
    permissionId: string,
    optionId: string | null,
  ): Promise<void>
  stop(binding: AcpBinding, sessionId: string): Promise<void>
}

export interface AcpTranscriptEntry {
  id: string
  role: MessageRole
  text: string
}

export interface AcpPendingPermission {
  permissionId: string
  toolCallId: string
  title: string
  options: AcpPermissionOption[]
  turnId: string | null
}

export interface DesktopAcpState {
  status: AcpPanelStatus
  binding: AcpBinding | null
  profiles: AgentProfileView[]
  workspace: string
  selectedProfileId: string | null
  session: AcpSessionInfo | null
  turnId: string | null
  transcript: AcpTranscriptEntry[]
  tools: AcpToolCall[]
  pendingPermission: AcpPendingPermission | null
  permissionSubmitting: boolean
  diagnostics: string[]
  error: string | null
  profilesLoading: boolean
  configOptions: AcpConfigOption[]
  configSubmitting: boolean
  specialist: AcpSpecialistStatus | null
  /** Bounded trusted setup capability summary, loaded with profiles. */
  capabilities?: AcpCapabilitySummary | null
  /** Explicit permission for this harness to reach the current project. */
  consent: boolean
}

export interface DesktopAcpSession {
  getState(): DesktopAcpState
  subscribe(listener: (state: DesktopAcpState) => void): () => void
  refreshProfiles(): Promise<void>
  chooseExecutable(profileId?: string): Promise<void>
  selectProfile(profileId: string): void
  setConsent(consent: boolean): void
  setBinding(binding: AcpBinding | null): Promise<void>
  start(profileId?: string): Promise<void>
  setConfig(configId: string, value: string): Promise<void>
  prompt(text: string): Promise<void>
  cancel(): Promise<void>
  permission(optionId: string | null): Promise<void>
  stop(): Promise<void>
  dispose(): void
}

export interface DesktopAcpServiceOptions {
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>
  createChannel?: <T>() => AcpChannel<T>
}

function defaultInvoke(
  command: string,
  args?: Record<string, unknown>,
): Promise<unknown> {
  return tauriInvoke(command, args)
}

function defaultChannel<T>(): AcpChannel<T> {
  return new Channel<T>() as unknown as AcpChannel<T>
}

export function acpErrorMessage(cause: unknown, fallback: string): string {
  if (typeof cause === 'string' && cause.trim().length > 0) {
    return cause
  }
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return cause.message
  }
  if (typeof cause === 'object' && cause !== null) {
    const record = cause as Record<string, unknown>
    const message = record.message
    const code = record.code
    if (typeof message === 'string' && message.trim().length > 0) {
      return typeof code === 'string' && code.length > 0
        ? `${code}: ${message}`
        : message
    }
  }
  return fallback
}

function acpErrorCode(cause: unknown): string | null {
  if (typeof cause === 'object' && cause !== null) {
    const code = (cause as Record<string, unknown>).code
    if (typeof code === 'string') {
      return code
    }
  }
  if (typeof cause === 'string') {
    const match = cause.match(/\b(stale_generation|wrong_registration|not_subscribed)\b/)
    return match?.[1] ?? null
  }
  return null
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
  })
}

export function createDesktopAcpService(
  options: DesktopAcpServiceOptions = {},
): DesktopAcpService {
  const { invoke = defaultInvoke, createChannel = defaultChannel } = options
  return {
    profiles: async () => (await invoke('acp_profiles')) as AcpProfilesView,
    chooseExecutable: async (profileId) =>
      (await invoke('acp_choose_executable', {
        profileId,
      })) as AgentProfileView | null,
    subscribe: async (binding, onEvent) => {
      const channel = createChannel<AcpEvent>()
      channel.onmessage = (event) => onEvent(event)
      return (await invoke('acp_subscribe', {
        registrationId: binding.registrationId,
        projectGeneration: binding.projectGeneration,
        onEvent: channel,
      })) as AcpSnapshot
    },
    start: async (binding, profileId, workspace, consent) =>
      (await invoke('acp_start', {
        registrationId: binding.registrationId,
        projectGeneration: binding.projectGeneration,
        profileId,
        workspace,
        consent,
      })) as AcpSessionInfo,
    setConfig: async (binding, sessionId, configId, value) => {
      await invoke('acp_set_config', { registrationId: binding.registrationId, projectGeneration: binding.projectGeneration, sessionId, configId, value })
    },
    prompt: async (binding, sessionId, text) =>
      (await invoke('acp_prompt', {
        registrationId: binding.registrationId,
        projectGeneration: binding.projectGeneration,
        sessionId,
        text,
      })) as PromptStarted,
    cancel: async (binding, sessionId, turnId) => {
      await invoke('acp_cancel', {
        registrationId: binding.registrationId,
        projectGeneration: binding.projectGeneration,
        sessionId,
        turnId,
      })
    },
    permission: async (binding, sessionId, turnId, permissionId, optionId) => {
      await invoke('acp_permission', {
        registrationId: binding.registrationId,
        projectGeneration: binding.projectGeneration,
        sessionId,
        turnId,
        permissionId,
        optionId,
      })
    },
    stop: async (binding, sessionId) => {
      await invoke('acp_stop', {
        registrationId: binding.registrationId,
        projectGeneration: binding.projectGeneration,
        sessionId,
      })
    },
  }
}

export interface DesktopAcpSessionOptions {
  service: DesktopAcpService
}

const MAX_TRANSCRIPT_ENTRIES = 400
const MAX_BUFFERED_EVENTS = 96

function initialState(): DesktopAcpState {
  return {
    status: 'idle',
    binding: null,
    profiles: [],
    workspace: '',
    selectedProfileId: null,
    session: null,
    turnId: null,
    transcript: [],
    tools: [],
    pendingPermission: null,
    permissionSubmitting: false,
    diagnostics: [],
    error: null,
    profilesLoading: false,
    configOptions: [],
    configSubmitting: false,
    specialist: null,
    capabilities: null,
    consent: false,
  }
}

function sameBinding(left: AcpBinding | null, right: AcpBinding | null): boolean {
  return (
    left !== null &&
    right !== null &&
    left.registrationId === right.registrationId &&
    left.projectGeneration === right.projectGeneration
  )
}

function messageTurnId(event: AcpEvent): string | undefined {
  return 'turnId' in event ? event.turnId : undefined
}

function protocolErrorText(error: ProtocolError | undefined): string | null {
  if (error === undefined) {
    return null
  }
  return `${error.code}: ${error.message}`
}

function boundedPush<T>(items: T[], item: T, limit: number): T[] {
  const next = [...items, item]
  return next.length > limit ? next.slice(next.length - limit) : next
}

/**
 * Create the panel's display controller for one webview.
 *
 * The service is injected so frontend tests can fake the `.1` command
 * contract without a Tauri runtime.
 */
export function createDesktopAcpSession(
  options: DesktopAcpSessionOptions,
): DesktopAcpSession {
  const { service } = options
  const listeners = new Set<(state: DesktopAcpState) => void>()
  let state = initialState()
  let disposed = false
  let bindingEpoch = 0
  let startToken = 0
  let startBuffer: AcpEvent[] = []
  let promptToken = 0
  let promptBuffer: AcpEvent[] = []

  function publish(patch: Partial<DesktopAcpState>): void {
    if (disposed) {
      return
    }
    state = { ...state, ...patch }
    for (const listener of listeners) {
      listener(state)
    }
  }

  function clearSession(patch: Partial<DesktopAcpState> = {}): void {
    startBuffer = []
    promptBuffer = []
    promptToken = 0
    publish({
      session: null,
      configOptions: [],
      configSubmitting: false,
      turnId: null,
      pendingPermission: null,
      permissionSubmitting: false,
      ...patch,
    })
  }

  function appendTranscript(
    role: MessageRole,
    text: string,
    messageId: string | undefined,
  ): AcpTranscriptEntry[] {
    const transcript = state.transcript
    const last = transcript[transcript.length - 1]
    if (
      last !== undefined &&
      last.role === role &&
      (messageId === undefined || last.id === messageId)
    ) {
      const merged = { ...last, text: last.text + text }
      return [...transcript.slice(0, -1), merged]
    }
    return boundedPush(
      transcript,
      {
        id:
          messageId ??
          `${role}-${transcript.length + 1}-${Math.random().toString(36).slice(2, 8)}`,
        role,
        text,
      },
      MAX_TRANSCRIPT_ENTRIES,
    )
  }

  function applyEvent(event: AcpEvent): void {
    if (event.type === 'configOptions') {
      publish({ configOptions: event.options })
      return
    }
    if (event.type === 'diagnostic') {
      publish({
        diagnostics: [...state.diagnostics, ...event.lines].slice(-40),
      })
      return
    }

    if (event.type === 'status') {
      if (event.specialist !== undefined) {
        publish({ specialist: event.specialist })
      }
      if (event.status === 'ready') {
        publish({
          status: 'ready',
          turnId: null,
          pendingPermission: null,
          permissionSubmitting: false,
          error: protocolErrorText(event.error),
        })
        return
      }
      if (event.status === 'stopped') {
        clearSession({
          status: 'stopped',
          error: protocolErrorText(event.error),
        })
        return
      }
      if (event.status === 'failed') {
        publish({
          status: 'failed',
          error: protocolErrorText(event.error) ?? state.error,
          turnId: event.turnId ?? state.turnId,
        })
        return
      }
      publish({
        status: event.status,
        error: protocolErrorText(event.error) ?? state.error,
      })
      return
    }

    if (event.type === 'error') {
      publish({ error: `${event.error.code}: ${event.error.message}` })
      return
    }

    if (event.type === 'specialist') {
      publish({ specialist: event.specialist })
      return
    }

    if (event.type === 'message') {
      publish({
        transcript: appendTranscript(event.role, event.text, event.messageId),
      })
      return
    }

    if (event.type === 'toolCall') {
      const index = state.tools.findIndex(
        (tool) => tool.toolCallId === event.toolCall.toolCallId,
      )
      const tools =
        index === -1
          ? [...state.tools, event.toolCall]
          : state.tools.map((tool, current) =>
              current === index ? { ...tool, ...event.toolCall } : tool,
            )
      publish({ tools })
      return
    }

    if (event.type === 'permission') {
      publish({
        pendingPermission: {
          permissionId: event.permissionId,
          toolCallId: event.toolCallId,
          title: event.title,
          options: event.options.map((option) => ({ ...option })),
          turnId: event.turnId ?? null,
        },
        permissionSubmitting: false,
      })
      return
    }

    if (event.type === 'turnEnded') {
      publish({
        turnId: null,
        pendingPermission: null,
        permissionSubmitting: false,
        status: 'ready',
      })
    }
  }

  function handleEvent(event: AcpEvent, epoch: number): void {
    if (disposed || epoch !== bindingEpoch) {
      return
    }
    if (state.session === null) {
      if (startBuffer.length === 0 && state.status !== 'starting') {
        return
      }
      startBuffer = boundedPush(startBuffer, event, MAX_BUFFERED_EVENTS)
      return
    }
    if (event.sessionId !== state.session.sessionId) {
      return
    }
    const turnId = messageTurnId(event)
    if (turnId !== undefined) {
      if (state.turnId === null) {
        if (promptToken === 0) {
          // A turn-scoped event after the turn ended is stale.
          return
        }
        promptBuffer = boundedPush(promptBuffer, event, MAX_BUFFERED_EVENTS)
        return
      }
      if (turnId !== state.turnId) {
        return
      }
    }
    applyEvent(event)
  }

  async function refreshProfiles(): Promise<void> {
    publish({ profilesLoading: true })
    try {
      const view = await service.profiles()
      if (disposed) {
        return
      }
      const selected =
        state.selectedProfileId !== null &&
        view.profiles.some((profile) => profile.id === state.selectedProfileId)
          ? state.selectedProfileId
          : (view.profiles.find((profile) => profile.available) ?? view.profiles[0])
              ?.id ?? null
      publish({
        profiles: view.profiles,
        workspace: view.workspace,
        selectedProfileId: selected,
        profilesLoading: false,
        specialist: view.specialist ?? null,
        capabilities: view.capabilities ?? null,
        error: null,
      })
    } catch (cause) {
      publish({
        profilesLoading: false,
        error: acpErrorMessage(cause, 'Could not read the local agent profiles.'),
      })
    }
  }

  async function chooseExecutable(profileId?: string): Promise<void> {
    const id = profileId ?? state.selectedProfileId
    if (id === null) {
      return
    }
    try {
      const chosen = await service.chooseExecutable(id)
      if (chosen !== null) {
        publish({ consent: false })
        await refreshProfiles()
      }
    } catch (cause) {
      publish({
        error: acpErrorMessage(cause, 'Could not use that agent executable.'),
      })
    }
  }

  function selectProfile(profileId: string): void {
    if (
      state.profiles.some((profile) => profile.id === profileId) &&
      state.selectedProfileId !== profileId
    ) {
      // Consent is tied to one harness and project generation.
      publish({ selectedProfileId: profileId, consent: false })
    }
  }

  function setConsent(consent: boolean): void {
    if (state.consent !== consent) {
      publish({ consent })
    }
  }

  async function setBinding(binding: AcpBinding | null): Promise<void> {
    if (sameBinding(state.binding, binding)) {
      return
    }
    const previous = state.binding
    const previousSession = state.session
    const epoch = ++bindingEpoch
    startToken += 1
    startBuffer = []
    clearSession({
      status: 'idle',
      binding,
      specialist: null,
      consent: false,
      transcript: [],
      tools: [],
      diagnostics: [],
      error: null,
      turnId: null,
    })
    if (previousSession !== null && previous !== null) {
      void service.stop(previous, previousSession.sessionId).catch(() => {
        // Re-subscribing or window teardown already stopped the old child.
      })
    }
    if (binding === null || disposed) {
      return
    }
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          const snapshot = await service.subscribe(binding, (event) =>
            handleEvent(event, epoch),
          )
          if (disposed || epoch !== bindingEpoch) {
            return
          }
          if (snapshot.specialist !== undefined) {
            publish({ specialist: snapshot.specialist })
          }
          return
        } catch (cause) {
          const retryable = acpErrorCode(cause) === 'stale_generation'
          if (
            !retryable ||
            disposed ||
            epoch !== bindingEpoch ||
            attempt === 4
          ) {
            throw cause
          }
          await delay(50)
          if (disposed || epoch !== bindingEpoch) {
            return
          }
        }
      }
    } catch (cause) {
      if (disposed || epoch !== bindingEpoch) {
        return
      }
      publish({
        status: 'failed',
        error: acpErrorMessage(
          cause,
          'Could not connect this window to the local agent host.',
        ),
      })
    }
  }

  async function start(profileId?: string): Promise<void> {
    const binding = state.binding
    if (binding === null) {
      publish({ error: 'Connect this window to the project before starting an agent.' })
      return
    }
    const id = profileId ?? state.selectedProfileId
    const profile = state.profiles.find((candidate) => candidate.id === id)
    if (profile === undefined) {
      publish({ error: 'Select a local agent harness before starting.' })
      return
    }
    if (!profile.available) {
      publish({
        status: 'failed',
        error:
          profile.problem ??
          `${profile.displayName} is not available. Select its installed executable.`,
      })
      return
    }
    const capabilities = state.capabilities ?? null
    if (capabilities?.configuration === 'invalid') {
      const detail = capabilities.configError
      publish({
        error: detail
          ? `${detail.code}: ${detail.message}`
          : 'The trusted specialist configuration is invalid; no agent session was started.',
      })
      return
    }
    if (capabilities?.requiresHostOrchestration) {
      publish({
        error:
          'specialist_orchestration_required: Isolated specialist workflows are host orchestrated; this ACP session will not launch. Run fresh role-configured contexts from an orchestrating host instead.',
      })
      return
    }
    if (!state.consent) {
      publish({
        error:
          'Confirm that this agent may access the open project before starting.',
      })
      return
    }

    const token = ++startToken
    startBuffer = []
    promptToken = 0
    promptBuffer = []
    publish({
      status: 'starting',
      session: null,
      configOptions: [],
      configSubmitting: false,
      turnId: null,
      transcript: [],
      tools: [],
      pendingPermission: null,
      permissionSubmitting: false,
      diagnostics: [],
      specialist: null,
      error: null,
      selectedProfileId: profile.id,
    })

    try {
      const info = await service.start(
        binding,
        profile.id,
        state.workspace || undefined,
        state.consent,
      )
      if (disposed || token !== startToken || !sameBinding(state.binding, binding)) {
        void service.stop(binding, info.sessionId).catch(() => {
          // The project or window already moved on.
        })
        return
      }
      publish({
        status: 'starting',
        session: info,
        selectedProfileId: info.profileId,
        specialist: info.specialist ?? null,
      })
      const buffered = startBuffer
      startBuffer = []
      for (const event of buffered) {
        if (event.sessionId === info.sessionId) {
          applyBufferedEvent(event)
        }
      }
    } catch (cause) {
      if (disposed || token !== startToken) {
        return
      }
      startBuffer = []
      publish({
        status: 'failed',
        session: null,
        error: acpErrorMessage(cause, 'The local agent could not be started.'),
      })
    }
  }

  function applyBufferedEvent(event: AcpEvent): void {
    const turnId = messageTurnId(event)
    if (turnId !== undefined && state.turnId !== null && turnId !== state.turnId) {
      return
    }
    applyEvent(event)
  }

  async function setConfig(configId: string, value: string): Promise<void> {
    const { binding, session } = state
    if (!binding || !session || state.status !== 'ready' || state.configSubmitting) return
    publish({ configSubmitting: true, error: null })
    try {
      await service.setConfig(binding, session.sessionId, configId, value)
    } catch (cause) {
      if (sameBinding(state.binding, binding) && state.session?.sessionId === session.sessionId)
        publish({ error: acpErrorMessage(cause, 'Could not change the model.') })
    } finally {
      if (sameBinding(state.binding, binding) && state.session?.sessionId === session.sessionId)
        publish({ configSubmitting: false })
    }
  }

  async function prompt(text: string): Promise<void> {
    const binding = state.binding
    const session = state.session
    if (binding === null || session === null) {
      publish({ error: 'Start an agent session before sending a prompt.' })
      return
    }
    if (state.status !== 'ready' || state.configSubmitting) {
      publish({ error: 'Wait for the agent to be ready before sending another prompt.' })
      return
    }
    const trimmed = text.trim()
    if (trimmed.length === 0) {
      publish({ error: 'Enter a prompt before sending.' })
      return
    }

    const token = ++promptToken
    promptBuffer = []
    publish({
      status: 'prompting',
      turnId: null,
      pendingPermission: null,
      permissionSubmitting: false,
      error: null,
      transcript: appendTranscript('user', trimmed, undefined),
    })

    try {
      const started = await service.prompt(binding, session.sessionId, trimmed)
      if (
        disposed ||
        token !== promptToken ||
        !sameBinding(state.binding, binding) ||
        state.session?.sessionId !== session.sessionId
      ) {
        return
      }
      publish({ turnId: started.turnId })
      const buffered = promptBuffer
      promptBuffer = []
      for (const event of buffered) {
        if (event.sessionId === session.sessionId) {
          applyBufferedEvent(event)
        }
      }
    } catch (cause) {
      if (disposed || token !== promptToken) {
        return
      }
      promptBuffer = []
      promptToken = 0
      publish({
        status: 'ready',
        error: acpErrorMessage(cause, 'The prompt was not accepted.'),
      })
    }
  }

  async function cancel(): Promise<void> {
    const binding = state.binding
    const session = state.session
    const turnId = state.turnId
    if (binding === null || session === null || turnId === null) {
      return
    }
    publish({
      status: 'cancelling',
      pendingPermission: null,
      permissionSubmitting: false,
    })
    try {
      await service.cancel(binding, session.sessionId, turnId)
    } catch (cause) {
      publish({
        status: 'prompting',
        error: acpErrorMessage(cause, 'The turn could not be cancelled.'),
      })
    }
  }

  async function permission(optionId: string | null): Promise<void> {
    const binding = state.binding
    const session = state.session
    const pending = state.pendingPermission
    if (
      binding === null ||
      session === null ||
      pending === null ||
      state.permissionSubmitting
    ) {
      return
    }
    const turnId = pending.turnId
    publish({ permissionSubmitting: true, error: null })
    try {
      await service.permission(
        binding,
        session.sessionId,
        turnId,
        pending.permissionId,
        optionId,
      )
      if (
        state.pendingPermission !== null &&
        state.pendingPermission.permissionId === pending.permissionId
      ) {
        publish({ pendingPermission: null, permissionSubmitting: false })
      }
    } catch (cause) {
      publish({
        permissionSubmitting: false,
        error: acpErrorMessage(cause, 'The permission reply could not be applied.'),
      })
    }
  }

  async function stop(): Promise<void> {
    const binding = state.binding
    const session = state.session
    const clearing = {
      status: 'stopped' as const,
      session: null,
      configOptions: [],
      configSubmitting: false,
      turnId: null,
      pendingPermission: null,
      permissionSubmitting: false,
      specialist: null,
      error: null,
    }
    startToken += 1
    promptToken += 1
    if (binding === null || session === null) {
      publish(clearing)
      return
    }
    publish(clearing)
    try {
      await service.stop(binding, session.sessionId)
    } catch (cause) {
      publish({
        error: acpErrorMessage(cause, 'The agent session could not be stopped.'),
      })
    }
  }

  function dispose(): void {
    if (disposed) {
      return
    }
    const binding = state.binding
    const session = state.session
    disposed = true
    bindingEpoch += 1
    listeners.clear()
    if (binding !== null && session !== null) {
      void service.stop(binding, session.sessionId).catch(() => {
        // Window destruction or app exit already owns the child.
      })
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refreshProfiles,
    chooseExecutable,
    selectProfile,
    setConsent,
    setBinding,
    start,
    setConfig,
    prompt,
    cancel,
    permission,
    stop,
    dispose,
  }
}
