import { describe, expect, it, vi } from 'vitest'
import {
  createAsepriteClient,
  type AsepriteChannel,
  type AsepriteEvent,
  type AsepriteUpdate,
} from './asepriteClient'

function fakeTransport() {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = []
  let pendingUpdate: AsepriteUpdate | null = null
  const channel: AsepriteChannel<AsepriteEvent> = { onmessage: null }
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args })
    if (command === 'texture_start_pairing') {
      return {
        url: 'ws://127.0.0.1:5555/lowpoly-texture/v1',
        code: 'LPM1:5555:token',
        protocolVersion: 1,
        maxTextureBytes: 1024,
        expiresInMs: 120000,
      }
    }
    if (command === 'texture_status') {
      return { state: 'idle' }
    }
    if (command === 'texture_take_update') {
      return pendingUpdate
    }
    return undefined
  })
  return {
    calls,
    channel,
    invoke,
    setUpdate(update: AsepriteUpdate | null) {
      pendingUpdate = update
    },
    send(event: AsepriteEvent) {
      channel.onmessage?.(event)
    },
  }
}

describe('Aseprite desktop client', () => {
  it('subscribes once, starts pairing and exposes the code', async () => {
    const transport = fakeTransport()
    const client = createAsepriteClient({
      invoke: transport.invoke,
      createChannel: <T,>() => transport.channel as AsepriteChannel<T>,
    })
    const info = await client.startPairing()
    expect(info.code).toBe('LPM1:5555:token')
    expect(transport.calls.map((call) => call.command)).toEqual([
      'texture_subscribe',
      'texture_start_pairing',
    ])
    expect(transport.calls[0].args?.channel).toBe(transport.channel)
    await client.startPairing()
    expect(
      transport.calls.filter((call) => call.command === 'texture_subscribe'),
    ).toHaveLength(1)
  })

  it('drains the newest snapshot when a frame event arrives', async () => {
    const transport = fakeTransport()
    const updates: AsepriteUpdate[] = []
    const client = createAsepriteClient({
      invoke: transport.invoke,
      createChannel: <T,>() => transport.channel as AsepriteChannel<T>,
      onUpdate: (update) => updates.push(update),
    })
    await client.startPairing()
    const update: AsepriteUpdate = {
      sessionId: 'session-1',
      seq: 4,
      width: 2,
      height: 2,
      checksum: 123,
      byteLength: 16,
      bytes: new Array(16).fill(7),
      receivedAtMs: 99,
    }
    transport.setUpdate(update)
    transport.send({
      type: 'frame',
      sessionId: 'session-1',
      seq: 4,
      width: 2,
      height: 2,
      byteLength: 16,
      checksum: 123,
    })
    await vi.waitFor(() => expect(updates).toHaveLength(1))
    expect(updates[0]).toEqual(update)
    expect(
      transport.calls.filter((call) => call.command === 'texture_take_update'),
    ).toHaveLength(1)
  })

  it('forwards seed bytes and pause state through Tauri commands', async () => {
    const transport = fakeTransport()
    const client = createAsepriteClient({
      invoke: transport.invoke,
      createChannel: <T,>() => transport.channel as AsepriteChannel<T>,
    })
    await client.startPairing()
    const pixels = Uint8Array.from([1, 2, 3, 4])
    await client.sendSeed(1, 1, pixels)
    await client.setPaused(true)
    await client.ackUpdate('session-1', 4, 'applied')
    await client.stopPairing()
    expect(transport.calls).toContainEqual({
      command: 'texture_ack_update',
      args: { sessionId: 'session-1', seq: 4, outcome: 'applied' },
    })
    expect(transport.calls).toContainEqual({
      command: 'texture_send_seed',
      args: { link: { width: 1, height: 1, pixels: [1, 2, 3, 4], name: null, shared: null } },
    })
    expect(transport.calls).toContainEqual({
      command: 'texture_set_paused',
      args: { paused: true, reason: null },
    })
    expect(transport.calls).toContainEqual({
      command: 'texture_stop_pairing',
      args: undefined,
    })
  })
})
