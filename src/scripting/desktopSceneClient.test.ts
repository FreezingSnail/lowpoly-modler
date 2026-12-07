import { describe, expect, it, vi } from 'vitest'
import { InspectionError } from './editDsl'
import type { LiveEditorApi } from './liveEditorApi'
import {
  createDesktopSceneClient,
  type SceneChannel,
  type SceneEvent,
  type SceneRequestEvent,
  type SceneStateSnapshot,
} from './desktopSceneClient'

function snapshot(overrides: Partial<SceneStateSnapshot> = {}): SceneStateSnapshot {
  return {
    registrationId: 'registration-1',
    projectGeneration: 1,
    projectName: 'Project',
    pending: [],
    activeGrant: {
      grantId: 'grant-1',
      attachmentId: 'attachment-1',
      clientName: 'modler-mcp',
      projectGeneration: 1,
    },
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => {
    resolve = next
  })
  return { promise, resolve }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function setup(options: { generation?: () => number } = {}) {
  let channel: SceneChannel<SceneEvent> | null = null
  const calls: Array<{ command: string; args: Record<string, unknown> }> = []
  const snapshots = [snapshot()]
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args: args ?? {} })
    if (command === 'scene_subscribe') {
      return snapshots.shift() ?? snapshot()
    }
    if (command === 'scene_project_changed') {
      return snapshot({
        projectGeneration: args?.projectGeneration as number,
        projectName: args?.projectName as string,
        activeGrant: null,
      })
    }
    return snapshot({ activeGrant: null })
  })
  const inspect = vi.fn(() => ({ revision: 7, parts: [], groups: [], faces: [] }))
  const inspectDetails = vi.fn((_query: unknown) => ({
    kind: 'clips',
    revision: 7,
    fps: 24,
    items: [],
    nextCursor: null,
  }))
  const execute = vi.fn((): unknown => ({
    ok: true,
    revision: 8,
    affected: { partIds: [], faceIds: [] },
    label: null,
  }))
  const api = { inspect, inspectDetails, execute } as unknown as LiveEditorApi
  const client = createDesktopSceneClient({
    api,
    getGeneration: options.generation ?? (() => 1),
    invoke: invoke as never,
    createChannel: <T,>() => {
      channel = { onmessage: null } as SceneChannel<SceneEvent>
      return channel as unknown as SceneChannel<T>
    },
    now: () => 1_000,
  })
  const emit = (event: SceneEvent): void => {
    channel?.onmessage?.(event)
  }
  return { client, invoke, inspect, inspectDetails, execute, emit, calls }
}

function requestEvent(
  overrides: Partial<SceneRequestEvent> = {},
): SceneEvent {
  return {
    type: 'request',
    request: {
      requestId: 'request-1',
      attachmentId: 'attachment-1',
      grantId: 'grant-1',
      action: 'inspect',
      expiresAt: 5_000,
      ...overrides,
    },
  }
}

