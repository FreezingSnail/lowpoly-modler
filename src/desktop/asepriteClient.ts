/**
 * Renderer half of the Aseprite texture link.
 *
 * Tauri owns the loopback WebSocket endpoint and pairing token. This adapter
 * starts/stops pairing, subscribes to ordered status/frame events, drains the
 * newest accepted RGBA snapshot, and exposes only the commands Paint needs.
 */

import { Channel, invoke as tauriInvoke } from '@tauri-apps/api/core'

export type AsepriteLinkState =
  | 'idle'
  | 'pairing'
  | 'connected'
  | 'linked'
  | 'paused'
  | 'disconnected'

export interface AsepritePairingInfo {
  url: string
  code: string
  protocolVersion: number
  maxTextureBytes: number
  expiresInMs: number
}

export interface AsepriteStatus {
  state: AsepriteLinkState
  expiresAtMs?: number
  width?: number
  height?: number
  /** Host-generated opaque session id of the attached peer, when paired. */
  sessionId?: string
  /** Display name the connected app announced in its hello. */
  clientName?: string
  documentId?: number
  reason?: string
  lastSeq?: number
}

export interface AsepriteUpdate {
  sessionId: string
  seq: number
  width: number
  height: number
  checksum: number
  byteLength: number
  bytes: number[]
  receivedAtMs: number
}

export type AsepriteEvent =
  | { type: 'status'; status: AsepriteStatus }
  | {
      type: 'frame'
      sessionId: string
      seq: number
      width: number
      height: number
      byteLength: number
      checksum: number
    }
  | { type: 'error'; code: string; message: string }

export interface AsepriteChannel<T> {
  onmessage: ((message: T) => void) | null
}

export interface AsepriteClientOptions {
  invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>
  createChannel?: <T>() => AsepriteChannel<T>
  onUpdate?: (update: AsepriteUpdate) => void
  onError?: (code: string, message: string) => void
}

export interface AsepriteClient {
  startPairing(): Promise<AsepritePairingInfo>
  stopPairing(): Promise<void>
  status(): Promise<AsepriteStatus>
  sendSeed(
    width: number,
    height: number,
    pixels: Uint8Array,
    meta?: { name?: string; shared?: boolean },
  ): Promise<void>
  setPaused(paused: boolean, reason?: string): Promise<void>
  /**
   * Report the final disposition of one accepted frame. The host sends the
   * peer its `frame-ack` only from this call, never on transport receipt.
   */
  ackUpdate(
    sessionId: string,
    seq: number,
    outcome: 'applied' | 'unchanged',
  ): Promise<void>
  /**
   * End the session with a published terminal status/fault (for example a
   * layout or project change detected by the coordinator).
   */
  endSession(state: 'paused' | 'disconnected', reason: string): Promise<void>
  takeUpdate(): Promise<AsepriteUpdate | null>
  subscribe(listener: (event: AsepriteEvent) => void): () => void
  dispose(): Promise<void>
}

function defaultInvoke(
  command: string,
  args?: Record<string, unknown>,
): Promise<unknown> {
  return tauriInvoke(command, args)
}

function defaultChannel<T>(): AsepriteChannel<T> {
  return new Channel<T>() as unknown as AsepriteChannel<T>
}

function normalizeUpdate(value: unknown): AsepriteUpdate | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const record = value as Record<string, unknown>
  const bytes = record.bytes
  if (
    !Array.isArray(bytes) ||
    typeof record.seq !== 'number' ||
    typeof record.width !== 'number' ||
    typeof record.height !== 'number' ||
    typeof record.checksum !== 'number'
  ) {
    return null
  }
  return {
    sessionId: (record.sessionId as string) ?? '',
    seq: record.seq,
    width: record.width,
    height: record.height,
    checksum: record.checksum,
    byteLength: (record.byteLength as number) ?? bytes.length,
    bytes: bytes as number[],
    receivedAtMs: (record.receivedAtMs as number) ?? 0,
  }
}

export function createAsepriteClient(
  options: AsepriteClientOptions = {},
): AsepriteClient {
  const {
    invoke = defaultInvoke,
    createChannel = defaultChannel,
    onUpdate,
    onError,
  } = options
  const listeners = new Set<(event: AsepriteEvent) => void>()
  let channel: AsepriteChannel<AsepriteEvent> | null = null
  let disposed = false

  function emit(event: AsepriteEvent): void {
    for (const listener of listeners) {
      listener(event)
    }
  }

  async function drainUpdate(): Promise<AsepriteUpdate | null> {
    const update = normalizeUpdate(
      await invoke('texture_take_update').catch(() => null),
    )
    if (update !== null) {
      onUpdate?.(update)
    }
    return update
  }

  async function ensureChannel(): Promise<void> {
    if (channel !== null || disposed) {
      return
    }
    const created = createChannel<AsepriteEvent>()
    channel = created
    created.onmessage = (event) => {
      if (disposed) {
        return
      }
      emit(event)
      if (event.type === 'frame') {
        void drainUpdate()
      } else if (event.type === 'error') {
        onError?.(event.code, event.message)
      }
    }
    await invoke('texture_subscribe', { channel: created })
  }

  async function subscribe(
    listener: (event: AsepriteEvent) => void,
  ): Promise<() => void> {
    listeners.add(listener)
    await ensureChannel()
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    async startPairing() {
      await ensureChannel()
      const info = (await invoke('texture_start_pairing')) as AsepritePairingInfo
      return info
    },
    async stopPairing() {
      await invoke('texture_stop_pairing')
    },
    async status() {
      return (await invoke('texture_status')) as AsepriteStatus
    },
    async sendSeed(width, height, pixels, meta) {
      await invoke('texture_send_seed', {
        link: {
          width,
          height,
          pixels: [...pixels],
          name: meta?.name ?? null,
          shared: meta?.shared ?? null,
        },
      })
    },
    async setPaused(paused, reason) {
      await invoke('texture_set_paused', { paused, reason: reason ?? null })
    },
    async ackUpdate(sessionId, seq, outcome) {
      await invoke('texture_ack_update', { sessionId, seq, outcome })
    },
    async endSession(state, reason) {
      await invoke('texture_end_session', { state, reason })
    },
    async takeUpdate() {
      return drainUpdate()
    },
    subscribe(listener) {
      void subscribe(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    async dispose() {
      disposed = true
      listeners.clear()
      channel = null
      await invoke('texture_stop_pairing').catch(() => undefined)
    },
  }
}

/** Generic names for the shared external-texture boundary. Aseprite is one
 * client of protocol v1; these aliases keep the UI and App free of any
 * single editor's name. */
export type ExternalTextureLinkState = AsepriteLinkState
export type ExternalTexturePairingInfo = AsepritePairingInfo
export type ExternalTextureStatus = AsepriteStatus
export type ExternalTextureUpdate = AsepriteUpdate
export type ExternalTextureEvent = AsepriteEvent
export type ExternalTextureClient = AsepriteClient
export const createExternalTextureClient: typeof createAsepriteClient =
  createAsepriteClient
