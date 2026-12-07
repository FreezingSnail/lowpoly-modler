/**
 * Pure model for the desktop project-access panel.
 *
 * The Rust scene core owns attachments, grants and expiry. This controller
 * only mirrors the current `desktopSceneClient` snapshot, reads the packaged
 * MCP command, and forwards an explicit user decision. It never dispatches
 * scene requests itself.
 */

import type {
  DesktopSceneClient,
  DesktopSceneClientState,
  ScenePendingAttachment,
} from '../scripting/desktopSceneClient'

/** Stable OpenCode server key used by the copyable setup. */
export const OPEN_CODE_SERVER_NAME = 'lowpoly_modler'

export interface McpSetupReady {
  status: 'ready'
  executable: string
  args: string[]
  development: boolean
}

export interface McpSetupUnavailable {
  status: 'unavailable'
  code: string
  message: string
  development: boolean
}

export type McpSetupCommand = McpSetupReady | McpSetupUnavailable

export interface OpenCodeLocalServer {
  type: 'local'
  command: string[]
  codemode: false
}

export interface OpenCodeConfig {
  $schema: string
  mcp: {
    servers: {
      [OPEN_CODE_SERVER_NAME]: OpenCodeLocalServer
    }
  }
}

export interface SetupField {
  label: string
  value: string
}

export interface ClipboardLike {
  writeText(text: string): Promise<void>
}

export type SceneAccessClient = Pick<
  DesktopSceneClient,
  'getState' | 'subscribe' | 'approval' | 'revoke'
>

export type AgentAccessSetup =
  | { status: 'loading' }
  | { status: 'ready'; command: McpSetupReady }
  | { status: 'unavailable'; command: McpSetupUnavailable }
  | { status: 'error'; message: string }

export interface AgentAccessSnapshot {
  scene: DesktopSceneClientState
  setup: AgentAccessSetup
  deciding: string[]
  disconnecting: boolean
  copied: boolean
  error: string | null
  now: number
}

export interface AgentAccessController {
  getState(): AgentAccessSnapshot
  subscribe(listener: (state: AgentAccessSnapshot) => void): () => void
  refreshSetup(): Promise<void>
  approve(attachmentId: string): Promise<void>
  deny(attachmentId: string): Promise<void>
  disconnect(grantId: string): Promise<void>
  copySetup(): Promise<void>
  setNow(value: number): void
  dispose(): void
}

export interface AgentAccessControllerOptions {
  client: SceneAccessClient
  /** Reads the `mcp_setup_command` Tauri command in production. */
  loadSetup?: () => Promise<unknown>
  clipboard?: ClipboardLike | null
  now?: () => number
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function messageOf(cause: unknown, fallback: string): string {
  if (typeof cause === 'string' && cause.trim().length > 0) {
    return cause
  }
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return cause.message
  }
  return fallback
}

/**
 * Accept only the two documented packaged-command shapes. Anything else is a
 * readable incompatibility instead of an optimistic setup string.
 */
export function normalizeMcpSetup(value: unknown): McpSetupCommand {
  const record = asRecord(value)
  if (
    record.status === 'ready' &&
    typeof record.executable === 'string' &&
    record.executable.length > 0 &&
    Array.isArray(record.args) &&
    record.args.every((arg) => typeof arg === 'string')
  ) {
    return {
      status: 'ready',
      executable: record.executable,
      args: record.args as string[],
      development: record.development === true,
    }
  }
  if (record.status === 'unavailable') {
    return {
      status: 'unavailable',
      code:
        typeof record.code === 'string' ? record.code : 'mcp-sidecar-missing',
      message:
        typeof record.message === 'string'
          ? record.message
          : 'The bundled MCP helper could not be resolved.',
      development: record.development === true,
    }
  }
  return {
    status: 'unavailable',
    code: 'mcp-setup-incompatible',
    message:
      'This app returned an unexpected MCP setup shape. Reinstall the current build.',
    development: false,
  }
}

/** Build the OpenCode v2.3.2 local-server configuration for this app. */
export function openCodeConfig(command: McpSetupReady): OpenCodeConfig {
  return {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      servers: {
        [OPEN_CODE_SERVER_NAME]: {
          type: 'local',
          command: [command.executable, ...command.args],
          codemode: false,
        },
      },
    },
  }
}

/**
 * Serialized JSON keeps the executable as one array element. Spaces stay
 * literal and backslashes/quotes are escaped by `JSON.stringify`.
 */
export function serializeOpenCodeConfig(command: McpSetupReady): string {
  return JSON.stringify(openCodeConfig(command), null, 2)
}

/** Host-neutral labels for manual copying when the clipboard is unavailable. */
export function setupFields(command: McpSetupReady): SetupField[] {
  const config = openCodeConfig(command)
  const server = config.mcp.servers[OPEN_CODE_SERVER_NAME]
  return [
    { label: 'Config root', value: 'mcp.servers' },
    { label: 'Server name', value: OPEN_CODE_SERVER_NAME },
    { label: 'Type', value: server.type },
    { label: 'Command (JSON array)', value: JSON.stringify(server.command) },
    { label: 'Codemode', value: String(server.codemode) },
  ]
}

