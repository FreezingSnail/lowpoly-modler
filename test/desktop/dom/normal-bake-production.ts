/**
 * Ordinary Bake action check inside the packaged desktop app
 * (lowpoly-modler-a8h.13).
 *
 * Uses the shared `NormalBakeJobRegistry` — the exact start/status/commit
 * dispatcher behind the Bake panel and `bake_surface_normals` — with no
 * executor/comparison switch. The host-selected default must run the native
 * Rust executor in the normal packaged build and the tested TypeScript
 * fallback when the native command is unavailable.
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
import { NormalBakeJobRegistry } from '../../../src/editor/normalBakeJobs'
import type { NormalBakeWorkerDiagnostics } from '../../../src/paint/normalBakeKernel'

const TEX = 64
const GREY: Rgba = [190, 190, 190, 255]

const checks: string[] = []
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(`Check failed: ${label}`)
  checks.push(label)
}

function finish(status: 'pass' | 'fail', detail: unknown): void {
  const result = document.getElementById('result')
  if (result !== null) {
    result.dataset.status = status
    result.textContent = JSON.stringify(detail)
  }
  document.body.dataset.result = status
  document.title = `Normal bake production ${status}`
  window.__BAKE_PRODUCTION_REPORT__ = { status, detail }
  window.__BAKE_PRODUCTION_DONE__ = true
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

declare global {
  interface Window {
    __BAKE_PRODUCTION_REPORT__?: unknown
    __BAKE_PRODUCTION_DONE__?: boolean
  }
}

async function run(): Promise<void> {
  try {
    const params = new URLSearchParams(location.search)
    const expectedExecutor = params.get('expect') ?? 'native'
    const document0 = createProject({
      id: 'normal-bake-production-fixture',
      name: 'Normal bake production fixture',
      parts: [receiverPart(), ridgeSourcePart()],
      textures: [greyTexture('page', 'receiver')],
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
    const session = new EditorSession(document0)
    const diagnostics: NormalBakeWorkerDiagnostics[] = []
    const registry = new NormalBakeJobRegistry({
      session,
      onBakeDiagnostics: (value) => diagnostics.push(value),
    })
    const revision = session.revision
    const started = registry.handle({
      action: 'start',
      baseRevision: revision,
      sourcePartIds: ['ridge'],
      receiverFaceIds: ['receiver-face-front'],
      projectionDistance: 0.8,
    })
    check(started.ok === true && typeof started.jobId === 'string', 'ordinary start returns jobId')
    const jobId = started.jobId as string
    const deadline = Date.now() + 90_000
    let status: Record<string, unknown> = {}
    let polls = 0
    while (Date.now() < deadline) {
      status = registry.handle({ action: 'status', jobId })
      polls += 1
      if (status.status !== 'running') break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    if (status.status !== 'ready') {
      throw new Error(
        `ordinary Bake action did not become ready: ${JSON.stringify(status)} diagnostics=${JSON.stringify(diagnostics)}`,
      )
    }
    const summary = status.summary as {
      totals?: {
        hitTexels?: number
        missTexels?: number
        textureBytes?: number
      }
    }
    const totals = summary.totals ?? {}
    check(Number(totals.hitTexels) > 0, 'ordinary Bake action produced hit texels')
    check(Number(totals.textureBytes) > 0, 'ordinary Bake action produced texture bytes')
    check(diagnostics.length > 0, 'host executor diagnostics were reported')
    const lastDiagnostic = diagnostics.at(-1)!
    check(
      lastDiagnostic.executor === expectedExecutor,
      `host executor was ${expectedExecutor} (got ${lastDiagnostic.executor}${lastDiagnostic.fallback ? `, fallback=${lastDiagnostic.fallback}` : ''})`,
    )
    if (expectedExecutor === 'typescript') {
      check(
        typeof lastDiagnostic.fallback === 'string' &&
          /Native backend unavailable/iu.test(lastDiagnostic.fallback),
        'TypeScript fallback recorded the unavailable native backend reason',
      )
    }
    const committed = registry.handle({
      action: 'commit',
      candidateId: status.candidateId,
      baseRevision: revision,
    })
    check(committed.ok === true, 'ordinary Bake action committed maps')
    const layer = session.document.textures[0]?.normalMap
    check(layer?.kind === 'png' && layer.sourceBytes.length > 0, 'committed normal PNG bytes present')
    registry.dispose()
    finish('pass', {
      protocol: location.protocol,
      origin: location.origin,
      expectedExecutor,
      executor: lastDiagnostic.executor,
      fallback: lastDiagnostic.fallback ?? null,
      diagnostics,
      polls,
      totals,
      committedRevision: committed.revision ?? null,
      committedNormalBytes: layer?.kind === 'png' ? layer.sourceBytes.length : 0,
      checks,
    })
  } catch (error) {
    finish('fail', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : null,
      checks,
    })
  }
}

void run()
