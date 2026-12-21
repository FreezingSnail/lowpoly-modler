import { describe, expect, it, vi } from 'vitest'

import { MAX_BRIDGE_MESSAGE_BYTES, normalizeBridgeEndpoint } from './bridgeProtocol'
import {
  createBridgeClient,
  type BridgeWebSocket,
} from './bridgeClient'
import type { LiveEditorApi } from './liveEditorApi'
import { createLiveEditorApi } from './liveEditorApi'
import { EditorSession } from '../editor/session'
import { createSampleDocument } from '../editor/document.fixtures'
import type { ProjectDocument } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import type { EditBatchResult, SceneInspection } from './editDsl'

const INSPECTION: SceneInspection = {
  revision: 3,
  selection: { partIds: ['part-a'], groupIds: [], faceIds: [] },
  groups: [],
  parts: [],
  faces: [],
}

class FakeSocket implements BridgeWebSocket {
  readonly sent: string[] = []
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null

  send(data: string): void {
    this.sent.push(data)
  }

  close(code = 1000, reason = ''): void {
    this.onclose?.({ code, reason })
  }

  open(): void {
    this.onopen?.({})
  }

  receive(value: unknown): void {
    this.onmessage?.({
      data: typeof value === 'string' ? value : JSON.stringify(value),
    })
  }

  last(): Record<string, unknown> {
    const value = this.sent[this.sent.length - 1]
    if (value === undefined) {
      throw new Error('no message sent')
    }
    return JSON.parse(value) as Record<string, unknown>
  }
}

function fakeApi(executeResult?: EditBatchResult): {
  api: LiveEditorApi
  inspect: ReturnType<typeof vi.fn>
  execute: ReturnType<typeof vi.fn>
} {
  const inspect = vi.fn(() => INSPECTION)
  const execute = vi.fn(
    () =>
      executeResult ?? {
        ok: true,
        revision: 4,
        affected: { partIds: ['part-a'], faceIds: [] },
        label: 'resize',
      },
  )
  return {
    api: { inspect, execute } as unknown as LiveEditorApi,
    inspect,
    execute,
  }
}

function setup(api: LiveEditorApi = fakeApi().api) {
  const sockets: FakeSocket[] = []
  const client = createBridgeClient({
    api,
    createWebSocket: () => {
      const socket = new FakeSocket()
      sockets.push(socket)
      return socket
    },
  })
  return { client, socket: () => sockets[sockets.length - 1], sockets }
}

function welcome(socket: FakeSocket, code = 'pair-code-1'): void {
  socket.open()
  socket.receive({
    type: 'welcome',
    protocolVersion: 1,
    tabId: 'tab-1',
    pairingCode: code,
    pairingExpiresAt: Date.now() + 120_000,
  })
}

describe('bridge endpoint validation', () => {
  it('accepts only loopback /browser websocket URLs', () => {
    expect(normalizeBridgeEndpoint('ws://127.0.0.1:8787')).toBe(
      'ws://127.0.0.1:8787/browser',
    )
    expect(normalizeBridgeEndpoint('ws://localhost:8787/browser')).toBe(
      'ws://localhost:8787/browser',
    )
    expect(normalizeBridgeEndpoint('wss://[::1]:8787/browser')).toBe(
      'wss://[::1]:8787/browser',
    )

    expect(normalizeBridgeEndpoint('ws://evil.example:8787/browser')).toBeNull()
    expect(normalizeBridgeEndpoint('https://127.0.0.1:8787/browser')).toBeNull()
    expect(normalizeBridgeEndpoint('ws://127.0.0.1:8787/cli')).toBeNull()
    expect(
      normalizeBridgeEndpoint('ws://user:pass@127.0.0.1:8787/browser'),
    ).toBeNull()
    expect(
      normalizeBridgeEndpoint('ws://127.0.0.1:8787/browser?token=x'),
    ).toBeNull()
  })

  it('reports a clear error instead of connecting to a non-loopback URL', () => {
    const { client, sockets } = setup()
    client.connect('ws://evil.example/browser')
    expect(sockets).toHaveLength(0)
    expect(client.getState()).toMatchObject({
      status: 'disconnected',
      error: expect.stringContaining('localhost'),
    })
  })
})

