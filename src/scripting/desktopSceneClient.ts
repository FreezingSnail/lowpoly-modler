/**
 * Renderer half of the desktop scene bridge.
 *
 * The Rust core owns the Unix socket, attachment state, grants and request
 * correlation. This adapter registers the current webview, forwards ordered
 * state to the project access panel, and dispatches only requests bound to the
 * current generation and an active Rust grant. A stale or late request must
 * never reach the editor API.
 */

import { Channel, invoke as tauriInvoke } from '@tauri-apps/api/core'
import {
  InspectionError,
  explainInspectionQueryRejection,
  validateInspectionQuery,
} from './editDsl'
import type {
  EditBatchResult,
  SceneInspection,
  SceneInspectionQueryResult,
} from './editDsl'
import type { LiveEditorApi } from './liveEditorApi'

export interface SceneActiveGrant {
  grantId: string
  attachmentId: string
  clientName: string
  projectGeneration: number
}

export interface SceneWriteOwnerState {
  leaseId: string
  runId: string
  specialistId: string
  role: string
  attachmentId: string
  grantId: string
  projectGeneration: number
  planInvalidated?: boolean
}

export interface SceneStateSnapshot {
  registrationId: string
  projectGeneration: number
  projectName: string
  activeGrant: SceneActiveGrant | null
  /** Additive multi-grant list for delegated parallel readers and owners. */
  grants?: SceneActiveGrant[]
  /** Current delegated write lease, when a role-configured artist owns writes. */
  delegatedWriteOwner?: SceneWriteOwnerState | null
}

export interface SceneRequestEvent {
  requestId: string
  attachmentId: string
  grantId: string
  action:
    | 'inspect'
    | 'apply'
    | 'render'
    | 'export'
    | 'saveProject'
    | 'snapshotProject'
    | 'newProject'
    | 'openProject'
    | 'importModel'
    | 'insertComponent'
    | 'assignNormalMap'
    | 'bakeNormals'
    | 'camera-view'
  batch?: Record<string, unknown>
  /** Optional opaque inspection selector, omitted for full inspection. */
  query?: Record<string, unknown>
  /** Revision-pinned render request forwarded unchanged. */
  render?: Record<string, unknown>
  /** Revision-pinned GLB export request forwarded unchanged. */
  export?: Record<string, unknown>
  /** Revision-pinned native save request forwarded unchanged. */
  save?: Record<string, unknown>
  /** Revision-pinned native snapshot request forwarded unchanged. */
  snapshot?: Record<string, unknown>
  /** Revision-pinned guarded template replacement forwarded unchanged. */
  newProject?: Record<string, unknown>
  /** Revision-pinned async native-open request forwarded unchanged. */
  openProject?: Record<string, unknown>
  /** Revision-pinned async model-import request forwarded unchanged. */
  importModel?: Record<string, unknown>
  /** Revision-pinned async component-insert request forwarded unchanged. */
  insertComponent?: Record<string, unknown>
  /** Revision-pinned async normal-map PNG pick request forwarded unchanged. */
  assignNormalMap?: Record<string, unknown>
  /** Normal-bake job action forwarded unchanged (8ya.2). */
  bake?: Record<string, unknown>
  /** Delegated write lease token; absent for ordinary unconfigured sessions. */
  ownershipLeaseId?: string
  expiresAt: number
}

export type SceneEvent =
  | { type: 'state'; state: SceneStateSnapshot }
  | { type: 'request'; request: SceneRequestEvent }

/** Sanitized structured details carried on typed inspection failures (D08). */
export interface SceneErrorDetails {
  path: string
  reason: string
  allowedFields: string[]
  guidance?: string
}

export type SceneReplyPayload =
  | { kind: 'result'; data: Record<string, unknown> }
  | { kind: 'error'; code: string; message: string; details?: SceneErrorDetails }

export interface SceneChannel<T> {
  onmessage: ((message: T) => void) | null
}

export interface DesktopSceneClientState {
  status: 'idle' | 'ready' | 'error'
  registrationId: string | null
  projectGeneration: number
  projectName: string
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
  revoke(grantId: string): Promise<SceneStateSnapshot>
  unsubscribeScene(): Promise<void>
}

