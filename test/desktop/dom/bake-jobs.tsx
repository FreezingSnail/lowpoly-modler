/**
 * Normal-bake job/candidate/commit evidence harness (8ya.2).
 *
 * Drives the real `createLiveEditorApi` with the real bundled bake worker
 * (Vite dev worker graph): start → status poll → candidate renders
 * before/after under two opposing light directions (source hidden in
 * the after view) → commit → relief-pages → replayed commit → undo,
 * then a cancelled job and a stale-invalidated job. Deterministic
 * synthetic fixture only; no project files are touched.
 */
import {
  createPart,
  createProject,
  type Face,
  type Mesh,
  type Rgba,
  type TextureRecord,
} from '../../../src/editor/document'
import { createBoxMesh } from '../../../src/editor/primitives'
import { EditorSession } from '../../../src/editor/session'
import { createLiveEditorApi } from '../../../src/scripting/liveEditorApi'

const WIDTH = 256
const HEIGHT = 256
const GREY: Rgba = [190, 190, 190, 255]
const TEX = 64

const checks: string[] = []
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(`Check failed: ${label}`)
  checks.push(label)
}

function finish(status: 'pass' | 'fail' | 'skip', detail: unknown): void {
  const result = document.getElementById('result')
  if (result !== null) {
    result.dataset.status = status
    result.textContent = JSON.stringify(detail)
  }
  document.body.dataset.result = status
  document.title = `Bake jobs ${status}`
}