describe('bridge client lifecycle', () => {
  it('connects outbound, waits for a welcome, and shows the pairing code', () => {
    const { client, socket } = setup()
    client.connect('ws://127.0.0.1:8787/browser')

    expect(client.getState().status).toBe('connecting')
    expect(client.getState().endpoint).toBe('ws://127.0.0.1:8787/browser')

    welcome(socket())
    expect(client.getState()).toMatchObject({
      status: 'connected',
      tabId: 'tab-1',
      pairingCode: 'pair-code-1',
      client: null,
      error: null,
    })

    socket().receive({
      type: 'pairing-code',
      code: 'next-code',
      expiresAt: 42,
    })
    expect(client.getState()).toMatchObject({
      pairingCode: 'next-code',
      pairingExpiresAt: 42,
    })
  })

  it('detects protocol mismatch and closes the connection', () => {
    const { client, socket } = setup()
    client.connect()
    socket().open()
    socket().receive({ type: 'welcome', protocolVersion: 2, tabId: 'tab-1' })

    expect(client.getState()).toMatchObject({
      status: 'disconnected',
      error: expect.stringContaining('protocol version'),
    })
  })

  it('clears tab state on close and never auto-reconnects', () => {
    const { client, socket, sockets } = setup()
    client.connect()
    welcome(socket())

    socket().close(1006, 'lost')

    expect(client.getState()).toMatchObject({
      status: 'disconnected',
      tabId: null,
      pairingCode: null,
      client: null,
      error: expect.stringContaining('code 1006'),
    })
    expect(sockets).toHaveLength(1)
  })

  it('disconnects explicitly and can connect again with a new tab', () => {
    const { client, socket, sockets } = setup()
    client.connect()
    welcome(socket())
    client.disconnect()
    expect(client.getState()).toMatchObject({
      status: 'disconnected',
      tabId: null,
      error: null,
    })

    client.connect()
    expect(sockets).toHaveLength(2)
    welcome(socket(), 'second-code')
    expect(client.getState()).toMatchObject({
      status: 'connected',
      tabId: 'tab-1',
      pairingCode: 'second-code',
    })
  })

  it('updates paired client state and sends revoke/new-code controls', () => {
    const { client, socket } = setup()
    client.connect()
    welcome(socket())

    socket().receive({
      type: 'client-paired',
      client: { id: 'cli-1', name: 'OpenCode' },
    })
    expect(client.getState()).toMatchObject({
      client: { id: 'cli-1', name: 'OpenCode' },
      pairingCode: null,
    })

    client.revokeClient()
    expect(socket().last()).toEqual({
      type: 'revoke-client',
      clientId: 'cli-1',
    })

    socket().receive({ type: 'client-disconnected', clientId: 'cli-1' })
    expect(client.getState().client).toBeNull()

    client.requestPairingCode()
    expect(socket().last()).toEqual({ type: 'new-pairing-code' })
  })

  it('answers pings and ignores unknown messages', () => {
    const { client, socket } = setup()
    client.connect()
    welcome(socket())
    socket().receive({ type: 'ping' })
    expect(socket().last()).toEqual({ type: 'pong' })

    socket().receive({ type: 'mystery' })
    expect(client.getState().error).toContain('unknown message')
  })
})