const MAX_HANDLED_REQUESTS = 128
const MAX_INSPECTION_CACHE_ENTRIES = 128
const MAX_INSPECTION_CACHE_BYTES = 2_000_000
const CACHEABLE_INSPECTION_KINDS = new Set(['clips', 'cameras', 'keys', 'camera-keys', 'parts', 'groups'])
const CACHE_TOKEN = /^[A-Za-z0-9_-]{1,64}$/

interface InspectionCacheEntry {
  query: string
  revision: number
  generation: string
  attachmentId: string
  grantId: string
  bytes: number
}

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
  // In-flight asynchronous applies (Weld batches) and weld previews, keyed
  // like handled requests, so a revocation or project replacement can cancel
  // the worker instead of merely discarding its late result.
  const activeApplies = new Map<string, AbortController>()
  const activePreviews = new Map<string, AbortController>()
  // Additive authorization state for delegated parallel readers and owners.
  // Ordinary single-grant snapshots keep the same activeGrant behavior.
  let activeGrants: SceneActiveGrant[] = []
  let writeOwner: SceneWriteOwnerState | null = null
  let disposed = false
  const inspectionCache = new Map<string, InspectionCacheEntry>()
  let inspectionCacheBytes = 0

  function clearInspectionCache(): void {
    inspectionCache.clear()
    inspectionCacheBytes = 0
  }

  function cacheInspection(request: SceneRequestEvent): SceneReplyPayload | null {
    const raw = request.query
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const privateCache = raw._modlerCache
    if (privateCache === undefined) return null
    const kind = raw.kind
    if (typeof privateCache !== 'object' || privateCache === null || Array.isArray(privateCache)) {
      return { kind: 'error', code: 'invalid-arguments', message: 'invalid inspection query' }
    }
    const { store, match } = privateCache as { store?: unknown; match?: unknown }
    if (typeof store !== 'string' || !CACHE_TOKEN.test(store) ||
        (match !== undefined && (typeof match !== 'string' || !CACHE_TOKEN.test(match))) ||
        Object.keys(privateCache).some((key) => key !== 'store' && key !== 'match')) {
      return { kind: 'error', code: 'invalid-arguments', message: 'invalid inspection query' }
    }
    const clean = { ...raw }
    delete clean._modlerCache
    if (typeof kind !== 'string' || !CACHEABLE_INSPECTION_KINDS.has(kind) || validateInspectionQuery(clean).length > 0) {
      return { kind: 'error', code: 'invalid-arguments', message: 'invalid inspection query' }
    }
    const stamp = api.getInspectionStamp?.()
    if (!stamp) return { kind: 'result', data: asRecord(api.inspectDetails(clean)) }
    const query = JSON.stringify(clean)
    const prior = match === undefined ? undefined : inspectionCache.get(match)
    if (prior && prior.query === query && prior.revision === stamp.revision &&
        prior.generation === stamp.generation && prior.attachmentId === request.attachmentId &&
        prior.grantId === request.grantId) {
      return { kind: 'result', data: { _modlerUnchanged: true, revision: stamp.revision, kind } }
    }
    const result = asRecord(api.inspectDetails(clean))
    const finalStamp = api.getInspectionStamp?.()
    if (finalStamp && finalStamp.revision === stamp.revision && finalStamp.generation === stamp.generation) {
      const bytes = new TextEncoder().encode(query).byteLength
      if (bytes <= MAX_INSPECTION_CACHE_BYTES) {
        const old = inspectionCache.get(store)
        if (old) inspectionCacheBytes -= old.bytes
        inspectionCache.set(store, { query, revision: stamp.revision, generation: stamp.generation, attachmentId: request.attachmentId, grantId: request.grantId, bytes })
        inspectionCacheBytes += bytes
        while (inspectionCache.size > MAX_INSPECTION_CACHE_ENTRIES || inspectionCacheBytes > MAX_INSPECTION_CACHE_BYTES) {
          const first = inspectionCache.keys().next().value
          if (first === undefined) break
          inspectionCacheBytes -= inspectionCache.get(first)?.bytes ?? 0
          inspectionCache.delete(first)
        }
      }
    }
    return { kind: 'result', data: result }
  }
  let stateEvents = 0
  // The newest identity the app has asked Rust to present. Unlike `state`, this
  // must survive a stale event or a pending registration snapshot so the
  // replacement name/generation is never lost before reconciliation.
  let requestedGeneration = getGeneration()
  let requestedName: string | null = null
  let state: DesktopSceneClientState = {
    status: 'idle',
    registrationId: null,
    projectGeneration: getGeneration(),
    projectName: '',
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

  function abortActiveApplies(): void {
    for (const controller of activeApplies.values()) {
      controller.abort()
    }
    activeApplies.clear()
    for (const controller of activePreviews.values()) {
      controller.abort()
    }
    activePreviews.clear()
  }

  function snapshotGrants(snapshot: SceneStateSnapshot): SceneActiveGrant[] {
    if (Array.isArray(snapshot.grants) && snapshot.grants.length > 0) {
      return snapshot.grants.map((grant) => ({ ...grant }))
    }
    return snapshot.activeGrant === null ? [] : [{ ...snapshot.activeGrant }]
  }

  function adoptAccess(
    grants: SceneActiveGrant[],
    owner: SceneWriteOwnerState | null,
  ): void {
    const previousGrants = activeGrants
    const previousOwner = writeOwner
    const grant = state.activeGrant
    const nextGrants =
      grants.length > 0
        ? grants
        : grant === null
          ? []
          : [{ ...grant }]
    const grantsChanged =
      previousGrants.length !== nextGrants.length ||
      previousGrants.some(
        (previous) =>
          !nextGrants.some(
            (next) =>
              next.grantId === previous.grantId &&
              next.attachmentId === previous.attachmentId &&
              next.projectGeneration === previous.projectGeneration,
          ),
      )
    const ownerChanged =
      previousOwner?.leaseId !== owner?.leaseId ||
      previousOwner?.attachmentId !== owner?.attachmentId ||
      previousOwner?.grantId !== owner?.grantId ||
      previousOwner?.projectGeneration !== owner?.projectGeneration ||
      previousOwner?.planInvalidated !== owner?.planInvalidated
    for (const previous of previousGrants) {
      if (!nextGrants.some(next => next.grantId === previous.grantId &&
          next.attachmentId === previous.attachmentId && next.projectGeneration === previous.projectGeneration)) {
        releaseJobs(previous)
      }
    }
    activeGrants = nextGrants
    writeOwner = owner
    if (grantsChanged || ownerChanged) {
      abortActiveApplies()
    }
  }

  function releaseJobs(grant: SceneActiveGrant): void {
    api.disconnectJobs?.(JSON.stringify([grant.attachmentId, grant.grantId]))
  }

  function clearAccessState(): void {
    activeGrants.forEach(releaseJobs)
    activeGrants = []
    writeOwner = null
  }

  function acceptSnapshot(snapshot: SceneStateSnapshot): void {
    if (disposed) {
      return
    }
    // A state event for an older generation belongs to a replaced project. It
    // must not overwrite the identity the app already advanced to, because the
    // pending registration reconciliation reads that identity to name the new
    // project in Rust.
    if (snapshot.projectGeneration < Math.max(requestedGeneration, getGeneration())) {
      return
    }
    // A rename keeps the generation. A state event captured before the rename
    // must not overwrite the newest name the app already requested.
    if (
      snapshot.projectGeneration === requestedGeneration &&
      requestedName !== null &&
      snapshot.projectName !== requestedName
    ) {
      return
    }
    publish({
      status: 'ready',
      registrationId: snapshot.registrationId,
      projectGeneration: snapshot.projectGeneration,
      projectName: snapshot.projectName,
      activeGrant: snapshot.activeGrant,
      error: null,
    })
    adoptAccess(
      snapshotGrants(snapshot),
      snapshot.delegatedWriteOwner ?? null,
    )
  }

  function replyAttention(
    request: SceneRequestEvent,
    message: string,
    code = 'access-denied',
  ): void {
    const registrationId = state.registrationId
    if (registrationId === null) {
      return
    }
    const generation = state.projectGeneration
    void invoke('scene_reply', {
      registrationId,
      projectGeneration: generation,
      attachmentId: request.attachmentId,
      requestId: request.requestId,
      result: { kind: 'error', code, message },
    }).catch(() => {
      // A revoked or replaced request is already gone in Rust.
    })
  }

  function respond(request: SceneRequestEvent): void {
    void handleRequest(request)
  }

  function hasGrantAuthorization(request: SceneRequestEvent): boolean {
    const generation = getGeneration()
    return (
      state.registrationId !== null &&
      generation === state.projectGeneration &&
      now() <= request.expiresAt &&
      activeGrants.some(
        (grant) =>
          request.grantId === grant.grantId &&
          request.attachmentId === grant.attachmentId &&
          grant.projectGeneration === generation,
      )
    )
  }

  /**
   * Delegated write requests carry a lease token bound to the owner, grant,
   * attachment and generation. Ordinary unconfigured requests omit it and keep
   * the existing grant-only authorization.
   */
  function ownershipMatches(request: SceneRequestEvent): boolean {
    if (request.ownershipLeaseId === undefined) {
      return true
    }
    const owner = writeOwner
    const generation = state.projectGeneration
    return (
      owner !== null &&
      owner.leaseId === request.ownershipLeaseId &&
      owner.attachmentId === request.attachmentId &&
      owner.grantId === request.grantId &&
      owner.projectGeneration === generation
    )
  }

  function isAuthorized(request: SceneRequestEvent): boolean {
    return hasGrantAuthorization(request) && ownershipMatches(request)
  }

  /**
   * Helper wire request ids restart at `modler-mcp-1` for every fresh process.
   * Deduplicate on the attachment that owns the dispatch, so a reused id on a
   * successor attachment is a new request rather than a silently dropped one.
   */
  function requestKey(request: SceneRequestEvent): string {
    return `${request.attachmentId}\u0000${request.requestId}`
  }

  /**
   * Dispatch one apply through the asynchronous live API when available so a
   * Weld batch can await its worker. The signal aborts at the request
   * deadline and on revocation/replacement (see `abortActiveApplies`), the
   * deadline bounds the worker, and `isCurrent` lets the live API recheck
   * the grant synchronously before committing. APIs without the async path
   * keep the synchronous dispatch.
   */
  async function dispatchApply(
    request: SceneRequestEvent,
  ): Promise<EditBatchResult> {
    const batch = request.batch as Record<string, unknown>
    if (typeof api.executeAsync !== 'function') {
      return api.execute(batch)
    }
    const controller = new AbortController()
    const key = requestKey(request)
    activeApplies.set(key, controller)
    const remaining = request.expiresAt - now()
    let timer: ReturnType<typeof setTimeout> | null = null
    if (remaining <= 0) {
      controller.abort()
    } else {
      timer = setTimeout(() => controller.abort(), remaining)
    }
    try {
      return await api.executeAsync(batch, {
        signal: controller.signal,
        deadlineAt: request.expiresAt,
        isCurrent: () => !disposed && isAuthorized(request),
      })
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
      }
      if (activeApplies.get(key) === controller) {
        activeApplies.delete(key)
      }
    }
  }

  /**
   * Whether a render request previews an async worker command (4m0.9). Only
   * those renders need the request grant/deadline bound into renderScene;
   * ordinary renders keep the legacy single-argument dispatch.
   */
  function renderRequestNeedsAsyncWeld(render: Record<string, unknown>): boolean {
    const previewBatch = render.previewBatch
    if (
      typeof previewBatch !== 'object' ||
      previewBatch === null ||
      Array.isArray(previewBatch)
    ) {
      return false
    }
    const commands = (previewBatch as { commands?: unknown }).commands
    return (
      Array.isArray(commands) &&
      commands.some(
        (command) =>
          typeof command === 'object' &&
          command !== null &&
          (command as { type?: unknown }).type === 'weld-parts',
      )
    )
  }

  /**
   * Dispatch one render request. Weld previewBatch renders run through the
   * asynchronous live API with the request grant and deadline bound, so a
   * revocation, project replacement or expiry cancels the worker and the
   * late result is discarded; ordinary renders keep the existing call shape.
   */
  async function dispatchRender(
    request: SceneRequestEvent,
  ): Promise<unknown | null> {
    const render = request.render!
    if (!renderRequestNeedsAsyncWeld(render)) {
      return api.renderScene(render)
    }
    const controller = new AbortController()
    const key = requestKey(request)
    activePreviews.set(key, controller)
    const remaining = request.expiresAt - now()
    let timer: ReturnType<typeof setTimeout> | null = null
    if (remaining <= 0) {
      controller.abort()
    } else {
      timer = setTimeout(() => controller.abort(), remaining)
    }
    try {
      const rendered = await api.renderScene(render, {
        signal: controller.signal,
        deadlineAt: request.expiresAt,
        isCurrent: () => !disposed && isAuthorized(request),
      })
      if (controller.signal.aborted) {
        return null
      }
      return rendered
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
      }
      if (activePreviews.get(key) === controller) {
        activePreviews.delete(key)
      }
    }
  }

  /**
   * Dispatch one weld-preview inspection through the asynchronous live API
   * when available so its cancellable Weld worker is bound to the request
   * deadline and grant. A revocation, project replacement or deadline aborts
   * the worker and discards the late result instead of publishing it.
   */
  async function dispatchWeldPreview(
    request: SceneRequestEvent,
  ): Promise<SceneInspectionQueryResult | null> {
    const inspectAsync = api.inspectDetailsAsync
    if (typeof inspectAsync !== 'function') {
      return null
    }
    const controller = new AbortController()
    const key = requestKey(request)
    activePreviews.set(key, controller)
    const remaining = request.expiresAt - now()
    let timer: ReturnType<typeof setTimeout> | null = null
    if (remaining <= 0) {
      controller.abort()
    } else {
      timer = setTimeout(() => controller.abort(), remaining)
    }
    try {
      const preview = await inspectAsync.call(api, request.query, {
        jobOwner: JSON.stringify([request.attachmentId, request.grantId]),
        signal: controller.signal,
        deadlineAt: request.expiresAt,
        isCurrent: () => !disposed && isAuthorized(request),
      })
      if (controller.signal.aborted) {
        return null
      }
      return preview
    } finally {
      if (timer !== null) {
        clearTimeout(timer)
      }
      if (activePreviews.get(key) === controller) {
        activePreviews.delete(key)
      }
    }
  }

  async function handleRequest(request: SceneRequestEvent): Promise<void> {
    if (disposed) {
      return
    }
    const key = requestKey(request)
    if (handledRequests.has(key)) {
      return
    }
    handledRequests.add(key)
    if (handledRequests.size > MAX_HANDLED_REQUESTS) {
      const oldest = handledRequests.values().next().value
      if (oldest !== undefined) {
        handledRequests.delete(oldest)
      }
    }

    // Rust removes expired dispatches. An inspection queued behind a long
    // synchronous mesh operation must not send a reply to a retired id.
    if (request.action === 'inspect' && now() >= request.expiresAt) return
    if (!hasGrantAuthorization(request)) {
      replyAttention(
        request,
        'The scene request is stale, expired or not bound to this window and project.',
      )
      return
    }
    if (!ownershipMatches(request)) {
      replyAttention(
        request,
        'This delegated write lease is stale or owned by another specialist session. Reinspect before writing; nothing was applied.',
        'write-ownership-lost',
      )
      return
    }

    let result: SceneReplyPayload
    try {
      if (request.action === 'inspect') {
        if (request.query === undefined) {
          const inspection: SceneInspection = api.inspect()
          result = {
            kind: 'result',
            data: asRecord(inspection),
          }
        } else {
          const kind =
            typeof request.query === 'object' && request.query !== null
              ? (request.query as { kind?: unknown }).kind
              : undefined
          if (kind === 'weld-preview' || kind === 'simplify-job' ||
              (kind === 'motion-analysis' && (request.query as { autoPairs?: boolean }).autoPairs === true)) {
            if (typeof api.inspectDetailsAsync !== 'function') {
              result = {
                kind: 'error',
                code: 'worker-unavailable',
                message:
                  'This editor transport cannot run the cancellable Weld preview worker.',
              }
            } else {
              const inspection = await dispatchWeldPreview(request)
              if (disposed || !isAuthorized(request) || inspection === null) {
                return
              }
              result = {
                kind: 'result',
                data: asRecord(inspection),
              }
            }
          } else {
            const cached = cacheInspection(request)
            if (cached) {
              result = cached
            } else {
              const inspection: SceneInspectionQueryResult =
                api.inspectDetails(request.query)
              result = {
                kind: 'result',
                data: asRecord(inspection),
              }
            }
          }
        }
      } else if (request.action === 'render') {
        if (request.render === undefined) {
          replyAttention(request, 'The render request has no arguments.')
          return
        }
        const rendered = await dispatchRender(request)
        if (rendered === null) {
          return
        }
        // A grant or project generation can end while WebGL is rendering.
        // The Rust router already failed that dispatch, so discard the result
        // instead of sending a late error or success.
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(rendered),
        }
      } else if (request.action === 'export') {
        if (request.export === undefined) {
          replyAttention(request, 'The export request has no arguments.')
          return
        }
        const exported = await api.exportScene(request.export)
        // A grant or project generation can end while the GLB is encoding.
        // The Rust router already failed that dispatch, so discard the result
        // instead of sending a late error or success.
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(exported),
        }
      } else if (request.action === 'saveProject') {
        if (request.save === undefined) {
          replyAttention(request, 'The save request has no arguments.')
          return
        }
        const saved = await api.saveProject(request.save)
        // A grant or project generation can end while the native write is
        // pending. The Rust router already failed that dispatch, so
        // discard the result instead of sending a late outcome.
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(saved),
        }
      } else if (request.action === 'snapshotProject') {
        if (request.snapshot === undefined) {
          replyAttention(request, 'The snapshot request has no arguments.')
          return
        }
        const snapshot = await api.snapshotProject(request.snapshot)
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(snapshot),
        }
      } else if (request.action === 'newProject') {
        if (request.newProject === undefined) {
          replyAttention(request, 'The new project request has no arguments.')
          return
        }
        const created = await api.newProject(request.newProject)
        // A grant or project generation can end while the guarded
        // replacement is decided. The Rust router already failed that
        // dispatch, so discard a late outcome instead of sending it.
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(created),
        }
      } else if (request.action === 'openProject') {
        if (request.openProject === undefined) {
          replyAttention(request, 'The open project request has no arguments.')
          return
        }
        const opened = await api.openProject(request.openProject)
        // The picker may outlive a grant/generation change; the api's
        // own pin rechecks cover the document, and a revoked dispatch is
        // discarded here exactly like the other actions.
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(opened),
        }
      } else if (request.action === 'importModel') {
        if (request.importModel === undefined) {
          replyAttention(request, 'The import model request has no arguments.')
          return
        }
        const imported = await api.importModel(request.importModel)
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(imported),
        }
      } else if (request.action === 'insertComponent') {
        if (request.insertComponent === undefined) {
          replyAttention(request, 'The insert component request has no arguments.')
          return
        }
        const inserted = await api.insertComponent(request.insertComponent)
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(inserted),
        }
      } else if (request.action === 'assignNormalMap') {
        if (request.assignNormalMap === undefined) {
          replyAttention(request, 'The assign normal map request has no arguments.')
          return
        }
        const assigned = await api.assignNormalMap(request.assignNormalMap)
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(assigned),
        }
      } else if (request.action === 'bakeNormals') {
        if (request.bake === undefined) {
          replyAttention(request, 'The bake request has no arguments.')
          return
        }
        const baked = api.bakeSurfaceNormals(request.bake)
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(baked),
        }
      } else if (request.action === 'camera-view') {
        if (request.query === undefined) {
          replyAttention(request, 'The camera view request has no arguments.')
          return
        }
        const viewed = api.cameraView(request.query)
        if (disposed || !isAuthorized(request)) {
          return
        }
        result = {
          kind: 'result',
          data: asRecord(viewed),
        }
      } else {
        if (request.batch === undefined) {
          replyAttention(request, 'The edit request has no batch.')
          return
        }
        const applied: EditBatchResult = await dispatchApply(request)
        // A grant or project generation can end while a Weld union runs.
        // The live API rechecks the binding immediately before its commit,
        // and a result that still arrives after revocation is discarded
        // here (the Rust router has already failed that dispatch, so the
        // lost reply resolves through its unknown-outcome recovery).
        if (disposed || !isAuthorized(request)) {
          return
        }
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
        // exception text or the raw query back to the MCP caller. For
        // invalid-arguments, re-validate locally and surface only the
        // allowlisted path/reason/allowed-fields explanation (D07);
        // unrecognized input text is never interpolated.
        let message = 'The inspection query was rejected.'
        let details: SceneErrorDetails | undefined
        if (cause.code === 'invalid-arguments' && request.query !== undefined) {
          const kind =
            typeof request.query === 'object' && request.query !== null
              ? (request.query as { kind?: unknown }).kind
              : undefined
          const explanation = explainInspectionQueryRejection(
            validateInspectionQuery(request.query),
            kind,
          )
          if (explanation !== null) {
            message = explanation.message
            details = {
              path: explanation.path,
              reason: explanation.reason,
              allowedFields: explanation.allowedFields,
              guidance: explanation.guidance,
            }
          }
        }
        result = {
          kind: 'error',
          code: cause.code,
          message,
          ...(details === undefined ? {} : { details }),
        }
      } else if (detailInspect) {
        // An unexpected detail failure is not the full-inspect or apply
        // fallback; keep the reply generic and never echo the exception.
        result = {
          kind: 'error',
          code: 'incompatible',
          message: 'The renderer could not answer the scene request.',
        }
      } else if (request.action === 'render') {
        result = {
          kind: 'error',
          code: 'render-failed',
          message: 'The renderer could not produce a PNG.',
        }
      } else if (request.action === 'export') {
        result = {
          kind: 'error',
          code: 'export-failed',
          message: 'The exporter could not produce a GLB.',
        }
      } else if (request.action === 'saveProject') {
        result = {
          kind: 'error',
          code: 'save-failed',
          message: 'The renderer could not save the project.',
        }
      } else if (request.action === 'snapshotProject') {
        result = {
          kind: 'error',
          code: 'snapshot-failed',
          message: 'The renderer could not create a snapshot.',
        }
      } else if (request.action === 'newProject') {
        result = {
          kind: 'error',
          code: 'new-project-failed',
          message: 'The renderer could not create a new project.',
        }
      } else if (request.action === 'openProject') {
        result = {
          kind: 'error',
          code: 'open-project-failed',
          message: 'The renderer could not open a project.',
        }
      } else if (request.action === 'importModel') {
        result = {
          kind: 'error',
          code: 'import-model-failed',
          message: 'The renderer could not import the model.',
        }
      } else if (request.action === 'insertComponent') {
        result = {
          kind: 'error',
          code: 'insert-component-failed',
          message: 'The renderer could not insert the component.',
        }
      } else if (request.action === 'assignNormalMap') {
        result = {
          kind: 'error',
          code: 'assign-normal-map-failed',
          message: 'The renderer could not assign the normal map.',
        }
      } else if (request.action === 'bakeNormals') {
        result = {
          kind: 'error',
          code: 'bake-failed',
          message: 'The renderer could not answer the bake request.',
        }
      } else {
        result = {
          kind: 'error',
          code: 'incompatible',
          message: errorMessage(cause, 'The renderer could not answer the scene request.'),
        }
      }
    }

    if (disposed || (request.action === 'inspect' && now() >= request.expiresAt)) {
      return
    }
    void invoke('scene_reply', {
      registrationId: state.registrationId,
      projectGeneration: state.projectGeneration,
      attachmentId: request.attachmentId,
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
      stateEvents += 1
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

    const dispatchedGeneration = getGeneration()
    const previousStateEvents = stateEvents
    let snapshot: SceneStateSnapshot
    try {
      snapshot = (await invoke('scene_subscribe', {
        projectGeneration: dispatchedGeneration,
        projectName,
        onEvent: channel,
      })) as SceneStateSnapshot
    } catch (cause) {
      const message = errorMessage(cause, 'Could not register this window for scene access.')
      publish({ status: 'error', error: message })
      throw new Error(message)
    }
    // A replacement can happen while the registration round trip is pending.
    // `projectChanged` records the newest identity locally but cannot notify
    // Rust until `registrationId` exists, so never let the old registration
    // snapshot publish over it. Adopt the registration id, preserve the newest
    // requested identity, then reconcile Rust.
    const latestGeneration = getGeneration()
    const latestProjectName = requestedName ?? projectName
    const registrationIsStale = snapshot.projectGeneration < latestGeneration
    // The ordered event channel may have delivered a newer grant already; if so
    // keep it instead of the registration snapshot's grant.
    const keepCurrentGrant =
      registrationIsStale || stateEvents !== previousStateEvents
    publish({
      status: 'ready',
      registrationId: snapshot.registrationId,
      projectGeneration: latestGeneration,
      projectName: latestProjectName,
      activeGrant: keepCurrentGrant ? state.activeGrant : snapshot.activeGrant,
      error: null,
    })
    if (!keepCurrentGrant) {
      adoptAccess(
        snapshotGrants(snapshot),
        snapshot.delegatedWriteOwner ?? null,
      )
    }
    if (snapshot.projectGeneration !== latestGeneration) {
      await projectChanged(latestGeneration, latestProjectName)
    }
    return snapshot
  }

  async function projectChanged(
    projectGeneration: number,
    projectName: string,
  ): Promise<void> {
    if (projectGeneration !== state.projectGeneration) {
      abortActiveApplies()
      clearAccessState()
      clearInspectionCache()
    }
    requestedGeneration = projectGeneration
    requestedName = projectName
    if (state.registrationId === null) {
      publish({
        projectGeneration,
        projectName,
        activeGrant:
          projectGeneration === state.projectGeneration
            ? state.activeGrant
            : null,
      })
      return
    }
    const registrationId = state.registrationId
    // Clear the active grant before asking Rust to advance the generation.
    publish({
      projectGeneration,
      projectName,
      activeGrant: projectGeneration === state.projectGeneration ? state.activeGrant : null,
    })
    const previousStateEvents = stateEvents
    try {
      const snapshot = (await invoke('scene_project_changed', {
        registrationId,
        projectGeneration,
        projectName,
      })) as SceneStateSnapshot
      if (stateEvents === previousStateEvents) {
        acceptSnapshot(snapshot)
      }
    } catch (cause) {
      publish({
        error: errorMessage(cause, 'Could not update the scene project generation.'),
      })
      throw cause
    }
  }

  async function projectNameChanged(projectName: string): Promise<void> {
    requestedName = projectName
    if (state.registrationId === null) {
      if (state.projectName !== projectName) {
        publish({ projectName })
      }
      return
    }
    if (state.projectName === projectName) {
      return
    }
    await projectChanged(state.projectGeneration, projectName)
  }

  async function revoke(grantId: string): Promise<SceneStateSnapshot> {
    const registrationId = state.registrationId
    if (registrationId === null) {
      throw new Error('This window is not registered for scene access.')
    }
    const generation = state.projectGeneration
    clearInspectionCache()
    abortActiveApplies()
    activeGrants.filter(grant => grant.grantId === grantId).forEach(releaseJobs)
    activeGrants = activeGrants.filter((grant) => grant.grantId !== grantId)
    if (writeOwner?.grantId === grantId) {
      writeOwner = null
    }
    if (state.activeGrant?.grantId === grantId) {
      publish({ activeGrant: null })
    }
    const previousStateEvents = stateEvents
    const snapshot = (await invoke('scene_revoke', {
      registrationId,
      projectGeneration: generation,
      grantId,
    })) as SceneStateSnapshot
    // The ordered event channel may have delivered a newer grant already.
    if (stateEvents === previousStateEvents) {
      acceptSnapshot(snapshot)
    }
    return snapshot
  }

  async function unsubscribeScene(): Promise<void> {
    const registrationId = state.registrationId
    if (registrationId === null) {
      return
    }
    clearAccessState()
    clearInspectionCache()
    publish({
      status: 'idle',
      registrationId: null,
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
    revoke,
    unsubscribeScene() {
      disposed = true
      abortActiveApplies()
      clearAccessState()
      handledRequests.clear()
      listeners.clear()
      return unsubscribeScene()
    },
  }
}