function probeWebGL(): { available: boolean; detail: string } {
  try {
    const canvas = document.createElement('canvas')
    const context =
      canvas.getContext('webgl2') ?? canvas.getContext('webgl')
    if (context === null) return { available: false, detail: 'no webgl/webgl2 context' }
    const debug = context.getExtension('WEBGL_debug_renderer_info')
    const renderer = debug
      ? String(context.getParameter(debug.UNMASKED_RENDERER_WEBGL))
      : String(context.getParameter(context.RENDERER))
    return {
      available: true,
      detail: `${context instanceof WebGL2RenderingContext ? 'webgl2' : 'webgl'}: ${renderer}`,
    }
  } catch (error) {
    return {
      available: false,
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}

function greyTexture(id: string, ownerPartId: string): TextureRecord {
  const pixels = new Uint8Array(TEX * TEX * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = GREY[0]
    pixels[index + 1] = GREY[1]
    pixels[index + 2] = GREY[2]
    pixels[index + 3] = 255
  }
  return { id, ownerPartId, width: TEX, height: TEX, pixels }
}

function receiverPart() {
  const mesh = createBoxMesh({ idPrefix: 'receiver', baseColor: GREY })
  mesh.faces = mesh.faces.map((face) =>
    face.id === 'receiver-face-front'
      ? {
          id: face.id,
          vertexIds: face.vertexIds,
          baseColor: face.baseColor,
          textureId: 'page',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        }
      : face,
  )
  return createPart({
    id: 'receiver',
    name: 'receiver',
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2.8, y: 1.9, z: 0.24 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function ridgeSourcePart() {
  const v = (name: string, x: number, y: number, z: number) => ({
    id: `ridge-${name}`,
    position: { x, y, z },
  })
  const a = v('a', -1.05, -0.7, 0.16)
  const b = v('b', 0, -0.7, 0.62)
  const c = v('c', 0, 0.7, 0.62)
  const d = v('d', -1.05, 0.7, 0.16)
  const e = v('e', 1.05, -0.7, 0.16)
  const f = v('f', 1.05, 0.7, 0.16)
  const solid = (id: string, vertexIds: string[]): Face => ({
    id,
    vertexIds,
    baseColor: [120, 120, 200, 255],
    textureId: null,
    slot: null,
    uvs: null,
  })
  const mesh: Mesh = {
    vertices: [a, b, c, d, e, f],
    faces: [
      solid('ridge-left', [a.id, b.id, c.id, d.id]),
      solid('ridge-right', [b.id, e.id, f.id, c.id]),
    ],
  }
  return createPart({
    id: 'ridge',
    name: 'ridge',
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

const LIGHTS = {
  left: { x: -0.75, y: 0, z: 0.66 },
  right: { x: 0.75, y: 0, z: 0.66 },
} as const

async function pollReady(
  api: ReturnType<typeof createLiveEditorApi>,
  jobId: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 60_000
  let status: Record<string, unknown> = {}
  while (Date.now() < deadline) {
    status = api.bakeSurfaceNormals({ action: 'status', jobId })
    if (status.status !== 'running') return status
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`bake job ${jobId} did not settle`)
}

async function run(): Promise<void> {
  const gl = probeWebGL()
  if (!gl.available) {
    finish('skip', { reason: 'webgl-unavailable', detail: gl.detail, checks })
    return
  }
  const document0 = createProject({
    id: 'bake-jobs-fixture',
    name: 'Bake jobs fixture',
    parts: [receiverPart(), ridgeSourcePart()],
    textures: [greyTexture('page', 'receiver')],
    presentation: {
      background: [24, 24, 28],
      ditheredLighting: true,
      directional: {
        color: [255, 255, 255],
        intensity: 1,
        direction: LIGHTS.left,
      },
    },
  })
  const session = new EditorSession(document0)
  const api = createLiveEditorApi({ session })
  const startArgs = (baseRevision: number): Record<string, unknown> => ({
    action: 'start',
    baseRevision,
    sourcePartIds: ['ridge'],
    receiverFaceIds: ['receiver-face-front'],
    projectionDistance: 0.8,
  })

  // start → status → ready (real worker).
  const pin = session.revision
  const started = api.bakeSurfaceNormals(startArgs(pin))
  check(started.ok === true && typeof started.jobId === 'string', 'start returns jobId')
  const ready = await pollReady(api, started.jobId as string)
  check(ready.status === 'ready', 'job becomes ready')
  check(typeof ready.candidateId === 'string', 'ready carries candidateId')
  const candidateId = ready.candidateId as string
  const summary = ready.summary as { totals: Record<string, unknown> }
  check(Number(summary.totals.hitTexels) > 0, 'candidate has hit texels')
  check(Number(summary.totals.textureBytes) > 0, 'candidate has texture bytes')

  // Candidate comparison renders under two lights.
  const captures: Array<Record<string, unknown>> = []
  const render = async (
    id: string,
    light: 'left' | 'right',
    candidate: boolean,
  ): Promise<void> => {
    const result = await api.renderScene({
      baseRevision: pin,
      width: WIDTH,
      height: HEIGHT,
      lightDirection: LIGHTS[light],
      ...(candidate
        ? { bakeCandidateId: candidateId, hidePartIds: ['ridge'] }
        : {}),
    })
    check(result.ok === true, `render ${id} ok`)
    if (!result.ok) return
    if (candidate) {
      check(result.bakeCandidateId === candidateId, `render ${id} echoes candidate`)
    }
    captures.push({
      id,
      light,
      candidate,
      dataUrl: `data:image/png;base64,${result.png}`,
    })
  }
  await render('before-left', 'left', false)
  await render('before-right', 'right', false)
  await render('after-left', 'left', true)
  await render('after-right', 'right', true)
  check(session.revision === pin, 'candidate renders do not mutate revision')

  // Commit → relief-pages → replay → undo.
  const committed = api.bakeSurfaceNormals({
    action: 'commit',
    candidateId,
    baseRevision: pin,
  })
  check(committed.ok === true, 'commit applies')
  const committedRevision = committed.revision as number
  check(session.revision === committedRevision, 'commit advances revision once')
  const reliefAfter = api.inspectDetails({ kind: 'relief-pages' }) as unknown as {
    pages: Array<{ textureId: string; sourceKind: string; authoredBytes: number }>
  }
  const reliefPage = reliefAfter.pages.find((page) => page.textureId === 'page')
  check(reliefPage?.sourceKind === 'png', 'relief-pages shows baked png layer')
  check((reliefPage?.authoredBytes ?? 0) > 0, 'relief page has authored bytes')
  const committedBytes = session.document.textures.find((t) => t.id === 'page')!.normalMap!
  check(committedBytes.kind === 'png', 'committed layer is png')

  const replay = api.bakeSurfaceNormals({
    action: 'commit',
    candidateId,
    baseRevision: pin,
  })
  check(replay.ok === true && replay.replayed === true, 'replayed commit returns outcome')
  check(replay.revision === committedRevision, 'replayed commit returns same revision')
  check(session.revision === committedRevision, 'replay does not re-apply')

  check(session.undo() === true, 'undo applies')
  const reliefUndone = api.inspectDetails({ kind: 'relief-pages' }) as unknown as {
    pages: Array<{ sourceKind: string }>
  }
  check(
    reliefUndone.pages.find((page) => page.sourceKind === 'png') === undefined,
    'undo removes baked layer',
  )

  // Cancellation of a fresh running job.
  const cancelRevision = session.revision
  const cancelStart = api.bakeSurfaceNormals(startArgs(cancelRevision))
  check(cancelStart.ok === true, 'second start ok')
  const cancelled = api.bakeSurfaceNormals({
    action: 'cancel',
    jobId: cancelStart.jobId,
  })
  check(cancelled.ok === true, 'cancel ok')
  const cancelStatus = api.bakeSurfaceNormals({
    action: 'status',
    jobId: cancelStart.jobId,
  })
  check(cancelStatus.status === 'cancelled', 'cancelled job reports cancelled')
  check(session.revision === cancelRevision, 'cancel leaves revision untouched')

  // Stale invalidation by a scene edit.
  const staleRevision = session.revision
  const staleStart = api.bakeSurfaceNormals(startArgs(staleRevision))
  check(staleStart.ok === true, 'third start ok')
  const staleReady = await pollReady(api, staleStart.jobId as string)
  check(staleReady.status === 'ready', 'third job ready before edit')
  session.apply((doc) => ({ ...doc, name: 'Edited elsewhere' }))
  const staleStatus = api.bakeSurfaceNormals({
    action: 'status',
    jobId: staleStart.jobId,
  })
  check(staleStatus.status === 'invalidated', 'edit invalidates ready candidate')
  const staleCommit = api.bakeSurfaceNormals({
    action: 'commit',
    candidateId: staleReady.candidateId,
    baseRevision: staleRevision,
  })
  check(staleCommit.ok === false, 'stale commit rejected')

  finish('pass', {
    checks,
    environment: { webgl: gl.detail },
    pin,
    readySummary: ready.summary,
    committedRevision,
    reliefAfterBytes: reliefPage?.authoredBytes ?? null,
    committedLayerBytes: committedBytes.kind === 'png' ? committedBytes.sourceBytes.length : null,
    cancellation: { cancel: cancelled, status: cancelStatus },
    stale: { status: staleStatus, commit: staleCommit },
    captures,
  })
}

run().catch((error: unknown) => {
  finish('fail', {
    checks,
    error: error instanceof Error ? error.message : String(error),
  })
})