describe('bridge request handling', () => {
  it('returns a live inspection for the tab request', () => {
    const { api, inspect } = fakeApi()
    const { client, socket } = setup(api)
    client.connect()
    welcome(socket())

    socket().receive({
      type: 'request',
      requestId: 'req-1',
      action: 'inspect',
    })

    expect(inspect).toHaveBeenCalledTimes(1)
    expect(socket().last()).toEqual({
      type: 'inspect-result',
      requestId: 'req-1',
      inspection: INSPECTION,
    })
  })

  it('forwards the unchanged DSL batch to the live API', () => {
    const result: EditBatchResult = {
      ok: true,
      revision: 9,
      affected: { partIds: ['part-a'], faceIds: [] },
      label: 'resize',
    }
    const { api, execute } = fakeApi(result)
    const { client, socket } = setup(api)
    client.connect()
    welcome(socket())

    const batch = {
      dslVersion: 1,
      baseRevision: 8,
      commands: [
        { type: 'resize-part', partId: 'part-a', axis: 'y', factor: 2 },
      ],
    }
    socket().receive({
      type: 'request',
      requestId: 'req-2',
      action: 'execute',
      batch,
    })

    expect(execute).toHaveBeenCalledWith(batch)
    expect(socket().last()).toEqual({
      type: 'apply-result',
      requestId: 'req-2',
      result,
    })
  })

  it('reports oversized results instead of exceeding the wire limit', () => {
    const api: LiveEditorApi = {
      inspect: () => ({
        ...INSPECTION,
        selection: {
          partIds: ['x'.repeat(MAX_BRIDGE_MESSAGE_BYTES)],
          groupIds: [],
          faceIds: [],
        },
      }),
      execute: () => {
        throw new Error('not used')
      },
      inspectDetails: () => {
        throw new Error('not used')
      },
      renderScene: async () => {
        throw new Error('not used')
      },
      exportScene: async () => {
        throw new Error('not used')
      },
      saveProject: async () => {
        throw new Error('not used')
      },
      snapshotProject: async () => {
        throw new Error('not used')
      },
      newProject: async () => {
        throw new Error('not used')
      },
      openProject: async () => {
        throw new Error('not used')
      },
      importModel: async () => {
        throw new Error('not used')
      },
      insertComponent: async () => {
        throw new Error('not used')
      },
      assignNormalMap: async () => {
        throw new Error('not used')
      },
      cameraView: () => { throw new Error('not used') },
      createCheckpoint: () => {
        throw new Error('not used')
      },
      listCheckpoints: () => {
        throw new Error('not used')
      },
      restoreCheckpoint: () => {
        throw new Error('not used')
      },
      removeCheckpoint: () => {
        throw new Error('not used')
      },
      executeAsync: async () => {
        throw new Error('not used')
      },
      frameNodes: () => {
        throw new Error('not used')
      },
      restoreView: () => {
        throw new Error('not used')
      },
      bakeSurfaceNormals: () => {
        throw new Error('not used')
      },
    }
    const { client, socket } = setup(api)
    client.connect()
    welcome(socket())

    socket().receive({
      type: 'request',
      requestId: 'req-3',
      action: 'inspect',
    })

    expect(socket().last()).toMatchObject({
      type: 'request-error',
      requestId: 'req-3',
      code: 'too-large',
    })
  })

  it('turns API exceptions into a structured request error', () => {
    const api: LiveEditorApi = {
      inspect: () => {
        throw new Error('scene exploded')
      },
      execute: () => {
        throw new Error('not used')
      },
      inspectDetails: () => {
        throw new Error('not used')
      },
      renderScene: async () => {
        throw new Error('not used')
      },
      exportScene: async () => {
        throw new Error('not used')
      },
      saveProject: async () => {
        throw new Error('not used')
      },
      snapshotProject: async () => {
        throw new Error('not used')
      },
      newProject: async () => {
        throw new Error('not used')
      },
      openProject: async () => {
        throw new Error('not used')
      },
      importModel: async () => {
        throw new Error('not used')
      },
      insertComponent: async () => {
        throw new Error('not used')
      },
      assignNormalMap: async () => {
        throw new Error('not used')
      },
      cameraView: () => { throw new Error('not used') },
      createCheckpoint: () => {
        throw new Error('not used')
      },
      listCheckpoints: () => {
        throw new Error('not used')
      },
      restoreCheckpoint: () => {
        throw new Error('not used')
      },
      removeCheckpoint: () => {
        throw new Error('not used')
      },
      executeAsync: async () => {
        throw new Error('not used')
      },
      frameNodes: () => {
        throw new Error('not used')
      },
      restoreView: () => {
        throw new Error('not used')
      },
      bakeSurfaceNormals: () => {
        throw new Error('not used')
      },
    }
    const { client, socket } = setup(api)
    client.connect()
    welcome(socket())

    socket().receive({
      type: 'request',
      requestId: 'req-4',
      action: 'inspect',
    })

    expect(socket().last()).toEqual({
      type: 'request-error',
      requestId: 'req-4',
      code: 'bridge-error',
      message: 'scene exploded',
    })
  })

  it('does not answer requests while disconnected', () => {
    const { api, inspect } = fakeApi()
    const { client, socket } = setup(api)
    client.connect()
    welcome(socket())
    client.disconnect()

    socket().receive({
      type: 'request',
      requestId: 'req-5',
      action: 'inspect',
    })
    expect(inspect).not.toHaveBeenCalled()
  })

  it('reports malformed and oversized server messages without throwing', () => {
    const { client, socket } = setup()
    client.connect()
    welcome(socket())

    socket().receive('{')
    expect(client.getState().error).toBe('Bridge sent malformed JSON')

    socket().receive('x'.repeat(MAX_BRIDGE_MESSAGE_BYTES + 1))
    expect(client.getState().error).toContain('oversized')
  })
})

function bridgeInspection(document: ProjectDocument): SceneInspection {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  const { client, socket } = setup(api)
  client.connect()
  welcome(socket())

  socket().receive({
    type: 'request',
    requestId: 'req-detail',
    action: 'inspect',
  })

  const message = socket().last()
  expect(message.type).toBe('inspect-result')
  return message.inspection as SceneInspection
}

describe('legacy bridge default inspection', () => {
  it('stays byte-identical and under the wire cap with a large clip list', () => {
    const clips: AnimationClip[] = Array.from({ length: 10_000 }, (_, index) => ({
      id: `clip-${index}`,
      name: `Authored clip ${index}`,
      endFrame: 1000,
      loop: false,
      tracks: [],
    }))
    const rawClipBytes = new TextEncoder().encode(
      JSON.stringify(clips),
    ).byteLength
    expect(rawClipBytes).toBeGreaterThan(MAX_BRIDGE_MESSAGE_BYTES)

    const plain = bridgeInspection(createSampleDocument())
    const dense = bridgeInspection({
      ...createSampleDocument(),
      clips,
    })

    expect(JSON.stringify(dense)).toBe(JSON.stringify(plain))
    const wireBytes = new TextEncoder().encode(
      JSON.stringify({
        type: 'inspect-result',
        requestId: 'req-detail',
        inspection: dense,
      }),
    ).byteLength
    expect(wireBytes).toBeLessThan(MAX_BRIDGE_MESSAGE_BYTES)
  })
})
