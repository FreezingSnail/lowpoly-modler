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
  documentId?: number
  reason?: string
  lastSeq?: number
}

export interface AsepriteUpdate {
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
  sendSeed(width: number, height: number, pixels: Uint8Array): Promise<void>
  setPaused(paused: boolean): Promise<void>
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
    async sendSeed(width, height, pixels) {
      await invoke('texture_send_seed', {
        link: { width, height, pixels: [...pixels] },
      })
    },
    async setPaused(paused) {
      await invoke('texture_set_paused', { paused })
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
