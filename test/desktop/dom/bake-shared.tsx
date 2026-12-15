/**
 * Normal-bake shared-page + scatter-removal evidence harness (8ya.3).
 *
 * Real WebGL + real bundled bake worker through the live API:
 * a striped-livery page shared by the receiver (center panel) and a
 * sharer panel; a shallow eligible ridge and a tall ineligible fin as
 * sources. start → ready (copy-page strategy, eligibility measured) →
 * candidate renders before/after under two lights with the eligible
 * shallow part hidden in the after view → commit maps + shallow removal
 * in one revision → replay → one undo restores maps/textures/parts →
 * direct desktop action on a fresh identical session commits identical
 * normal bytes (desktop/MCP parity). Synthetic fixture only.
 */
import {
  createPart,
  createProject,
  type Face,
  type Mesh,
  type TextureRecord,
} from '../../../src/editor/document'
import { createBoxMesh } from '../../../src/editor/primitives'
import { EditorSession } from '../../../src/editor/session'
import { startNormalBakeAction } from '../../../src/editor/normalBakeAction'
import { createLiveEditorApi } from '../../../src/scripting/liveEditorApi'

const WIDTH = 256
const HEIGHT = 256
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
  document.title = `Bake shared ${status}`
}

function probeWebGL(): { available: boolean; detail: string } {
  try {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('webgl2') ?? canvas.getContext('webgl')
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

function stripedTexture(id: string, ownerPartId: string): TextureRecord {
  const pixels = new Uint8Array(TEX * TEX * 4)
  for (let y = 0; y < TEX; y += 1) {
    for (let x = 0; x < TEX; x += 1) {
      const o = (y * TEX + x) * 4
      // Livery: vertical bands + a horizontal stripe, so preservation is visible.
      const band = Math.floor(x / 8) % 2 === 0
      pixels[o] = band ? 205 : 175
      pixels[o + 1] = band ? 120 : 95
      pixels[o + 2] = y > 28 && y < 36 ? 60 : 150
      pixels[o + 3] = 255
    }
  }
  return { id, ownerPartId, width: TEX, height: TEX, pixels }
}

function panelPart(id: string, offsetX: number, uvRect: [number, number, number, number]) {
  const mesh = createBoxMesh({ idPrefix: id, baseColor: [190, 150, 150, 255] })
  mesh.faces = mesh.faces.map((face) =>
    face.id === `${id}-face-front`
      ? {
          id: face.id,
          vertexIds: face.vertexIds,
          baseColor: face.baseColor,
          textureId: 'page',
          slot: 0,
          uvs: [
            { u: uvRect[0], v: uvRect[1] },
            { u: uvRect[2], v: uvRect[1] },
            { u: uvRect[2], v: uvRect[3] },
            { u: uvRect[0], v: uvRect[3] },
          ],
        }
      : face,
  )
  return createPart({
    id,
    name: id,
    transform: {
      position: { x: offsetX, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2.8, y: 1.9, z: 0.24 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function ridge(
  id: string,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  baseZ: number,
  topZ: number,
): ReturnType<typeof createPart> {
  const v = (name: string, x: number, y: number, z: number) => ({
    id: `${id}-${name}`,
    position: { x, y, z },
  })
  const xm = (x0 + x1) / 2
  const a = v('a', x0, y0, baseZ); const b = v('b', xm, y0, topZ); const c = v('c', xm, y1, topZ)
  const d = v('d', x0, y1, baseZ); const e = v('e', x1, y0, baseZ); const f = v('f', x1, y1, baseZ)
  const solid = (fid: string, vertexIds: string[]): Face => ({
    id: fid,
    vertexIds,
    baseColor: [120, 120, 200, 255],
    textureId: null,
    slot: null,
    uvs: null,
  })
  const mesh: Mesh = {
    vertices: [a, b, c, d, e, f],
    faces: [solid(`${id}-left`, [a.id, b.id, c.id, d.id]), solid(`${id}-right`, [b.id, e.id, f.id, c.id])],
  }
  return createPart({
    id,
    name: id,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh,
  })
}

function buildFixture() {
  return createProject({
    id: 'bake-shared-fixture',
    name: 'Bake shared fixture',
    parts: [
      panelPart('receiver', 0, [0, 0, 1, 1]),
      panelPart('sharer', 3.6, [0, 0, 0.5, 1]),
      ridge('shallow', -1.05, 1.05, -0.7, 0.7, 0.14, 0.22),
      ridge('tall', -1.9, 1.9, 1.15, 1.55, 0.14, 2.0),
    ],
    textures: [stripedTexture('page', 'receiver')],
    presentation: {
      background: [24, 24, 28],
      ditheredLighting: true,
      directional: {
        color: [255, 255, 255],
        intensity: 1,
        direction: { x: -0.75, y: 0, z: 0.66 },
      },
    },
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
  const document0 = buildFixture()
  const originalPagePixels = [...document0.textures[0]!.pixels]
  const session = new EditorSession(document0)
  const api = createLiveEditorApi({ session })
  const pin = session.revision
  const startArgs = (baseRevision: number): Record<string, unknown> => ({
    action: 'start',
    baseRevision,
    sourcePartIds: ['shallow', 'tall'],
    receiverFaceIds: ['receiver-face-front'],
    projectionDistance: 0.6,
  })

  const started = api.bakeSurfaceNormals(startArgs(pin))
  check(started.ok === true && typeof started.jobId === 'string', 'start returns jobId')
  const ready = await pollReady(api, started.jobId as string)
  check(
    ready.status === 'ready',
    `job becomes ready (${String(ready.status)}: ${JSON.stringify(ready.error ?? {})})`,
  )
  const candidateId = ready.candidateId as string
  const summary = ready.summary as {
    pages: Array<{ strategy: string; textureId: string; sourceTextureId: string; sharedWithPartIds: string[] }>
    totals: Record<string, unknown>
    eligibility: {
      eligibleRemovalPartIds: string[]
      retainedPartIds: string[]
      parts: Array<{ partId: string; eligible: boolean; reasons: string[]; coverageRatio: number }>
    }
  }
  check(summary.pages[0]!.strategy === 'copy-page', 'shared page uses copy-page strategy')
  check(summary.pages[0]!.sharedWithPartIds.includes('sharer'), 'sharer reported as preserved')
  check(
    summary.eligibility.eligibleRemovalPartIds.includes('shallow'),
    `shallow ridge eligible (${JSON.stringify(summary.eligibility.parts)})`,
  )
  check(summary.eligibility.retainedPartIds.includes('tall'), 'tall fin retained')
  const bakedTextureId = summary.pages[0]!.textureId

  const captures: Array<Record<string, unknown>> = []
  const render = async (id: string, light: 'left' | 'right', candidate: boolean): Promise<void> => {
    const result = await api.renderScene({
      baseRevision: pin,
      width: WIDTH,
      height: HEIGHT,
      lightDirection: LIGHTS[light],
      ...(candidate
        ? { bakeCandidateId: candidateId, removePartIds: ['shallow'] }
        : {}),
    })
    check(result.ok === true, `render ${id} ok`)
    if (!result.ok) return
    if (candidate) {
      check(result.bakeCandidateId === candidateId, `render ${id} echoes candidate`)
      check((result.removedPartIds ?? []).includes('shallow'), `render ${id} echoes removedPartIds`)
    }
    captures.push({ id, light, candidate, dataUrl: `data:image/png;base64,${result.png}` })
  }
  await render('before-left', 'left', false)
  await render('before-right', 'right', false)
  await render('after-left', 'left', true)
  await render('after-right', 'right', true)
  check(session.revision === pin, 'candidate renders do not mutate revision')

  // Ineligible removal rejects atomically, candidate retained.
  const rejected = api.bakeSurfaceNormals({
    action: 'commit', candidateId, baseRevision: pin, removePartIds: ['tall'],
  })
  check(rejected.ok === false && rejected.code === 'ineligible-removal', 'tall removal rejected ineligible')
  check(session.revision === pin, 'rejected removal applies nothing')

  // Commit maps + shallow removal in one revision.
  const committed = api.bakeSurfaceNormals({
    action: 'commit', candidateId, baseRevision: pin, removePartIds: ['shallow'],
  })
  check(committed.ok === true, 'commit with removal applies')
  check((committed.removedPartIds as string[]).includes('shallow'), 'commit echoes removedPartIds')
  check(session.revision === pin + 1, 'commit advances revision exactly once')
  const afterDoc = session.document
  check(!afterDoc.parts.some((p) => p.id === 'shallow'), 'shallow removed in same commit')
  check(afterDoc.parts.some((p) => p.id === 'tall'), 'tall retained after commit')
  const originalAfter = afterDoc.textures.find((t) => t.id === 'page')!
  check(originalAfter.normalMap === undefined, 'sharer page keeps no baked layer')
  check([...originalAfter.pixels].every((v, i) => v === originalPagePixels[i]), 'sharer livery bytes preserved exactly')
  const bakedPage = afterDoc.textures.find((t) => t.id === bakedTextureId)!
  check(bakedPage.normalMap?.kind === 'png', 'receiver copy carries baked png layer')
  check([...bakedPage.pixels].every((v, i) => v === originalPagePixels[i]), 'receiver copy colour bytes preserved exactly')
  const sharerFace = afterDoc.parts.find((p) => p.id === 'sharer')!.mesh.faces.find((f) => f.id === 'sharer-face-front')!
  check(sharerFace.textureId === 'page', 'sharer binding untouched')
  const mcpNormalBytes = bakedPage.normalMap!.kind === 'png' ? [...bakedPage.normalMap.sourceBytes] : []

  const replay = api.bakeSurfaceNormals({
    action: 'commit', candidateId, baseRevision: pin, removePartIds: ['shallow'],
  })
  check(replay.ok === true && replay.replayed === true, 'replayed commit returns outcome')
  check(session.revision === pin + 1, 'replay does not re-apply')

  // One undo restores maps, textures and parts exactly.
  check(session.undo() === true, 'undo applies')
  check(session.document === document0, 'undo restores pre-bake document exactly')
  check(session.document.parts.some((p) => p.id === 'shallow'), 'undo restores removed shallow part')

  // Desktop direct action on an identical fresh session: same bytes.
  const desktopSession = new EditorSession(buildFixture())
  const desktopResult = await startNormalBakeAction({
    session: desktopSession,
    sourcePartIds: ['shallow', 'tall'],
    receiverFaceIds: ['receiver-face-front'],
    projectionDistance: 0.6,
    removePartIds: ['shallow'],
  }).promise
  check(desktopResult.applied === true, 'desktop action applies with removal')
  const desktopPage = desktopSession.document.textures.find((t) => t.id === bakedTextureId)!
  const desktopBytes = desktopPage.normalMap!.kind === 'png' ? [...desktopPage.normalMap.sourceBytes] : []
  check(
    desktopBytes.length === mcpNormalBytes.length &&
      desktopBytes.every((v, i) => v === mcpNormalBytes[i]),
    'desktop and MCP normal bytes identical',
  )
  check(!desktopSession.document.parts.some((p) => p.id === 'shallow'), 'desktop commit removes shallow too')

  finish('pass', {
    checks,
    environment: { webgl: gl.detail },
    pin,
    readySummary: ready.summary,
    committedRevision: pin + 1,
    mcpNormalByteLength: mcpNormalBytes.length,
    desktopNormalByteLength: desktopBytes.length,
    normalBytesEqual: desktopBytes.every((v, i) => v === mcpNormalBytes[i]),
    captures,
  })
}

run().catch((error: unknown) => {
  finish('fail', {
    checks,
    error: error instanceof Error ? error.message : String(error),
  })
})
