/**
 * Renderer half of the desktop scene bridge.
 *
 * The Rust core owns the Unix socket, attachment state, grants and request
 * correlation. This adapter registers the current webview, forwards ordered
 * state to the future access panel, and dispatches only requests bound to the
 * current generation and an active Rust grant. A stale or late request must
 * never reach the editor API.
 */

import { Channel, invoke as tauriInvoke } from '@tauri-apps/api/core'
import { InspectionError } from './editDsl'
import type {
  EditBatchResult,
  SceneInspection,
  SceneInspectionQueryResult,
} from './editDsl'
import type { LiveEditorApi } from './liveEditorApi'

export interface ScenePendingAttachment {
  attachmentId: string
  clientName: string
  expiresAt: number
}

export interface SceneActiveGrant {
  grantId: string
  attachmentId: string
  clientName: string
  projectGeneration: number
}

export interface SceneStateSnapshot {
  registrationId: string
  projectGeneration: number
  projectName: string
  pending: ScenePendingAttachment[]
  activeGrant: SceneActiveGrant | null
}

export interface SceneRequestEvent {
  requestId: string
  attachmentId: string
  grantId: string
  action: 'inspect' | 'apply'
  batch?: Record<string, unknown>
  /** Optional opaque inspection selector, omitted for full inspection. */
  query?: Record<string, unknown>
  expiresAt: number
}

export type SceneEvent =
  | { type: 'state'; state: SceneStateSnapshot }
  | { type: 'request'; request: SceneRequestEvent }

export type SceneReplyPayload =
  | { kind: 'result'; data: Record<string, unknown> }
  | { kind: 'error'; code: string; message: string }

export type SceneApprovalDecision = 'approve' | 'deny'

export interface SceneChannel<T> {
  onmessage: ((message: T) => void) | null
}

export interface DesktopSceneClientState {
  status: 'idle' | 'ready' | 'error'
  registrationId: string | null
  projectGeneration: number
  projectName: string
  pending: ScenePendingAttachment[]
  activeGrant: SceneActiveGrant | null
  error: string | null
}

export interface DesktopSceneClientOptions {
  api: LiveEditorApi
  /** Current project identity owned by the app; advances only on replacement. */
  getGeneration: () => number
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>
  createChannel?: <T>() => SceneChannel<T>
  now?: () => number
}

export interface DesktopSceneClient {
  getState(): DesktopSceneClientState
  subscribe(listener: (state: DesktopSceneClientState) => void): () => void
  subscribeScene(projectName: string): Promise<SceneStateSnapshot>
  projectChanged(projectGeneration: number, projectName: string): Promise<void>
  projectNameChanged(projectName: string): Promise<void>
  approval(attachmentId: string, decision: SceneApprovalDecision): Promise<SceneStateSnapshot>
  revoke(grantId: string): Promise<SceneStateSnapshot>
  unsubscribeScene(): Promise<void>
}

const MAX_HANDLED_REQUESTS = 128

function defaultInvoke(
  command: string,
  args?: Record<string, unknown>,
): Promise<unknown> {
  return tauriInvoke(command, args)
}