describe('desktop scene client', () => {
  it('dispatches one valid request once and replies exactly once', async () => {
    const { client, invoke, inspect, emit, calls } = setup()
    await client.subscribeScene('Project')
    emit(requestEvent())
    emit(requestEvent())
    await flush()

    expect(inspect).toHaveBeenCalledTimes(1)
    const replies = calls.filter((call) => call.command === 'scene_reply')
    expect(replies).toHaveLength(1)
    expect(replies[0].args.requestId).toBe('request-1')
    expect(replies[0].args.projectGeneration).toBe(1)
    expect(replies[0].args.result).toEqual({
      kind: 'result',
      data: { revision: 7, parts: [], groups: [], faces: [] },
    })
    expect(invoke).toHaveBeenCalledWith(
      'scene_subscribe',
      expect.objectContaining({ projectGeneration: 1, projectName: 'Project' }),
    )
  })

  it('does not call the editor for a wrong generation or an old grant', async () => {
    let generation = 1
    const { client, inspect, execute, emit, calls } = setup({
      generation: () => generation,
    })
    await client.subscribeScene('Project')

    generation = 2
    emit(requestEvent())
    await flush()
    expect(inspect).not.toHaveBeenCalled()
    expect(
      calls.find((call) => call.command === 'scene_reply')?.args.result,
    ).toMatchObject({ kind: 'error', code: 'access-denied' })

    generation = 1
    emit(requestEvent({ requestId: 'old', grantId: 'old-grant' }))
    emit(
      requestEvent({
        requestId: 'apply-old',
        grantId: 'old-grant',
        action: 'apply',
        batch: { dslVersion: 1, baseRevision: 7, commands: [] },
      }),
    )
    await flush()
    expect(inspect).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('clears the active grant before notifying Rust on replacement', async () => {
    const pending = deferred<SceneStateSnapshot>()
    const { client, invoke } = setup()
    await client.subscribeScene('Project')
    expect(client.getState().activeGrant?.grantId).toBe('grant-1')

    invoke.mockImplementationOnce(async () => pending.promise)
    const replacing = client.projectChanged(2, 'Next')
    expect(client.getState().activeGrant).toBeNull()
    expect(client.getState().projectGeneration).toBe(2)
    expect(invoke).toHaveBeenLastCalledWith('scene_project_changed', {
      registrationId: 'registration-1',
      projectGeneration: 2,
      projectName: 'Next',
    })
    pending.resolve(snapshot({ projectGeneration: 2, activeGrant: null }))
    await replacing
  })

  it('keeps the old grant when no replacement is reported (failed open)', async () => {
    const { client } = setup()
    await client.subscribeScene('Project')
    expect(client.getState().activeGrant?.grantId).toBe('grant-1')
  })

  it('ignores a late request after revoke and cleans up listeners', async () => {
    const { client, inspect, emit, calls } = setup()
    const listener = vi.fn()
    client.subscribe(listener)
    await client.subscribeScene('Project')
    await client.revoke('grant-1')
    expect(client.getState().activeGrant).toBeNull()

    emit(requestEvent())
    await flush()
    expect(inspect).not.toHaveBeenCalled()

    await client.unsubscribeScene()
    expect(
      calls.some((call) => call.command === 'scene_unsubscribe'),
    ).toBe(true)
    const count = listener.mock.calls.length
    emit(requestEvent())
    expect(listener.mock.calls.length).toBe(count)
  })

  it('preserves canonical edit rejection codes', async () => {
    const { client, execute, emit, calls } = setup()
    execute.mockReturnValue({
      ok: false,
      code: 'stale-revision',
      revision: 9,
      issues: [],
    })
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'apply',
        batch: { dslVersion: 1, baseRevision: 7, commands: [] },
      }),
    )
    await flush()
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: { ok: false, code: 'stale-revision', revision: 9, issues: [] },
    })
  })

  it('routes an explicit inspection query to inspectDetails', async () => {
    const { client, inspect, inspectDetails, emit, calls } = setup()
    await client.subscribeScene('Project')
    const query = { kind: 'face-paint', faceId: 'part-sign-face-front' }
    emit(requestEvent({ query }))
    await flush()

    expect(inspect).not.toHaveBeenCalled()
    expect(inspectDetails).toHaveBeenCalledTimes(1)
    expect(inspectDetails).toHaveBeenCalledWith(query)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        kind: 'clips',
        revision: 7,
        fps: 24,
        items: [],
        nextCursor: null,
      },
    })
  })

  it('maps a typed detail failure without leaking the query or message', async () => {
    const { client, inspectDetails, emit, calls } = setup()
    inspectDetails.mockImplementationOnce(() => {
      throw new InspectionError('unknown-clip', 'raw /secret/path clip-a')
    })
    await client.subscribeScene('Project')
    emit(requestEvent({ query: { kind: 'keys', clipId: 'clip-a' } }))
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'unknown-clip',
      message: 'The inspection query was rejected.',
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('/secret/path')
    expect(JSON.stringify(reply?.args.result)).not.toContain('clip-a')
  })

  it('returns a generic incompatible error for an unexpected detail failure', async () => {
    const { client, inspectDetails, emit, calls } = setup()
    inspectDetails.mockImplementationOnce(() => {
      throw new Error('internal stack /secret/path')
    })
    await client.subscribeScene('Project')
    emit(requestEvent({ query: { kind: 'clips' } }))
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'incompatible',
      message: 'The renderer could not answer the scene request.',
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('internal stack')
    expect(JSON.stringify(reply?.args.result)).not.toContain('/secret/path')
  })

  it('keeps the full inspect fallback message intact', async () => {
    const { client, inspect, emit, calls } = setup()
    inspect.mockImplementationOnce(() => {
      throw new Error('full inspect failed')
    })
    await client.subscribeScene('Project')
    emit(requestEvent())
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'incompatible',
      message: 'full inspect failed',
    })
  })
})
