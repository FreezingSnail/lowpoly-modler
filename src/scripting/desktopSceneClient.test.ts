import { describe, expect, it, vi } from 'vitest'
import { InspectionError } from './editDsl'
import type { LiveEditorApi, LiveEditorExecutionContext } from './liveEditorApi'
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

function setup(
  options: { now?: () => number; generation?: () => number; withoutInspectDetailsAsync?: boolean } = {},
) {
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
  const inspectDetailsAsync = vi.fn(
    async (
      query: unknown,
      _execution?: LiveEditorExecutionContext,
    ): Promise<unknown> => inspectDetails(query),
  )
  const execute = vi.fn((_batch?: unknown): unknown => ({
    ok: true,
    revision: 8,
    affected: { partIds: [], faceIds: [] },
    label: null,
  }))
  const executeAsync = vi.fn(
    async (
      batch: unknown,
      _execution?: LiveEditorExecutionContext,
    ): Promise<unknown> => execute(batch),
  )
  const renderScene = vi.fn(
    async (
      _render?: unknown,
      _execution?: LiveEditorExecutionContext,
    ): Promise<unknown> => ({
      ok: true,
      revision: 7,
      width: 32,
      height: 24,
      png: 'iVBORw0KGgo=',
    }),
  )
  const exportScene = vi.fn(async (): Promise<unknown> => ({
    ok: true,
    revision: 7,
    filename: 'Project.glb',
    mediaType: 'model/gltf-binary',
    byteLength: 4,
    glb: 'Z2xURg==',
  }))
  const saveProject = vi.fn(async (): Promise<unknown> => ({
    ok: true,
    outcome: 'saved',
    revision: 7,
    generation: 'project#1.1.session.0',
    dirty: false,
    savedRevision: 7,
  }))
  const snapshotProject = vi.fn(async (): Promise<unknown> => ({
    ok: true,
    revision: 7,
    generation: 'project#1.1.session.0',
    filename: 'Project.lowpoly',
    mediaType: 'application/zip',
    byteLength: 4,
    bytes: 'UEsDBA==',
  }))
  const newProject = vi.fn(async (): Promise<unknown> => ({
    ok: true,
    outcome: 'created',
    revision: 8,
    generation: 'project#1.2.session.1',
    template: 'prop-starter',
    dirty: false,
    savedRevision: 8,
  }))
  const openProject = vi.fn(async (): Promise<unknown> => ({
    ok: true,
    outcome: 'pending',
    revision: 7,
    generation: 'project#1.1.session.0',
    dirty: false,
    requestId: 'open-1',
  }))
  const importModel = vi.fn(async (): Promise<unknown> => ({
    ok: true,
    outcome: 'pending',
    kind: 'import',
    revision: 7,
    generation: 'project#1.1.session.0',
    dirty: false,
    requestId: 'import-1',
  }))
  const insertComponent = vi.fn(async (): Promise<unknown> => ({
    ok: true,
    outcome: 'pending',
    kind: 'component',
    revision: 7,
    generation: 'project#1.1.session.0',
    dirty: false,
    requestId: 'component-1',
  }))
  const assignNormalMap = vi.fn(async (): Promise<unknown> => ({
    ok: true,
    outcome: 'pending',
    kind: 'normal-map',
    revision: 7,
    generation: 'project#1.1.session.0',
    dirty: false,
    requestId: 'normal-map-1',
  }))
  const cameraView = vi.fn(() => ({ ok: true, revision: 7 }))
  const preflightGeneratedComponent = vi.fn(() => ({kind:'edit-batch-preflight',ok:true,complete:true,revision:7,commandCount:1,chunkCount:1,limits:{maxCommands:64,maxChunks:4,maxExpansionFacesPerCommand:4096,maxGeneratedParts:512,maxGeneratedFaces:12288,maxExpansionWork:32768,maxSmoothWork:32768,maxConformWork:32768},before:{partCount:0,groupCount:0,faceCount:0,vertexCount:0,clipCount:0,textureCount:0,materialCount:0,textureBytes:0},planned:{partCount:0,groupCount:1,faceCount:0,vertexCount:0,clipCount:0,textureCount:0,materialCount:0,textureBytes:0},expansion:{generatedParts:0,generatedFaces:0,generatedVertices:0,work:0},modifierWork:0,affected:{partCount:0,faceCount:0,groupCount:1,clipCount:0,textureCount:0,materialCount:0,cameraCount:0,vertexCount:0,sharedRigChanged:false}}))
  const executeGeneratedComponent = vi.fn(() => ({ok:true,revision:8,affected:{partIds:[],faceIds:[]},label:'generated crate'}))
  const regenerateGeneratedComponent = vi.fn(() => ({ok:true,revision:8,affected:{partIds:[],faceIds:[]},label:'regenerate generated component'}))
  const inspectGeneratedComponent = vi.fn((rootId:string) => ({rootId,revision:8,modelKey:'crate',instanceKey:'crate-1',generatorVersion:'1',packageFingerprint:'f'.repeat(64),counts:{groupCount:1,partCount:0,faceCount:0,vertexCount:0},worldBounds:null}))
  const bakeSurfaceNormals = vi.fn((_value: unknown): Record<string, unknown> => ({
    ok: true,
    action: 'start',
    jobId: 'bake-job-1',
    status: 'running',
    revision: 7,
  }))
  let revision = 7
  let generationToken = 'project#1.1.session.0'
  const api = {
    getInspectionStamp: () => ({ revision, generation: generationToken }),
    inspect,
    inspectDetails,
    ...(options.withoutInspectDetailsAsync ? {} : { inspectDetailsAsync }),
    execute,
    executeAsync,
    renderScene,
    exportScene,
    saveProject,
    snapshotProject,
    newProject,
    openProject,
    importModel,
    insertComponent,
    assignNormalMap,
    bakeSurfaceNormals,
    cameraView,
    preflightGeneratedComponent,
    executeGeneratedComponent,
    regenerateGeneratedComponent,
    inspectGeneratedComponent,
  } as unknown as LiveEditorApi
  const client = createDesktopSceneClient({
    api,
    getGeneration: options.generation ?? (() => 1),
    invoke: invoke as never,
    createChannel: <T,>() => {
      channel = { onmessage: null } as SceneChannel<SceneEvent>
      return channel as unknown as SceneChannel<T>
    },
    now: options.now ?? (() => 1_000),
  })
  const emit = (event: SceneEvent): void => {
    channel?.onmessage?.(event)
  }
  return { client, invoke, inspect, inspectDetails, inspectDetailsAsync, execute, executeAsync, renderScene, exportScene, saveProject, snapshotProject, newProject, openProject, importModel, insertComponent, assignNormalMap, bakeSurfaceNormals, cameraView, preflightGeneratedComponent, executeGeneratedComponent, regenerateGeneratedComponent, inspectGeneratedComponent, emit, calls, setRevision: (value: number) => { revision = value }, setGenerationToken: (value: string) => { generationToken = value } }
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
  it('decodes and applies a verified generated package with its marker in the live API', async () => {
    const fixture=setup()
    await fixture.client.subscribeScene('Project')
    const artifact={format:'modler-generated-v1',modelKey:'crate',instanceKey:'crate-1',generatorVersion:'1',logicalIds:{root:'gen-crate-1-root'},rootId:'gen-crate-1-root',chunks:[{commands:[{type:'create-group',groupId:'gen-crate-1-root',name:'Crate'}]}]}
    const raw=new TextEncoder().encode(JSON.stringify(artifact))
    const compressed=new Uint8Array(await new Response(new Blob([new Uint8Array(raw).buffer as ArrayBuffer]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer())
    const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array(compressed).buffer as ArrayBuffer))].map(x=>x.toString(16).padStart(2,'0')).join('')
    const compressedBytes=btoa(String.fromCharCode(...compressed))
    fixture.emit(requestEvent({action:'generatedComponent',query:{mode:'apply',operation:'create',generation:'project#1.1.session.0',baseRevision:7,artifactId:'a'.repeat(32),digest,compressedBytes,parentGroupId:'existing-parent',translation:{x:2,y:3,z:4}}}))
    await new Promise(resolve=>setTimeout(resolve,20))
    expect(fixture.executeGeneratedComponent).toHaveBeenCalledWith(expect.objectContaining({chunks:[{commands:[{type:'create-group',groupId:artifact.rootId,name:'Crate',parentGroupId:'existing-parent',position:{x:2,y:3,z:4}}]}]}),expect.objectContaining({modelKey:'crate',instanceKey:'crate-1',packageFingerprint:digest}),artifact.rootId,artifact,'existing-parent',expect.objectContaining({deadlineAt:5000}))
    expect(fixture.inspectGeneratedComponent).toHaveBeenCalledWith(artifact.rootId)
  })
  it('routes an explicit regeneration request to the managed target API', async()=>{
    const fixture=setup(); await fixture.client.subscribeScene('Project')
    const artifact={format:'modler-generated-v1',modelKey:'crate',instanceKey:'crate-1',generatorVersion:'1',logicalIds:{root:'gen-crate-1-root'},rootId:'gen-crate-1-root',chunks:[{commands:[{type:'create-group',groupId:'gen-crate-1-root',name:'Crate'}]}]}
    const raw=new TextEncoder().encode(JSON.stringify(artifact))
    const compressed=new Uint8Array(await new Response(new Blob([new Uint8Array(raw).buffer as ArrayBuffer]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer())
    const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new Uint8Array(compressed).buffer as ArrayBuffer))].map(x=>x.toString(16).padStart(2,'0')).join('')
    fixture.emit(requestEvent({action:'generatedComponent',query:{mode:'apply',operation:'regenerate',generation:'project#1.1.session.0',baseRevision:7,artifactId:'b'.repeat(32),digest,compressedBytes:btoa(String.fromCharCode(...compressed)),targetRootId:artifact.rootId}}))
    await new Promise(resolve=>setTimeout(resolve,20))
    expect(fixture.regenerateGeneratedComponent).toHaveBeenCalledWith(artifact,artifact.rootId,digest,true,expect.objectContaining({deadlineAt:5000}))
  })

  it('retires a pending registration before a remounted client subscribes', async () => {
    const first = setup()
    const next = setup()
    const registration = deferred<SceneStateSnapshot>()
    first.invoke.mockImplementationOnce(() => registration.promise)

    const pending = first.client.subscribeScene('Project')
    const cleanup = first.client.unsubscribeScene()
    const replacement = next.client.subscribeScene('Project')
    const overlapped = next.invoke.mock.calls.length > 0
    registration.resolve(snapshot({ registrationId: 'retired' }))
    await Promise.all([pending, cleanup, replacement])

    expect(overlapped).toBe(false)
    expect(first.invoke).toHaveBeenCalledWith('scene_unsubscribe', { registrationId: 'retired' })
    expect(first.client.getState().registrationId).toBeNull()
    first.emit(requestEvent())
    next.emit(requestEvent({ query: { kind: 'summary' } }))
    expect(first.inspect).not.toHaveBeenCalled()
    expect(next.inspectDetails).toHaveBeenCalledOnce()
    expect(next.calls.some(({ command }) => command === 'scene_reply')).toBe(true)
    await next.client.unsubscribeScene()
  })

  it('lets a remount register after a pending subscription fails', async () => {
    const first = setup()
    const next = setup()
    first.invoke.mockRejectedValueOnce(new Error('offline'))
    const pending = first.client.subscribeScene('Project')
    const replacement = next.client.subscribeScene('Project')
    await expect(pending).rejects.toThrow('offline')
    await replacement
    expect(next.client.getState().status).toBe('ready')
    await next.client.unsubscribeScene()
  })

  it('keeps an automatic connection announced before subscribe returns', async () => {
    const { client, emit, inspect, invoke } = setup()
    const registration = deferred<SceneStateSnapshot>()
    invoke.mockImplementationOnce(() => registration.promise)

    const subscribing = client.subscribeScene('Project')
    emit({ type: 'state', state: snapshot({ activeGrant: null }) })
    emit({ type: 'state', state: snapshot() })
    registration.resolve(snapshot({ activeGrant: null }))
    await subscribing

    emit(requestEvent())
    expect(inspect).toHaveBeenCalledTimes(1)
  })

  it('reconciles a pending registration that completes after replacement', async () => {
    let generation = 1
    const { client, invoke, calls, emit } = setup({ generation: () => generation })
    const registration = deferred<SceneStateSnapshot>()
    invoke.mockImplementationOnce(() => registration.promise)

    const subscribing = client.subscribeScene('Original')
    // The initial Rust state event still belongs to the project being replaced,
    // but it does establish the registration id used to notify Rust.
    emit({
      type: 'state',
      state: snapshot({
        projectGeneration: 1,
        projectName: 'Original',
        activeGrant: null,
      }),
    })
    // New Session advances the identity before the old registration returns.
    generation = 2
    await client.projectChanged(2, 'Replacement')
    expect(
      calls.filter((call) => call.command === 'scene_project_changed'),
    ).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({
          projectGeneration: 2,
          projectName: 'Replacement',
        }),
      }),
    ])
    // A late old-state event must not overwrite the replacement identity the
    // pending registration reconciliation depends on.
    emit({
      type: 'state',
      state: snapshot({
        projectGeneration: 1,
        projectName: 'Original',
        activeGrant: null,
      }),
    })
    expect(client.getState().projectGeneration).toBe(2)
    expect(client.getState().projectName).toBe('Replacement')

    registration.resolve(
      snapshot({ projectGeneration: 1, projectName: 'Original', activeGrant: null }),
    )
    await subscribing

    const change = calls.find(
      (call) => call.command === 'scene_project_changed',
    )
    expect(change?.args).toMatchObject({
      registrationId: 'registration-1',
      projectGeneration: 2,
      projectName: 'Replacement',
    })
    expect(client.getState().projectGeneration).toBe(2)
    expect(client.getState().projectName).toBe('Replacement')
    expect(client.getState().activeGrant).toBeNull()
  })

  it('never lets a stale state event overwrite the replacement identity', async () => {
    let generation = 1
    const { client, emit } = setup({ generation: () => generation })
    await client.subscribeScene('Original')

    generation = 2
    await client.projectChanged(2, 'Replacement')
    expect(client.getState().projectName).toBe('Replacement')

    emit({
      type: 'state',
      state: snapshot({
        projectGeneration: 1,
        projectName: 'Original',
        activeGrant: null,
      }),
    })
    expect(client.getState().projectGeneration).toBe(2)
    expect(client.getState().projectName).toBe('Replacement')
  })

  it('does not let a stale same-generation event overwrite the newest name', async () => {
    const { client, invoke, emit } = setup()
    await client.subscribeScene('Original')
    expect(client.getState().projectName).toBe('Original')

    const rename = deferred<SceneStateSnapshot>()
    invoke.mockImplementationOnce(() => rename.promise)
    const renaming = client.projectNameChanged('Renamed')
    expect(client.getState().projectName).toBe('Renamed')

    // An event captured before the rename still carries the old name but the
    // same generation, so generation alone cannot reject it.
    emit({
      type: 'state',
      state: snapshot({
        projectGeneration: 1,
        projectName: 'Original',
        activeGrant: null,
      }),
    })
    expect(client.getState().projectName).toBe('Renamed')

    rename.resolve(
      snapshot({ projectGeneration: 1, projectName: 'Renamed', activeGrant: null }),
    )
    await renaming
    expect(client.getState().projectGeneration).toBe(1)
    expect(client.getState().projectName).toBe('Renamed')
  })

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
    expect(replies[0].args.attachmentId).toBe('attachment-1')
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

  it('dispatches a reused helper wire id on a fresh attachment after revoke', async () => {
    const { client, inspect, emit, calls } = setup()
    await client.subscribeScene('Project')
    emit(requestEvent())
    await flush()
    expect(inspect).toHaveBeenCalledTimes(1)

    await client.revoke('grant-1')
    emit({
      type: 'state',
      state: snapshot({
        activeGrant: {
          grantId: 'grant-2',
          attachmentId: 'attachment-2',
          clientName: 'modler-mcp',
          projectGeneration: 1,
        },
      }),
    })
    // A fresh helper process starts its wire ids at modler-mcp-1 again.
    emit(requestEvent({ attachmentId: 'attachment-2', grantId: 'grant-2' }))
    await flush()

    expect(inspect).toHaveBeenCalledTimes(2)
    const replies = calls.filter((call) => call.command === 'scene_reply')
    expect(replies).toHaveLength(2)
    expect(replies[1].args.attachmentId).toBe('attachment-2')
    expect(replies[1].args.requestId).toBe('request-1')
  })

  it('dispatches a reused helper wire id on the replacement project grant', async () => {
    let generation = 1
    const { client, inspect, emit, calls } = setup({
      generation: () => generation,
    })
    await client.subscribeScene('Project')
    emit(requestEvent())
    await flush()
    expect(inspect).toHaveBeenCalledTimes(1)

    generation = 2
    await client.projectChanged(2, 'Next')
    emit({
      type: 'state',
      state: snapshot({
        projectGeneration: 2,
        projectName: 'Next',
        activeGrant: {
          grantId: 'grant-2',
          attachmentId: 'attachment-2',
          clientName: 'modler-mcp',
          projectGeneration: 2,
        },
      }),
    })
    emit(requestEvent({ attachmentId: 'attachment-2', grantId: 'grant-2' }))
    await flush()

    expect(inspect).toHaveBeenCalledTimes(2)
    const replies = calls.filter((call) => call.command === 'scene_reply')
    expect(replies).toHaveLength(2)
    expect(replies[1].args.attachmentId).toBe('attachment-2')
    expect(replies[1].args.projectGeneration).toBe(2)
  })

  it('rejects a late request from a revoked attachment while its successor is active', async () => {
    const { client, inspect, emit, calls } = setup()
    await client.subscribeScene('Project')
    await client.revoke('grant-1')
    emit({
      type: 'state',
      state: snapshot({
        activeGrant: {
          grantId: 'grant-2',
          attachmentId: 'attachment-2',
          clientName: 'modler-mcp',
          projectGeneration: 1,
        },
      }),
    })

    // Same wire id, but the stale attachment/grant pair must not reach the
    // editor just because the successor grant is active.
    emit(requestEvent({ attachmentId: 'attachment-1', grantId: 'grant-1' }))
    await flush()
    expect(inspect).not.toHaveBeenCalled()
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.attachmentId).toBe('attachment-1')
    expect(reply?.args.result).toMatchObject({
      kind: 'error',
      code: 'access-denied',
    })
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

  it('drops expired inspections and can still reply to a fresh summary', async () => {
    let time = 1000
    const { client, inspectDetails, emit, calls } = setup({ now: () => time })
    await client.subscribeScene('Project')
    const query = { kind: 'summary' }
    const original = inspectDetails.getMockImplementation()!
    inspectDetails.mockImplementationOnce((q) => {
      time = 6000
      return original(q)
    })
    emit(requestEvent({ query }))
    emit(requestEvent({ query, requestId: 'expired' }))
    emit(requestEvent({ query, requestId: 'fresh', expiresAt: 7000 }))
    await flush()
    expect(inspectDetails).toHaveBeenCalledTimes(2)
    expect(calls.filter((c) => c.command === 'scene_reply').map((c) => c.args.requestId))
      .toEqual(['fresh'])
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

  it('serves a matching retained stable inspection inside authorized dispatch', async () => {
    const { client, inspectDetails, emit, calls, setRevision } = setup()
    await client.subscribeScene('Project')
    const query = { kind: 'clips' }
    emit(requestEvent({ requestId: 'cache-store', query: { ...query, _modlerCache: { store: 'token_new' } } }))
    await flush()
    expect(inspectDetails).toHaveBeenCalledTimes(1)
    emit(requestEvent({ requestId: 'cache-hit', query: { ...query, _modlerCache: { store: 'token_next', match: 'token_new' } } }))
    await flush()
    expect(inspectDetails).toHaveBeenCalledTimes(1)
    expect(calls.find((call) => call.args.requestId === 'cache-hit')?.args.result).toEqual({
      kind: 'result', data: { _modlerUnchanged: true, revision: 7, kind: 'clips' },
    })
    setRevision(8)
    emit(requestEvent({ requestId: 'cache-changed', query: { ...query, _modlerCache: { store: 'token_next2', match: 'token_new' } } }))
    await flush()
    expect(inspectDetails).toHaveBeenCalledTimes(2)
  })

  it('requires exact query and generation matches, and rejects private cache misuse', async () => {
    const { client, inspectDetails, emit, calls, setGenerationToken } = setup()
    await client.subscribeScene('Project')
    const send = async (requestId: string, query: Record<string, unknown>) => {
      emit(requestEvent({ requestId, query }))
      await flush()
      return calls.find((call) => call.args.requestId === requestId)?.args.result
    }
    await send('exact-store', { kind: 'parts', _modlerCache: { store: 'exact_1' } })
    await send('offset-mismatch', { kind: 'parts', partId: 'other-part', _modlerCache: { store: 'next_1', match: 'exact_1' } })
    expect(inspectDetails).toHaveBeenCalledTimes(2)
    await send('gen-store', { kind: 'clips', _modlerCache: { store: 'gen_1' } })
    setGenerationToken('replacement-same-revision')
    await send('gen-mismatch', { kind: 'clips', _modlerCache: { store: 'gen_2', match: 'gen_1' } })
    expect(inspectDetails).toHaveBeenCalledTimes(4)
    expect(await send('bad-token', { kind: 'clips', _modlerCache: { store: 'bad.dot' } })).toMatchObject({ kind: 'error' })
    expect(await send('unsupported-kind', { kind: 'faces', _modlerCache: { store: 'unsupported' } })).toMatchObject({ kind: 'error' })
    expect(await send('unknown-option', { kind: 'clips', _modlerCache: { store: 'unknown', extra: true } })).toMatchObject({ kind: 'error' })
  })

  it('evicts old retained queries and checks access before looking up a hit', async () => {
    const { client, inspectDetails, emit, calls } = setup()
    await client.subscribeScene('Project')
    for (let index = 0; index <= 128; index += 1) {
      emit(requestEvent({ requestId: `evict-${index}`, query: { kind: 'clips', _modlerCache: { store: `evict_${index}` } } }))
      await flush()
    }
    emit(requestEvent({ requestId: 'evicted-match', query: { kind: 'clips', _modlerCache: { store: 'fresh_1', match: 'evict_0' } } }))
    await flush()
    expect(inspectDetails).toHaveBeenCalledTimes(130)
    const beforeDenied = inspectDetails.mock.calls.length
    await client.revoke('grant-1')
    emit(requestEvent({ requestId: 'revoked-match', query: { kind: 'clips', _modlerCache: { store: 'fresh_2', match: 'evict_128' } } }))
    await flush()
    expect(inspectDetails).toHaveBeenCalledTimes(beforeDenied)
    expect(calls.find((call) => call.args.requestId === 'revoked-match')?.args.result).toMatchObject({ kind: 'error' })
  })

  it('routes a weld-preview query through the async worker path bound to the deadline and grant', async () => {
    const { client, inspectDetails, inspectDetailsAsync, emit, calls } = setup()
    const capturedRef: { value: LiveEditorExecutionContext | null } = {
      value: null,
    }
    inspectDetailsAsync.mockImplementationOnce(
      async (
        query: unknown,
        execution: LiveEditorExecutionContext | undefined,
      ) => {
        capturedRef.value = execution ?? null
        return {
          kind: 'weld-preview',
          ok: true,
          status: 'ready',
          revision: 7,
          baseRevision: 7,
          query,
          impact: { removedPartIds: ['part-b'] },
        }
      },
    )
    await client.subscribeScene('Project')
    const query = {
      kind: 'weld-preview',
      baseRevision: 7,
      command: {
        type: 'weld-parts',
        partIds: ['part-a', 'part-b'],
        destinationId: 'part-a',
      },
    }
    emit(requestEvent({ action: 'inspect', query }))
    await flush()

    expect(inspectDetails).not.toHaveBeenCalled()
    expect(inspectDetailsAsync).toHaveBeenCalledTimes(1)
    expect(capturedRef.value?.signal).toBeInstanceOf(AbortSignal)
    expect(capturedRef.value?.signal?.aborted).toBe(false)
    expect(capturedRef.value?.deadlineAt).toBe(5_000)
    expect(capturedRef.value?.isCurrent?.()).toBe(true)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toMatchObject({
      kind: 'result',
      data: {
        kind: 'weld-preview',
        ok: true,
        status: 'ready',
        revision: 7,
      },
    })
  })

  it('reports worker-unavailable when the editor transport lacks the async preview worker path', async () => {
    const { client, inspectDetails, emit, calls } = setup({
      withoutInspectDetailsAsync: true,
    })
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'inspect',
        query: {
          kind: 'weld-preview',
          baseRevision: 7,
          command: {
            type: 'weld-parts',
            partIds: ['part-a', 'part-b'],
            destinationId: 'part-a',
          },
        },
      }),
    )
    await flush()

    expect(inspectDetails).not.toHaveBeenCalled()
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toMatchObject({
      kind: 'error',
      code: 'worker-unavailable',
    })
  })

  it('aborts a pending weld preview on revoke and discards its late result', async () => {
    const { client, inspectDetailsAsync, invoke, emit } = setup()
    const pending = deferred<unknown>()
    let capturedSignal: AbortSignal | undefined
    inspectDetailsAsync.mockImplementationOnce(
      async (
        _query: unknown,
        execution: LiveEditorExecutionContext | undefined,
      ) => {
        capturedSignal = execution?.signal
        return pending.promise
      },
    )
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'inspect',
        query: {
          kind: 'weld-preview',
          baseRevision: 7,
          command: {
            type: 'weld-parts',
            partIds: ['part-a', 'part-b'],
            destinationId: 'part-a',
          },
        },
        expiresAt: 60_000,
      }),
    )
    await flush()
    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(false)

    await client.revoke('grant-1')
    expect(capturedSignal?.aborted).toBe(true)

    pending.resolve({
      kind: 'weld-preview',
      ok: true,
      status: 'ready',
      revision: 7,
      baseRevision: 7,
      impact: { removedPartIds: ['part-b'] },
    })
    await flush()
    expect(
      invoke.mock.calls.filter((call) => call[0] === 'scene_reply'),
    ).toHaveLength(0)
  })

  it('aborts a pending weld preview on project replacement and discards its late result', async () => {
    let generation = 1
    const { client, inspectDetailsAsync, invoke, emit } = setup({
      generation: () => generation,
    })
    const pending = deferred<unknown>()
    let capturedSignal: AbortSignal | undefined
    inspectDetailsAsync.mockImplementationOnce(
      async (
        _query: unknown,
        execution: LiveEditorExecutionContext | undefined,
      ) => {
        capturedSignal = execution?.signal
        return pending.promise
      },
    )
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'inspect',
        query: {
          kind: 'weld-preview',
          baseRevision: 7,
          command: {
            type: 'weld-parts',
            partIds: ['part-a', 'part-b'],
            destinationId: 'part-a',
          },
        },
        expiresAt: 60_000,
      }),
    )
    await flush()
    expect(capturedSignal?.aborted).toBe(false)

    generation = 2
    await client.projectChanged(2, 'Next')
    expect(capturedSignal?.aborted).toBe(true)

    pending.resolve({
      kind: 'weld-preview',
      ok: true,
      status: 'ready',
      revision: 7,
      baseRevision: 7,
      impact: { removedPartIds: ['part-b'] },
    })
    await flush()
    expect(
      invoke.mock.calls.filter((call) => call[0] === 'scene_reply'),
    ).toHaveLength(0)
  })

  it('discards a stale weld-preview result when authorization ends during the await', async () => {
    const { client, inspectDetailsAsync, invoke, emit } = setup()
    let release!: (value: unknown) => void
    const pending = new Promise<unknown>((resolve) => {
      release = resolve
    })
    inspectDetailsAsync.mockImplementationOnce(() => pending)
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'inspect',
        query: {
          kind: 'weld-preview',
          baseRevision: 7,
          command: {
            type: 'weld-parts',
            partIds: ['part-a', 'part-b'],
            destinationId: 'part-a',
          },
        },
        expiresAt: 60_000,
      }),
    )
    await flush()
    emit({
      type: 'state',
      state: snapshot({
        activeGrant: {
          grantId: 'grant-2',
          attachmentId: 'attachment-1',
          clientName: 'modler-mcp',
          projectGeneration: 1,
        },
      }),
    })
    release({
      kind: 'weld-preview',
      ok: true,
      status: 'ready',
      revision: 7,
      baseRevision: 7,
      impact: { removedPartIds: ['part-b'] },
    })
    await flush()
    expect(
      invoke.mock.calls.filter((call) => call[0] === 'scene_reply'),
    ).toHaveLength(0)
  })

  it('routes a pinned render request and returns its structured result', async () => {
    const { client, renderScene, emit, calls } = setup()
    await client.subscribeScene('Project')
    const render = {
      baseRevision: 7,
      width: 32,
      height: 24,
      yawDegrees: 45,
      tiltDegrees: -20,
    }
    emit(requestEvent({ action: 'render', render }))
    await flush()

    expect(renderScene).toHaveBeenCalledTimes(1)
    expect(renderScene).toHaveBeenCalledWith(render)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        revision: 7,
        width: 32,
        height: 24,
        png: 'iVBORw0KGgo=',
      },
    })
  })

  it('preserves stable render failure codes', async () => {
    const { client, renderScene, emit, calls } = setup()
    renderScene.mockResolvedValueOnce({
      ok: false,
      code: 'stale-revision',
      message: 'Inspect the scene and retry with the current revision.',
    })
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'render',
        render: { baseRevision: 7, width: 32, height: 24 },
      }),
    )
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: false,
        code: 'stale-revision',
        message: 'Inspect the scene and retry with the current revision.',
      },
    })
  })

  it('binds grant revocation and deadline into renderScene for weld previewBatch renders', async () => {
    const pending = deferred<unknown>()
    const { client, renderScene, emit, calls } = setup()
    let captured: LiveEditorExecutionContext | undefined
    renderScene.mockImplementationOnce(async (_render, execution) => {
      captured = execution
      return pending.promise
    })
    await client.subscribeScene('Project')
    const render = {
      baseRevision: 7,
      width: 32,
      height: 24,
      previewBatch: {
        dslVersion: 1,
        baseRevision: 7,
        commands: [
          {
            type: 'weld-parts',
            partIds: ['part-a', 'part-b'],
            destinationId: 'part-a',
          },
        ],
      },
    }
    emit(requestEvent({ action: 'render', render }))
    await flush()
    expect(renderScene).toHaveBeenCalledTimes(1)
    expect(renderScene.mock.calls[0]![0]).toBe(render)
    expect(captured?.deadlineAt).toBe(5_000)
    expect(captured?.signal?.aborted).toBe(false)
    expect(captured?.isCurrent?.()).toBe(true)

    await client.revoke('grant-1')
    expect(captured?.signal?.aborted).toBe(true)
    pending.resolve({
      ok: true,
      revision: 7,
      width: 32,
      height: 24,
      png: 'iVBORw0KGgo=',
    })
    await flush()
    expect(calls.filter((call) => call.command === 'scene_reply')).toHaveLength(0)
  })

  it('discards a pending render result when the grant is revoked', async () => {
    const pending = deferred<unknown>()
    const { client, renderScene, invoke, emit } = setup()
    renderScene.mockReturnValueOnce(pending.promise)
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'render',
        render: { baseRevision: 7, width: 32, height: 24 },
      }),
    )
    await flush()
    expect(renderScene).toHaveBeenCalledTimes(1)

    await client.revoke('grant-1')
    pending.resolve({
      ok: true,
      revision: 7,
      width: 32,
      height: 24,
      png: 'iVBORw0KGgo=',
    })
    await flush()

    const replies = invoke.mock.calls.filter(
      (call) => call[0] === 'scene_reply',
    )
    expect(replies).toHaveLength(0)
  })

  it('routes a pinned export request and returns its structured result', async () => {
    const { client, exportScene, emit, calls } = setup()
    await client.subscribeScene('Project')
    const exportRequest = { baseRevision: 7 }
    emit(requestEvent({ action: 'export', export: exportRequest }))
    await flush()

    expect(exportScene).toHaveBeenCalledTimes(1)
    expect(exportScene).toHaveBeenCalledWith(exportRequest)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        revision: 7,
        filename: 'Project.glb',
        mediaType: 'model/gltf-binary',
        byteLength: 4,
        glb: 'Z2xURg==',
      },
    })
  })

  it('preserves stable export failure codes', async () => {
    const { client, exportScene, emit, calls } = setup()
    exportScene.mockResolvedValueOnce({
      ok: false,
      code: 'scene-too-large',
      message: 'The encoded GLB is too large.',
    })
    await client.subscribeScene('Project')
    emit(requestEvent({ action: 'export', export: { baseRevision: 7 } }))
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: false,
        code: 'scene-too-large',
        message: 'The encoded GLB is too large.',
      },
    })
  })

  it('discards a pending export result when the grant is revoked', async () => {
    const pending = deferred<unknown>()
    const { client, exportScene, invoke, emit } = setup()
    exportScene.mockReturnValueOnce(pending.promise)
    await client.subscribeScene('Project')
    emit(requestEvent({ action: 'export', export: { baseRevision: 7 } }))
    await flush()
    expect(exportScene).toHaveBeenCalledTimes(1)

    await client.revoke('grant-1')
    pending.resolve({
      ok: true,
      revision: 7,
      filename: 'Project.glb',
      mediaType: 'model/gltf-binary',
      byteLength: 4,
      glb: 'Z2xURg==',
    })
    await flush()

    const replies = invoke.mock.calls.filter(
      (call) => call[0] === 'scene_reply',
    )
    expect(replies).toHaveLength(0)
  })

  it('discards a pending export result after project replacement', async () => {
    const pending = deferred<unknown>()
    let generation = 1
    const { client, exportScene, invoke, emit } = setup({
      generation: () => generation,
    })
    exportScene.mockReturnValueOnce(pending.promise)
    await client.subscribeScene('Project')
    emit(requestEvent({ action: 'export', export: { baseRevision: 7 } }))
    await flush()
    expect(exportScene).toHaveBeenCalledTimes(1)

    generation = 2
    await client.projectChanged(2, 'Next')
    pending.resolve({
      ok: true,
      revision: 7,
      filename: 'Project.glb',
      mediaType: 'model/gltf-binary',
      byteLength: 4,
      glb: 'Z2xURg==',
    })
    await flush()

    const replies = invoke.mock.calls.filter(
      (call) => call[0] === 'scene_reply',
    )
    expect(replies).toHaveLength(0)
  })

  it('maps an unexpected export throw without leaking internals', async () => {
    const { client, exportScene, emit, calls } = setup()
    exportScene.mockRejectedValueOnce(new Error('GLTFExporter /secret/path failed'))
    await client.subscribeScene('Project')
    emit(requestEvent({ action: 'export', export: { baseRevision: 7 } }))
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'export-failed',
      message: 'The exporter could not produce a GLB.',
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('/secret/path')
  })

  it('routes a pinned save request and returns its outcome verbatim', async () => {
    const { client, saveProject, emit, calls } = setup()
    await client.subscribeScene('Project')
    const save = { baseRevision: 7 }
    emit(requestEvent({ action: 'saveProject', save }))
    await flush()

    expect(saveProject).toHaveBeenCalledTimes(1)
    expect(saveProject).toHaveBeenCalledWith(save)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        outcome: 'saved',
        revision: 7,
        generation: 'project#1.1.session.0',
        dirty: false,
        savedRevision: 7,
      },
    })
  })

  it('routes a pinned snapshot request and returns its archive bytes', async () => {
    const { client, snapshotProject, emit, calls } = setup()
    await client.subscribeScene('Project')
    const snapshot = { baseRevision: 7 }
    emit(requestEvent({ action: 'snapshotProject', snapshot }))
    await flush()

    expect(snapshotProject).toHaveBeenCalledTimes(1)
    expect(snapshotProject).toHaveBeenCalledWith(snapshot)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        revision: 7,
        generation: 'project#1.1.session.0',
        filename: 'Project.lowpoly',
        mediaType: 'application/zip',
        byteLength: 4,
        bytes: 'UEsDBA==',
      },
    })
  })

  it('routes a guarded new-project request and returns its outcome verbatim', async () => {
    const { client, newProject, emit, calls } = setup()
    await client.subscribeScene('Project')
    const creation = { baseRevision: 7, template: 'prop-starter' }
    emit(requestEvent({ action: 'newProject', newProject: creation }))
    await flush()

    expect(newProject).toHaveBeenCalledTimes(1)
    expect(newProject).toHaveBeenCalledWith(creation)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        outcome: 'created',
        revision: 8,
        generation: 'project#1.2.session.1',
        template: 'prop-starter',
        dirty: false,
        savedRevision: 8,
      },
    })
  })

  it('maps an unexpected new-project throw without leaking internals', async () => {
    const { client, newProject, emit, calls } = setup()
    newProject.mockRejectedValueOnce(new Error('replace /secret/path failed'))
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'newProject',
        newProject: { baseRevision: 7, template: 'blank' },
      }),
    )
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'new-project-failed',
      message: 'The renderer could not create a new project.',
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('/secret/path')
  })

  it('routes an open-project start and returns its pending outcome verbatim', async () => {
    const { client, openProject, emit, calls } = setup()
    await client.subscribeScene('Project')
    const start = { baseRevision: 7 }
    emit(requestEvent({ action: 'openProject', openProject: start }))
    await flush()

    expect(openProject).toHaveBeenCalledTimes(1)
    expect(openProject).toHaveBeenCalledWith(start)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        outcome: 'pending',
        revision: 7,
        generation: 'project#1.1.session.0',
        dirty: false,
        requestId: 'open-1',
      },
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('/')
  })

  it('routes an import-model start and returns its pending outcome verbatim', async () => {
    const { client, importModel, emit, calls } = setup()
    await client.subscribeScene('Project')
    const start = { baseRevision: 7 }
    emit(requestEvent({ action: 'importModel', importModel: start }))
    await flush()

    expect(importModel).toHaveBeenCalledTimes(1)
    expect(importModel).toHaveBeenCalledWith(start)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        outcome: 'pending',
        kind: 'import',
        revision: 7,
        generation: 'project#1.1.session.0',
        dirty: false,
        requestId: 'import-1',
      },
    })
  })

  it('maps an unexpected import-model throw without leaking internals', async () => {
    const { client, importModel, emit, calls } = setup()
    importModel.mockRejectedValueOnce(new Error('load /secret/path/model.glb failed'))
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'importModel',
        importModel: { baseRevision: 7 },
      }),
    )
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'import-model-failed',
      message: 'The renderer could not import the model.',
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('/secret/path')
  })

  it('routes an insert-component start and returns its pending outcome verbatim', async () => {
    const { client, insertComponent, emit, calls } = setup()
    await client.subscribeScene('Project')
    const start = { baseRevision: 7 }
    emit(requestEvent({ action: 'insertComponent', insertComponent: start }))
    await flush()

    expect(insertComponent).toHaveBeenCalledTimes(1)
    expect(insertComponent).toHaveBeenCalledWith(start)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        outcome: 'pending',
        kind: 'component',
        revision: 7,
        generation: 'project#1.1.session.0',
        dirty: false,
        requestId: 'component-1',
      },
    })
  })

  it('maps an unexpected insert-component throw without leaking internals', async () => {
    const { client, insertComponent, emit, calls } = setup()
    insertComponent.mockRejectedValueOnce(new Error('insert /secret/path/comp.lowpoly failed'))
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'insertComponent',
        insertComponent: { baseRevision: 7 },
      }),
    )
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'insert-component-failed',
      message: 'The renderer could not insert the component.',
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('/secret/path')
  })

  it('routes an assign-normal-map start and returns its pending outcome verbatim', async () => {
    const { client, assignNormalMap, emit, calls } = setup()
    await client.subscribeScene('Project')
    const start = { baseRevision: 7, textureId: 'page', directXInput: true }
    emit(requestEvent({ action: 'assignNormalMap', assignNormalMap: start }))
    await flush()

    expect(assignNormalMap).toHaveBeenCalledTimes(1)
    expect(assignNormalMap).toHaveBeenCalledWith(start)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        outcome: 'pending',
        kind: 'normal-map',
        revision: 7,
        generation: 'project#1.1.session.0',
        dirty: false,
        requestId: 'normal-map-1',
      },
    })
  })

  it('maps an unexpected assign-normal-map throw without leaking internals', async () => {
    const { client, assignNormalMap, emit, calls } = setup()
    assignNormalMap.mockRejectedValueOnce(new Error('assign /secret/path/normal.png failed'))
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'assignNormalMap',
        assignNormalMap: { baseRevision: 7, textureId: 'page' },
      }),
    )
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'assign-normal-map-failed',
      message: 'The renderer could not assign the normal map.',
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('/secret/path')
  })

  it.each(['shot-a', null])('passes transient camera_view requests to the editor (%s)', async (cameraId) => {
    const { client, cameraView, emit, calls, execute, inspectDetails } = setup()
    await client.subscribeScene('Project')
    const query = { baseRevision: 7, cameraId }
    emit(requestEvent({ action: 'camera-view', query }))
    await flush()
    expect(cameraView).toHaveBeenCalledWith(query)
    expect(execute).not.toHaveBeenCalled()
    expect(inspectDetails).not.toHaveBeenCalled()
    expect(calls.find((call) => call.command === 'scene_reply')?.args.result)
      .toEqual({ kind: 'result', data: { ok: true, revision: 7 } })
  })

  it('routes a bake-surface-normals action unchanged (8ya.2)', async () => {
    const { client, bakeSurfaceNormals, emit, calls } = setup()
    await client.subscribeScene('Project')
    const bake = {
      action: 'start',
      baseRevision: 7,
      sourcePartIds: ['source'],
      receiverPartIds: ['receiver'],
      projectionDistance: 0.6,
    }
    emit(requestEvent({ action: 'bakeNormals', bake }))
    await flush()

    expect(bakeSurfaceNormals).toHaveBeenCalledTimes(1)
    expect(bakeSurfaceNormals).toHaveBeenCalledWith(bake)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        action: 'start',
        jobId: 'bake-job-1',
        status: 'running',
        revision: 7,
      },
    })
  })

  it('routes an open-project poll unchanged', async () => {
    const { client, openProject, emit } = setup()
    await client.subscribeScene('Project')
    const poll = { baseRevision: 7, requestId: 'open-1' }
    emit(requestEvent({ action: 'openProject', openProject: poll }))
    await flush()
    expect(openProject).toHaveBeenCalledWith(poll)
  })

  it('maps an unexpected open-project throw without leaking internals', async () => {
    const { client, openProject, emit, calls } = setup()
    openProject.mockRejectedValueOnce(new Error('open /secret/path failed'))
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'openProject',
        openProject: { baseRevision: 7 },
      }),
    )
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'open-project-failed',
      message: 'The renderer could not open a project.',
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('/secret/path')
  })

  it('maps an unexpected save throw without leaking internals', async () => {
    const { client, saveProject, emit, calls } = setup()
    saveProject.mockRejectedValueOnce(new Error('write /secret/path failed'))
    await client.subscribeScene('Project')
    emit(requestEvent({ action: 'saveProject', save: { baseRevision: 7 } }))
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'save-failed',
      message: 'The renderer could not save the project.',
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('/secret/path')
  })

  it('maps an unexpected render throw without leaking internals', async () => {
    const { client, renderScene, emit, calls } = setup()
    renderScene.mockRejectedValueOnce(new Error('WebGL /secret/path failed'))
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'render',
        render: { baseRevision: 7, width: 32, height: 24 },
      }),
    )
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'error',
      code: 'render-failed',
      message: 'The renderer could not produce a PNG.',
    })
    expect(JSON.stringify(reply?.args.result)).not.toContain('/secret/path')
  })

  it('maps a typed detail failure without leaking the query or message', async () => {    const { client, inspectDetails, emit, calls } = setup()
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

  it('explains a faces limit rejection with cursor guidance and no leaked text', async () => {
    const { client, inspectDetails, emit, calls } = setup()
    inspectDetails.mockImplementationOnce(() => {
      throw new InspectionError(
        'invalid-arguments',
        'raw failure at /Users/example-user/secret-token-xyz with value secret-value-xyz',
      )
    })
    await client.subscribeScene('Project')
    emit(requestEvent({ query: { kind: 'faces', limit: 5 } }))
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toMatchObject({ code: 'invalid-arguments', kind: 'error' })
    expect((reply?.args.result as { details?: unknown }).details).toMatchObject({
      path: 'query.limit',
      reason: 'unknown-field',
      allowedFields: ['kind', 'groupId', 'partId', 'includeDescendants', 'fields', 'cursor'],
    })
    expect(
      ((reply?.args.result as { details: { guidance: string } }).details.guidance),
    ).toContain('nextCursor')
    const message = (reply?.args.result as { message: string }).message
    expect(message).toContain('unknown-field')
    expect(message).toContain('query.limit')
    expect(message).toContain('nextCursor')
    expect(message).toContain('cursor')
    for (const allowed of ['kind', 'groupId', 'partId', 'includeDescendants', 'fields', 'cursor']) {
      expect(message).toContain(allowed)
    }
    expect(message).not.toContain('secret-token-xyz')
    expect(message).not.toContain('example-user')
    expect(message).not.toContain('secret-value-xyz')
    expect(message).not.toMatch(/[\u0000-\u001f]/
    )
  })

  it('explains a faces projection field rejection with allowed values and no leaked text', async () => {
    const { client, inspectDetails, emit, calls } = setup()
    inspectDetails.mockImplementationOnce(() => {
      throw new InspectionError(
        'invalid-arguments',
        'raw failure at /Users/example-user/secret-token-xyz',
      )
    })
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        query: { kind: 'faces', fields: ['/Users/example-user/secret-value-xyz'] },
      }),
    )
    await flush()

    const reply = calls.find((call) => call.command === 'scene_reply')
    const result = reply?.args.result as {
      code: string
      message: string
      details?: { path: string; guidance: string; allowedFields: string[] }
    }
    expect(result.code).toBe('invalid-arguments')
    expect(result.details?.path).toBe('query.fields[0]')
    expect(result.details?.allowedFields).toContain('fields')
    expect(result.details?.guidance).toContain('baseColor')
    expect(result.details?.guidance).toContain('materialId')
    expect(result.details?.guidance).toContain('get_modeling_reference')
    expect(result.message).toContain('query.fields[0]')
    expect(result.message).toContain('baseColor')
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('secret-token-xyz')
    expect(serialized).not.toContain('secret-value-xyz')
    expect(serialized).not.toContain('example-user')
  })

  it('never echoes secret-laden unknown field names, values, or kinds', async () => {
    const secretKey = '/Users/example-user/secret-token-xyz'
    for (const query of [
      { kind: 'faces', [secretKey]: 1 },
      { kind: 'faces', fields: ['/Users/example-user/secret-value-xyz'] },
      { kind: secretKey },
      { kind: 'face-paint', faceRef: { partId: 'part-a', [secretKey]: 'x' } },
    ]) {
      const { client, inspectDetails, emit, calls } = setup()
      inspectDetails.mockImplementationOnce(() => {
        throw new InspectionError('invalid-arguments', `leak ${secretKey}`)
      })
      await client.subscribeScene('Project')
      emit(requestEvent({ query: query as never }))
      await flush()
      const reply = calls.find((call) => call.command === 'scene_reply')
      const serialized = JSON.stringify(reply?.args.result)
      expect(serialized).not.toContain('secret-token-xyz')
      expect(serialized).not.toContain('example-user')
      expect(serialized).not.toContain('secret-value-xyz')
      expect(serialized).not.toMatch(/[\u0000-\u001f]/)
    }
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

  it('routes an apply through executeAsync bound to the request deadline and grant', async () => {
    const { client, execute, executeAsync, emit, calls } = setup()
    const capturedRef: {
      value: LiveEditorExecutionContext | null
    } = { value: null }
    executeAsync.mockImplementationOnce(
      async (
        batch: unknown,
        execution: LiveEditorExecutionContext | undefined,
      ) => {
        capturedRef.value = execution ?? null
        expect(batch).toMatchObject({
          commands: [{ type: 'weld-parts' }],
        })
        return {
          ok: true,
          revision: 8,
          affected: { partIds: ['part-a'], faceIds: [] },
          label: null,
        }
      },
    )
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'apply',
        batch: {
          dslVersion: 1,
          baseRevision: 7,
          commands: [
            {
              type: 'weld-parts',
              partIds: ['part-a', 'part-b'],
              destinationId: 'part-a',
            },
          ],
        },
      }),
    )
    await flush()

    expect(execute).not.toHaveBeenCalled()
    expect(capturedRef.value?.signal).toBeInstanceOf(AbortSignal)
    expect(capturedRef.value?.signal?.aborted).toBe(false)
    expect(capturedRef.value?.deadlineAt).toBe(5_000)
    expect(capturedRef.value?.isCurrent?.()).toBe(true)
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.result).toEqual({
      kind: 'result',
      data: {
        ok: true,
        revision: 8,
        affected: { partIds: ['part-a'], faceIds: [] },
        label: null,
      },
    })
  })

  it('aborts a pending Weld apply on revoke and discards its late result', async () => {
    const { client, executeAsync, invoke, emit } = setup()
    const pending = deferred<unknown>()
    let capturedSignal: AbortSignal | undefined
    executeAsync.mockImplementationOnce(
      async (
        _batch: unknown,
        execution: LiveEditorExecutionContext | undefined,
      ) => {
        capturedSignal = execution?.signal
        return pending.promise
      },
    )
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'apply',
        batch: { dslVersion: 1, baseRevision: 7, commands: [] },
        expiresAt: 60_000,
      }),
    )
    await flush()
    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(false)

    await client.revoke('grant-1')
    expect(capturedSignal?.aborted).toBe(true)

    pending.resolve({
      ok: true,
      revision: 8,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    await flush()
    expect(
      invoke.mock.calls.filter((call) => call[0] === 'scene_reply'),
    ).toHaveLength(0)
  })

  it('aborts a pending Weld apply on project replacement and discards its late result', async () => {
    let generation = 1
    const { client, executeAsync, invoke, emit } = setup({
      generation: () => generation,
    })
    const pending = deferred<unknown>()
    let capturedSignal: AbortSignal | undefined
    executeAsync.mockImplementationOnce(
      async (
        _batch: unknown,
        execution: LiveEditorExecutionContext | undefined,
      ) => {
        capturedSignal = execution?.signal
        return pending.promise
      },
    )
    await client.subscribeScene('Project')
    emit(
      requestEvent({
        action: 'apply',
        batch: { dslVersion: 1, baseRevision: 7, commands: [] },
        expiresAt: 60_000,
      }),
    )
    await flush()
    expect(capturedSignal?.aborted).toBe(false)

    generation = 2
    await client.projectChanged(2, 'Next')
    expect(capturedSignal?.aborted).toBe(true)

    pending.resolve({
      ok: true,
      revision: 8,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    await flush()
    expect(
      invoke.mock.calls.filter((call) => call[0] === 'scene_reply'),
    ).toHaveLength(0)
  })

  it('dispatches pinned parallel reader grants alongside the delegated owner', async () => {
    const { client, inspectDetails, executeAsync, emit, calls } = setup()
    const ownerGrant = {
      grantId: 'grant-owner',
      attachmentId: 'attachment-owner',
      clientName: 'modler-mcp',
      projectGeneration: 1,
    }
    const readerGrant = {
      grantId: 'grant-reader',
      attachmentId: 'attachment-reader',
      clientName: 'modler-mcp',
      projectGeneration: 1,
    }
    const multi = snapshot({
      activeGrant: ownerGrant,
      grants: [ownerGrant, readerGrant],
      delegatedWriteOwner: {
        leaseId: 'lease-1',
        runId: 'run-1',
        specialistId: 'blockout-a',
        role: 'blockout',
        attachmentId: 'attachment-owner',
        grantId: 'grant-owner',
        projectGeneration: 1,
      },
    })
    await client.subscribeScene('Project')
    emit({ type: 'state', state: multi })

    emit(
      requestEvent({
        requestId: 'reader-read',
        grantId: 'grant-reader',
        attachmentId: 'attachment-reader',
        action: 'inspect',
        query: { kind: 'summary' },
      }),
    )
    emit(
      requestEvent({
        requestId: 'owner-write',
        grantId: 'grant-owner',
        attachmentId: 'attachment-owner',
        action: 'apply',
        ownershipLeaseId: 'lease-1',
        batch: { dslVersion: 1, baseRevision: 7, commands: [] },
      }),
    )
    await flush()

    expect(inspectDetails).toHaveBeenCalledTimes(1)
    expect(executeAsync).toHaveBeenCalledTimes(1)
    const replies = calls.filter((call) => call.command === 'scene_reply')
    expect(replies).toHaveLength(2)
    expect(replies.map((call) => call.args.requestId)).toEqual([
      'reader-read',
      'owner-write',
    ])
  })

  it('rejects a delegated write whose lease token is stale before touching the editor', async () => {
    const { client, execute, executeAsync, emit, calls } = setup()
    await client.subscribeScene('Project')
    emit({
      type: 'state',
      state: snapshot({
        delegatedWriteOwner: {
          leaseId: 'lease-1',
          runId: 'run-1',
          specialistId: 'blockout-a',
          role: 'blockout',
          attachmentId: 'attachment-1',
          grantId: 'grant-1',
          projectGeneration: 1,
        },
      }),
    })

    emit(
      requestEvent({
        requestId: 'stale-write',
        action: 'apply',
        ownershipLeaseId: 'stale-lease',
        batch: { dslVersion: 1, baseRevision: 7, commands: [] },
      }),
    )
    await flush()

    expect(execute).not.toHaveBeenCalled()
    expect(executeAsync).not.toHaveBeenCalled()
    const reply = calls.find((call) => call.command === 'scene_reply')
    expect(reply?.args.requestId).toBe('stale-write')
    expect(reply?.args.result).toMatchObject({
      kind: 'error',
      code: 'write-ownership-lost',
    })
  })

  it('rechecks delegated ownership at async commit and discards late worker completion', async () => {
    const { client, executeAsync, invoke, emit } = setup()
    const pending = deferred<unknown>()
    let capturedSignal: AbortSignal | undefined
    let capturedCurrent: (() => boolean) | undefined
    executeAsync.mockImplementationOnce(
      async (
        _batch: unknown,
        execution: LiveEditorExecutionContext | undefined,
      ) => {
        capturedSignal = execution?.signal
        capturedCurrent = execution?.isCurrent
        return pending.promise
      },
    )
    await client.subscribeScene('Project')
    emit({
      type: 'state',
      state: snapshot({
        delegatedWriteOwner: {
          leaseId: 'lease-1',
          runId: 'run-1',
          specialistId: 'blockout-a',
          role: 'blockout',
          attachmentId: 'attachment-1',
          grantId: 'grant-1',
          projectGeneration: 1,
        },
      }),
    })
    emit(
      requestEvent({
        requestId: 'async-write',
        action: 'apply',
        ownershipLeaseId: 'lease-1',
        batch: { dslVersion: 1, baseRevision: 7, commands: [] },
        expiresAt: 60_000,
      }),
    )
    await flush()
    expect(capturedSignal?.aborted).toBe(false)
    expect(capturedCurrent?.()).toBe(true)

    // Another owner or a release arrives while the worker is still running.
    emit({
      type: 'state',
      state: snapshot({
        delegatedWriteOwner: {
          leaseId: 'lease-2',
          runId: 'run-2',
          specialistId: 'geometry-b',
          role: 'geometry',
          attachmentId: 'attachment-1',
          grantId: 'grant-1',
          projectGeneration: 1,
        },
      }),
    })
    expect(capturedSignal?.aborted).toBe(true)
    expect(capturedCurrent?.()).toBe(false)

    pending.resolve({
      ok: true,
      revision: 8,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    await flush()
    expect(
      invoke.mock.calls.filter((call) => call[0] === 'scene_reply'),
    ).toHaveLength(0)
  })

  it('discards a stale parallel reader result after its grant is removed', async () => {
    const { client, renderScene, invoke, emit } = setup()
    const pending = deferred<unknown>()
    renderScene.mockImplementationOnce(async () => pending.promise)
    const ownerGrant = {
      grantId: 'grant-1',
      attachmentId: 'attachment-1',
      clientName: 'modler-mcp',
      projectGeneration: 1,
    }
    const readerGrant = {
      grantId: 'grant-reader',
      attachmentId: 'attachment-reader',
      clientName: 'modler-mcp',
      projectGeneration: 1,
    }
    await client.subscribeScene('Project')
    emit({
      type: 'state',
      state: snapshot({
        activeGrant: ownerGrant,
        grants: [ownerGrant, readerGrant],
      }),
    })
    emit(
      requestEvent({
        requestId: 'stale-review',
        grantId: 'grant-reader',
        attachmentId: 'attachment-reader',
        action: 'render',
        render: { baseRevision: 7 },
        expiresAt: 60_000,
      }),
    )
    await flush()

    // The reviewer grant ends while the review render is still in flight.
    emit({
      type: 'state',
      state: snapshot({
        activeGrant: ownerGrant,
        grants: [ownerGrant],
      }),
    })
    pending.resolve({
      ok: true,
      revision: 7,
      width: 32,
      height: 24,
      png: 'iVBORw0KGgo=',
    })
    await flush()
    expect(
      invoke.mock.calls.filter((call) => call[0] === 'scene_reply'),
    ).toHaveLength(0)
  })
})