function defaultChannel<T>(): SceneChannel<T> {
  return new Channel<T>() as unknown as SceneChannel<T>
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function errorMessage(cause: unknown, fallback: string): string {
  if (typeof cause === 'string' && cause.trim().length > 0) {
    return cause
  }
  if (cause instanceof Error) {
    return cause.message
  }
  return fallback
}

function cloneState(state: DesktopSceneClientState): DesktopSceneClientState {
  return {
    ...state,
    pending: state.pending.map((attachment) => ({ ...attachment })),
    activeGrant: state.activeGrant === null ? null : { ...state.activeGrant },
  }
}

/**
 * Create one desktop scene client for the current webview.
 *
 * `getGeneration` is read immediately before dispatch so a project replacement
 * that happened during an async gap can never authorize an old request.
 */
export function createDesktopSceneClient(
  options: DesktopSceneClientOptions,
): DesktopSceneClient {
  const {
    api,
    getGeneration,
    invoke = defaultInvoke,
    createChannel = defaultChannel,
    now = () => Date.now(),
  } = options

  const listeners = new Set<(state: DesktopSceneClientState) => void>()
  const handledRequests = new Set<string>()
  let disposed = false
  let state: DesktopSceneClientState = {
    status: 'idle',
    registrationId: null,
    projectGeneration: getGeneration(),
    projectName: '',
    pending: [],
    activeGrant: null,
    error: null,
  }

  function publish(patch: Partial<DesktopSceneClientState>): void {
    state = { ...state, ...patch }
    const snapshot = cloneState(state)
    for (const listener of listeners) {
      listener(snapshot)
    }
  }

  function acceptSnapshot(snapshot: SceneStateSnapshot): void {
    if (disposed) {
      return
    }
    publish({
      status: 'ready',
      registrationId: snapshot.registrationId,
      projectGeneration: snapshot.projectGeneration,
      projectName: snapshot.projectName,
      pending: snapshot.pending,
      activeGrant: snapshot.activeGrant,
      error: null,
    })
  }

  function resetAccess(): void {
    publish({ activeGrant: null, pending: [] })
  }

  function replyAttention(requestId: string, message: string): void {
    const registrationId = state.registrationId
    if (registrationId === null) {
      return
    }
    const generation = state.projectGeneration
    void invoke('scene_reply', {
      registrationId,
      projectGeneration: generation,
      requestId,
      result: { kind: 'error', code: 'access-denied', message },
    }).catch(() => {
      // A revoked or replaced request is already gone in Rust.
    })
  }

  function respond(request: SceneRequestEvent): void {
    if (disposed) {
      return
    }
    if (handledRequests.has(request.requestId)) {
      return
    }
    handledRequests.add(request.requestId)
    if (handledRequests.size > MAX_HANDLED_REQUESTS) {
      const oldest = handledRequests.values().next().value
      if (oldest !== undefined) {
        handledRequests.delete(oldest)
      }
    }

    const registrationId = state.registrationId
    const grant = state.activeGrant
    const generation = getGeneration()
    if (
      registrationId === null ||
      grant === null ||
      request.grantId !== grant.grantId ||
      generation !== state.projectGeneration ||
      grant.projectGeneration !== generation ||
      now() > request.expiresAt
    ) {
      replyAttention(
        request.requestId,
        'The scene request is stale, expired or not bound to this window and project.',
      )
      return
    }

    let result: SceneReplyPayload
    try {
      if (request.action === 'inspect') {
        const inspection: SceneInspection | SceneInspectionQueryResult =
          request.query === undefined
            ? api.inspect()
            : api.inspectDetails(request.query)
        result = {
          kind: 'result',
          data: asRecord(inspection),
        }
      } else {
        if (request.batch === undefined) {
          replyAttention(request.requestId, 'The edit request has no batch.')
          return
        }
        const applied: EditBatchResult = api.execute(request.batch)
        result = {
          kind: 'result',
          data: asRecord(applied),
        }
      }
    } catch (cause) {
      const detailInspect =
        request.action === 'inspect' && request.query !== undefined
      if (cause instanceof InspectionError) {
        // Typed read failures keep their stable code but never echo the
        // exception text or the raw query back to the MCP caller.
        result = {
          kind: 'error',
          code: cause.code,
          message: 'The inspection query was rejected.',
        }
      } else if (detailInspect) {
        // An unexpected detail failure is not the full-inspect or apply
        // fallback; keep the reply generic and never echo the exception.
        result = {
          kind: 'error',
          code: 'incompatible',
          message: 'The renderer could not answer the scene request.',
        }
      } else {
        result = {
          kind: 'error',
          code: 'incompatible',
          message: errorMessage(cause, 'The renderer could not answer the scene request.'),
        }
      }
    }

    void invoke('scene_reply', {
      registrationId,
      projectGeneration: state.projectGeneration,
      requestId: request.requestId,
      result,
    }).catch((cause) => {
      if (!disposed) {
        publish({
          error: errorMessage(cause, 'Could not return the scene result.'),
        })
      }
    })
  }

  function handleEvent(event: SceneEvent): void {
    if (disposed) {
      return
    }
    if (event.type === 'state') {
      acceptSnapshot(event.state)
      return
    }
    if (event.type === 'request') {
      respond(event.request)
    }
  }

  async function subscribeScene(projectName: string): Promise<SceneStateSnapshot> {
    if (disposed) {
      throw new Error('The desktop scene client is closed.')
    }
    if (state.registrationId !== null) {
      await unsubscribeScene()
    }
    const channel = createChannel<SceneEvent>()
    channel.onmessage = handleEvent
    publish({ status: 'idle', projectName, error: null })

    let snapshot: SceneStateSnapshot
    try {
      snapshot = (await invoke('scene_subscribe', {
        projectGeneration: getGeneration(),
        projectName,
        onEvent: channel,
      })) as SceneStateSnapshot
    } catch (cause) {
      const message = errorMessage(cause, 'Could not register this window for scene access.')
      publish({ status: 'error', error: message })
      throw new Error(message)
    }
    acceptSnapshot(snapshot)
    return snapshot
  }

  async function projectChanged(
    projectGeneration: number,
    projectName: string,
  ): Promise<void> {
    if (state.registrationId === null) {
      publish({ projectGeneration, projectName })
      return
    }
    const registrationId = state.registrationId
    // Clear local authorization before asking Rust to advance the generation.
    publish({ projectGeneration, projectName, activeGrant: null, pending: [] })
    try {
      const snapshot = (await invoke('scene_project_changed', {
        registrationId,
        projectGeneration,
        projectName,
      })) as SceneStateSnapshot
      acceptSnapshot(snapshot)
    } catch (cause) {
      publish({
        error: errorMessage(cause, 'Could not update the scene project generation.'),
      })
      throw cause
    }
  }

  async function projectNameChanged(projectName: string): Promise<void> {
    if (state.registrationId === null || state.projectName === projectName) {
      return
    }
    await projectChanged(state.projectGeneration, projectName)
  }

  async function approval(
    attachmentId: string,
    decision: SceneApprovalDecision,
  ): Promise<SceneStateSnapshot> {
    const registrationId = state.registrationId
    if (registrationId === null) {
      throw new Error('This window is not registered for scene access.')
    }
    const snapshot = (await invoke('scene_approval', {
      registrationId,
      projectGeneration: state.projectGeneration,
      attachmentId,
      decision,
    })) as SceneStateSnapshot
    acceptSnapshot(snapshot)
    return snapshot
  }

  async function revoke(grantId: string): Promise<SceneStateSnapshot> {
    const registrationId = state.registrationId
    if (registrationId === null) {
      throw new Error('This window is not registered for scene access.')
    }
    const generation = state.projectGeneration
    resetAccess()
    const snapshot = (await invoke('scene_revoke', {
      registrationId,
      projectGeneration: generation,
      grantId,
    })) as SceneStateSnapshot
    acceptSnapshot(snapshot)
    return snapshot
  }

  async function unsubscribeScene(): Promise<void> {
    const registrationId = state.registrationId
    if (registrationId === null) {
      return
    }
    publish({
      status: 'idle',
      registrationId: null,
      pending: [],
      activeGrant: null,
    })
    try {
      await invoke('scene_unsubscribe', { registrationId })
    } catch {
      // Window teardown or reload already invalidated the registration.
    }
  }

  return {
    getState: () => cloneState(state),
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    subscribeScene,
    projectChanged,
    projectNameChanged,
    approval,
    revoke,
    unsubscribeScene() {
      disposed = true
      handledRequests.clear()
      listeners.clear()
      return unsubscribeScene()
    },
  }
}