/** Short stable suffix that distinguishes competing pending attachments. */
export function shortId(value: string): string {
  const compact = value.replace(/[^a-zA-Z0-9]/g, '')
  if (compact.length <= 6) {
    return compact
  }
  return compact.slice(-6)
}

export function isPendingVisible(
  attachment: ScenePendingAttachment,
  now: number,
): boolean {
  return attachment.expiresAt > now
}

export function visiblePending(
  pending: ScenePendingAttachment[],
  now: number,
): ScenePendingAttachment[] {
  return pending.filter((attachment) => isPendingVisible(attachment, now))
}

function defaultClipboard(): ClipboardLike | null {
  if (typeof navigator === 'undefined') {
    return null
  }
  const clipboard = navigator.clipboard
  if (clipboard === undefined || typeof clipboard.writeText !== 'function') {
    return null
  }
  return clipboard
}

function cloneSnapshot(snapshot: AgentAccessSnapshot): AgentAccessSnapshot {
  return {
    ...snapshot,
    scene: {
      ...snapshot.scene,
      pending: snapshot.scene.pending.map((attachment) => ({ ...attachment })),
      activeGrant:
        snapshot.scene.activeGrant === null
          ? null
          : { ...snapshot.scene.activeGrant },
    },
    deciding: [...snapshot.deciding],
  }
}

export function createAgentAccessController(
  options: AgentAccessControllerOptions,
): AgentAccessController {
  const {
    client,
    loadSetup = async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      return invoke('mcp_setup_command')
    },
    clipboard = defaultClipboard(),
    now = () => Date.now(),
  } = options

  const listeners = new Set<(state: AgentAccessSnapshot) => void>()
  let disposed = false
  let snapshot: AgentAccessSnapshot = {
    scene: client.getState(),
    setup: { status: 'loading' },
    deciding: [],
    disconnecting: false,
    copied: false,
    error: null,
    now: now(),
  }

  function publish(patch: Partial<AgentAccessSnapshot>): void {
    if (disposed) {
      return
    }
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) {
      listener(cloneSnapshot(snapshot))
    }
  }

  const unsubscribeScene = client.subscribe((scene) => {
    publish({ scene: { ...scene } })
  })

  async function refreshSetup(): Promise<void> {
    publish({ setup: { status: 'loading' }, error: null, copied: false })
    try {
      const command = normalizeMcpSetup(await loadSetup())
      if (command.status === 'ready') {
        publish({ setup: { status: 'ready', command } })
      } else {
        publish({ setup: { status: 'unavailable', command } })
      }
    } catch (cause) {
      publish({
        setup: {
          status: 'error',
          message: messageOf(cause, 'Could not read the bundled MCP command.'),
        },
      })
    }
  }

  async function decide(
    attachmentId: string,
    decision: 'approve' | 'deny',
  ): Promise<void> {
    if (snapshot.deciding.includes(attachmentId)) {
      return
    }
    publish({
      deciding: [...snapshot.deciding, attachmentId],
      error: null,
    })
    try {
      await client.approval(attachmentId, decision)
    } catch (cause) {
      publish({
        error: messageOf(
          cause,
          decision === 'approve'
            ? 'Could not allow access. The request may have expired.'
            : 'Could not deny access. The request may have expired.',
        ),
      })
    } finally {
      publish({
        deciding: snapshot.deciding.filter((id) => id !== attachmentId),
      })
    }
  }

  async function disconnect(grantId: string): Promise<void> {
    if (snapshot.disconnecting) {
      return
    }
    publish({ disconnecting: true, error: null })
    try {
      await client.revoke(grantId)
    } catch (cause) {
      publish({
        error: messageOf(
          cause,
          'Could not disconnect this session. It may already have ended.',
        ),
      })
    } finally {
      publish({ disconnecting: false })
    }
  }

  async function copySetup(): Promise<void> {
    const setup = snapshot.setup
    if (setup.status !== 'ready') {
      publish({ copied: false })
      return
    }
    if (clipboard === null) {
      publish({
        copied: false,
        error:
          'Clipboard is unavailable. Select the setup JSON below to copy it manually.',
      })
      return
    }
    try {
      await clipboard.writeText(serializeOpenCodeConfig(setup.command))
      publish({ copied: true, error: null })
    } catch (cause) {
      publish({
        copied: false,
        error: messageOf(
          cause,
          'Copy failed. Select the setup JSON below to copy it manually.',
        ),
      })
    }
  }

  return {
    // The snapshot object is replaced on every publish, so it is already a
    // stable identity for `useSyncExternalStore`. Cloning here would make the
    // store appear changed forever.
    getState: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refreshSetup,
    approve: (attachmentId) => decide(attachmentId, 'approve'),
    deny: (attachmentId) => decide(attachmentId, 'deny'),
    disconnect,
    copySetup,
    setNow(value) {
      if (value !== snapshot.now) {
        publish({ now: value })
      }
    },
    dispose() {
      disposed = true
      listeners.clear()
      unsubscribeScene()
    },
  }
}
