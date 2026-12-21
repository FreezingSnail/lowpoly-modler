import { afterEach, expect, it, vi } from 'vitest'
import { createProject } from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { createGifExporter, type GifStatus } from './sceneGifExport'
import type { GifCaptureSnapshot } from '../export/gifRenderer'

const dispose = vi.fn()
vi.mock('../export/gifRenderer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../export/gifRenderer')>()),
  openGifCaptureSession: async ({ plan }: GifCaptureSnapshot) => ({
    captureSample: (frame: number) =>
      new Uint8Array(plan.width * plan.height * 4).fill(255 - frame),
    dispose,
  }),
}))

const clipIds = ['fire', 'reload', 'idle', 'jam']
const cameraIds = ['fps', 'side']
const doc = createProject({
  name: 'Example',
  parts: [createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' })],
  clips: clipIds.map((id, index) => ({
    id,
    name: id,
    loop: true,
    endFrame: index + 2,
    tracks: [],
  })),
  cameras: [...cameraIds].reverse().map((id) => ({
    id,
    name: id,
    position: { x: 0, y: 1, z: 5 },
    target: { x: 0, y: 0, z: 0 },
    projection: 'perspective' as const,
    fovDegrees: 45,
  })),
})
const pin = { format: 'gif', baseRevision: 4 }
const start = { ...pin, clipIds, cameraIds, width: 128, height: 48 }
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
it('renders clip-major camera pairs, labels, grid dimensions and native GIF payloads', async () => {
  const fillText = vi.fn()
  vi.stubGlobal('document', {
    createElement: () => ({
      getContext: () => ({
        fillText,
        fillRect: vi.fn(),
        getImageData: () => ({ data: new Uint8Array(128 * 24 * 4) }),
      }),
    }),
  })
  const before = JSON.stringify(doc)
  const exporter = createGifExporter()
  const send = (input: Record<string, unknown>) =>
    exporter(input, 4, doc, () => true) as GifStatus
  const pending = send({
    ...start,
    output: 'both',
    frameStep: 2,
    background: [10, 20, 30],
  })
  expect(pending).toMatchObject({ outcome: 'pending', completed: 0 })
  const poll = { ...pin, requestId: pending.requestId }
  await vi.waitFor(() => expect(send(poll)).toMatchObject({ outcome: 'ready' }))
  const result = send(poll)
  expect(result.completed).toBe(result.total)
  expect(result.artifacts).toHaveLength(9)
  expect(
    result.artifacts?.slice(0, 8).map((a) => [a.clipId, a.cameraId]),
  ).toEqual(
    clipIds.flatMap((clip) => cameraIds.map((camera) => [clip, camera])),
  )
  expect(fillText).toHaveBeenCalledTimes(8)
  for (let artifactIndex = 0; artifactIndex <= 8; artifactIndex++) {
    const image = send({ ...poll, artifactIndex })
    const gif = atob(image.gif!)
    expect(gif.slice(0, 6)).toBe('GIF89a')
    expect(gif.length).toBe(image.byteLength)
    expect(image.nextOffset).toBeNull()
    expect(gif.charCodeAt(6) + 256 * gif.charCodeAt(7)).toBe(
      artifactIndex === 8 ? 256 : 128,
    )
    expect(gif.charCodeAt(8) + 256 * gif.charCodeAt(9)).toBe(
      artifactIndex === 8 ? 288 : 48,
    )
  }
  expect(send({ ...poll, artifactIndex: 0, offset: 1 }).gif).toBe(
    btoa(atob(send({ ...poll, artifactIndex: 0 }).gif!).slice(1)),
  )
  expect(dispose).toHaveBeenCalledTimes(8)
  expect(JSON.stringify(doc)).toBe(before)
})
it('validates before capture, pins polls and releases canceled jobs', async () => {
  const exporter = createGifExporter()
  const send = (input: Record<string, unknown>) =>
    exporter(input, 4, doc, () => true)
  expect(send({ ...start, baseRevision: 3 })).toMatchObject({
    code: 'stale-revision',
  })
  expect(send({ ...start, cameraIds: ['other'] })).toMatchObject({
    code: 'unknown-camera',
  })
  expect(send({ ...start, clipIds: ['other'] })).toMatchObject({
    code: 'unknown-clip',
  })
  expect(
    send({ ...start, output: 'grid', width: 1024, height: 1024 }),
  ).toMatchObject({ code: 'scene-too-large' })
  const pending = send(start) as GifStatus
  const poll = { ...pin, requestId: pending.requestId }
  expect(send(start)).toMatchObject({ outcome: 'busy' })
  expect(send({ ...poll, baseRevision: 5 })).toMatchObject({
    code: 'stale-revision',
  })
  expect(send({ ...poll, cancel: true })).toMatchObject({ outcome: 'canceled' })
  expect(send(poll)).toMatchObject({ code: 'invalid-arguments' })
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
})

it('exports a single transparent one-shot clip through the live API without mutating the session', async () => {
  const { createLiveEditorApi } = await import('./liveEditorApi')
  const { EditorSession } = await import('../editor/session')
  const session = new EditorSession(doc)
  const baseline = session.committedDocument
  const api = createLiveEditorApi({ session })
  const request = { format: 'gif', baseRevision: session.revision }
  const pending = (await api.exportScene({
    ...request,
    clipIds: ['fire'],
    cameraIds: ['fps'],
    repeat: false,
  })) as GifStatus
  expect(pending.outcome).toBe('pending')
  const poll = { ...request, requestId: pending.requestId }
  await vi.waitFor(async () =>
    expect(await api.exportScene(poll)).toMatchObject({ outcome: 'ready' }),
  )
  const image = (await api.exportScene({
    ...poll,
    artifactIndex: 0,
  })) as GifStatus
  expect(atob(image.gif!)).not.toContain('NETSCAPE2.0')
  expect(session.committedDocument).toBe(baseline)
  expect(session.revision).toBe(request.baseRevision)
  expect(session.canUndo).toBe(false)
})
