/**
 * Frigate normal-bake acceptance harness (lowpoly-modler-hdf).
 *
 * Drives the real `createLiveEditorApi` (the same dispatch behind the
 * native MCP `bake_surface_normals` tool) with the real bundled bake
 * worker against a staged copy of the supplied Manta Frigate project
 * (injected by the runner as `window.__FRIGATE_SOURCE_B64__`; the
 * original file is never touched). Two bounded runs: deck/ventral
 * optimized scatter sources onto `arcing-hull` dorsal / ventral faces.
 * Modes: `probe` (start→status only, no commit) and `full`
 * (renders, commit with explicit eligible removals, relief-pages,
 * one-step undo/redo checks, GLB export, archive re-encode + reopen).
 */
import type { ProjectDocument } from '../../../src/editor/document'
import { EditorSession } from '../../../src/editor/session'
import { createLiveEditorApi } from '../../../src/scripting/liveEditorApi'
import { buildSceneGlb } from '../../../src/scripting/sceneExport'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../../../src/storage/projectArchive'

declare global {
  interface Window {
    __FRIGATE_SOURCE_B64__?: string
    __frigateBinaries?: Record<string, string>
  }
}

const params = new URLSearchParams(location.search)
const MODE = params.get('mode') ?? 'full'
const PROJECTION_DISTANCE = Number(params.get('proj') ?? '1.5')
const SUPERSAMPLE = params.get('ss') !== null ? Number(params.get('ss')) : undefined
const WIDTH = 512
const HEIGHT = 512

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
  document.title = `Bake frigate ${status}`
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

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** Structural snapshot for undo/redo equality reporting. */
function snapshot(doc: ProjectDocument): Record<string, unknown> {
  return {
    partCount: doc.parts.length,
    faceCount: doc.parts.reduce((s, p) => s + p.mesh.faces.length, 0),
    partIds: doc.parts.map((p) => p.id).sort(),
    textures: doc.textures.map((t) => ({
      id: t.id,
      width: t.width,
      height: t.height,
      normalKind: t.normalMap?.kind ?? null,
      normalBytes: t.normalMap?.kind === 'png' ? t.normalMap.sourceBytes.length : null,
    })),
  }
}

const LIGHTS = {
  left: { x: -0.65, y: 0.55, z: 0.52 },
  right: { x: 0.65, y: 0.55, z: 0.52 },
} as const

type Api = ReturnType<typeof createLiveEditorApi>

async function pollReady(
  api: Api,
  jobId: string,
  transcript: Array<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const startedAt = Date.now()
  const deadline = startedAt + 10 * 60_000
  let status: Record<string, unknown> = {}
  let polls = 0
  while (Date.now() < deadline) {
    status = api.bakeSurfaceNormals({ action: 'status', jobId })
    polls += 1
    if (status.status !== 'running') break
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  transcript.push({
    label: 'status-poll-settled',
    jobId,
    polls,
    durationMs: Date.now() - startedAt,
    status: status.status,
  })
  return status
}

async function run(): Promise<void> {
  const gl = probeWebGL()
  if (!gl.available) {
    finish('skip', { reason: 'webgl-unavailable', detail: gl.detail, checks })
    return
  }
  const sourceB64 = window.__FRIGATE_SOURCE_B64__
  check(typeof sourceB64 === 'string' && sourceB64.length > 0, 'staged source injected')
  const sourceBytes = base64ToBytes(sourceB64!)
  const decodeStarted = Date.now()
  const document0 = decodeProjectArchive(sourceBytes)
  const decodeMs = Date.now() - decodeStarted

  const session = new EditorSession(document0)
  const api = createLiveEditorApi({ session })
  const transcript: Array<Record<string, unknown>> = []
  const timings: Record<string, unknown> = { decodeMs, mode: MODE, projectionDistance: PROJECTION_DISTANCE }
  const binaries: Record<string, string> = {}
  window.__frigateBinaries = binaries

  const bakeCall = (value: Record<string, unknown>): Record<string, unknown> => {
    const t0 = Date.now()
    const response = api.bakeSurfaceNormals(value)
    transcript.push({
      label: `bake:${String(value.action)}`,
      request: value,
      response,
      durationMs: Date.now() - t0,
      sessionRevision: session.revision,
    })
    return response
  }

  // Source measurements.
  const hull = document0.parts.find((p) => p.id === 'arcing-hull')
  check(hull !== undefined, 'arcing-hull present')
  const hullFacesByTexture: Record<string, string[]> = {}
  for (const face of hull!.mesh.faces) {
    const key = face.textureId ?? '<null>'
    ;(hullFacesByTexture[key] ??= []).push(face.id)
  }
  // Expanded receivers (8ya.4 follow-up): the design calls for the
  // arcing-hull faces AND nearby painted armor that actually receives
  // detail. Offline support analysis of the staged copy showed deck
  // scatter components sitting over the angular-course/command parts
  // sharing whole-hull-dorsal and over the painted-armor plates
  // (hull-livery-* pages), and ventral scatter over the chine parts
  // sharing whole-hull-ventral plus the ventral inspection panels —
  // restricting receivers to arcing-hull faces alone falsely reports
  // missing-projection (no texel samples over armor) and inflated
  // surface height (measured only down to the hull). Receiver set =
  // every mapped face on the run page, plus every mapped face of the
  // measured support parts for that side. No thresholds change.
  const mappedFaceIdsOnPage = (page: string): string[] => {
    const ids: string[] = []
    for (const part of document0.parts) {
      for (const face of part.mesh.faces) {
        if (face.textureId === page && face.uvs !== null) ids.push(face.id)
      }
    }
    return ids
  }
  const mappedFaceIdsOfParts = (pattern: RegExp): string[] => {
    const ids: string[] = []
    for (const part of document0.parts) {
      if (!pattern.test(part.id)) continue
      for (const face of part.mesh.faces) {
        if (face.textureId !== null && face.uvs !== null) ids.push(face.id)
      }
    }
    return ids
  }
  const receiverFaceIdsFor = (side: 'dorsal' | 'ventral'): string[] => {
    const page = side === 'dorsal' ? 'whole-hull-dorsal' : 'whole-hull-ventral'
    const support = side === 'dorsal'
      ? mappedFaceIdsOfParts(/painted-armor|fleet-number-plate/)
      : mappedFaceIdsOfParts(/ventral-inspection-panel/)
    return [...new Set([...mappedFaceIdsOnPage(page), ...support])]
  }
  const optimized = document0.parts.filter((p) => /optimized/.test(p.id))
  const deckSources = optimized.filter((p) => /-deck-optimized/.test(p.id)).map((p) => p.id)
  const ventralSources = optimized.filter((p) => /-ventral-optimized/.test(p.id)).map((p) => p.id)
  const sourceMeasurement = {
    partCount: document0.parts.length,
    faceCount: document0.parts.reduce((s, p) => s + p.mesh.faces.length, 0),
    groupCount: document0.groups.length,
    clipCount: document0.clips?.length ?? 0,
    textureCount: document0.textures.length,
    textures: document0.textures.map((t) => ({
      id: t.id, width: t.width, height: t.height,
      hasNormalMap: t.normalMap !== undefined,
    })),
    hullFaceCountsByTexture: Object.fromEntries(
      Object.entries(hullFacesByTexture).map(([k, v]) => [k, v.length]),
    ),
    optimizedSourceCount: optimized.length,
    optimizedSourceFaces: optimized.reduce((s, p) => s + p.mesh.faces.length, 0),
    deckSourcePartIds: deckSources,
    ventralSourcePartIds: ventralSources,
    deckSourceFaces: optimized.filter((p) => /-deck-optimized/.test(p.id)).reduce((s, p) => s + p.mesh.faces.length, 0),
    ventralSourceFaces: optimized.filter((p) => /-ventral-optimized/.test(p.id)).reduce((s, p) => s + p.mesh.faces.length, 0),
    expandedReceiverFaceCounts: {
      dorsal: receiverFaceIdsFor('dorsal').length,
      ventral: receiverFaceIdsFor('ventral').length,
    },
  }
  check(optimized.length === 27, `27 optimized sources (got ${optimized.length})`)

  const summary = api.inspectDetails({ kind: 'summary' }) as unknown as Record<string, unknown>
  transcript.push({ label: 'inspect:summary', response: summary })

  const exportGlb = async (label: string, rev: number): Promise<Record<string, unknown>> => {
    const t0 = Date.now()
    const viaApi = await api.exportScene({ baseRevision: rev })
    const durationMs = Date.now() - t0
    if (viaApi.ok && 'glb' in viaApi) {
      binaries[label] = viaApi.glb as string
      return {
        label, via: 'exportScene', ok: true, revision: rev,
        filename: (viaApi as { filename?: string }).filename ?? null,
        byteLength: (viaApi as { byteLength?: number }).byteLength ?? null,
        durationMs,
      }
    }
    const directStarted = Date.now()
    const artifact = await buildSceneGlb(session.document, rev, { baseRevision: rev })
    binaries[label] = bytesToBase64(artifact.bytes)
    return {
      label, via: 'buildSceneGlb-direct', ok: true, revision: rev,
      apiFailure: viaApi.ok ? null : { code: (viaApi as { code?: string }).code, message: (viaApi as { message?: string }).message },
      filename: artifact.filename, byteLength: artifact.byteLength,
      durationMs, directDurationMs: Date.now() - directStarted,
    }
  }

  const runs: Array<Record<string, unknown>> = []
  const captures: Array<Record<string, unknown>> = []

  const views = {
    dorsal: {
      grazing: { yawDegrees: 35, tiltDegrees: -35 },
      overhead: { yawDegrees: 0, tiltDegrees: -90 },
    },
    ventral: {
      grazing: { yawDegrees: 35, tiltDegrees: 35 },
      overhead: { yawDegrees: 0, tiltDegrees: 90 },
    },
  } as const

  const doRun = async (side: 'dorsal' | 'ventral'): Promise<Record<string, unknown>> => {
    const sourcePartIds = side === 'dorsal' ? deckSources : ventralSources
    const receiverFaceIds = receiverFaceIdsFor(side)
    const pin = session.revision
    const preRunDoc = session.document
    const t0 = Date.now()
    const started = bakeCall({
      action: 'start', baseRevision: pin, sourcePartIds, receiverFaceIds,
      projectionDistance: PROJECTION_DISTANCE, normalStrength: 1,
      ...(SUPERSAMPLE !== undefined ? { supersample: SUPERSAMPLE } : {}),
    })
    check(started.ok === true && typeof started.jobId === 'string', `${side} start ok (${JSON.stringify(started).slice(0, 300)})`)
    const jobId = started.jobId as string
    const ready = await pollReady(api, jobId, transcript)
    const runRecord: Record<string, unknown> = {
      side, pin, sourcePartIds, receiverFaceIdsCount: receiverFaceIds.length,
      receiverFaceIds, started, readyStatus: ready.status,
      readyError: ready.error ?? null,
      bakeDurationMs: Date.now() - t0,
      summary: ready.summary ?? null,
      candidateId: ready.candidateId ?? null,
    }
    runs.push(runRecord)
    if (ready.status !== 'ready') return runRecord
    const candidateId = ready.candidateId as string
    const summaryReady = ready.summary as {
      eligibility: { eligibleRemovalPartIds: string[]; retainedPartIds: string[] }
    }
    const eligible = summaryReady.eligibility.eligibleRemovalPartIds

    if (MODE === 'probe') return runRecord

    // Comparison renders: before (committed) vs after (candidate with
    // eligible removals hidden), two views x two opposing lights.
    for (const viewName of ['grazing', 'overhead'] as const) {
      const view = views[side][viewName]
      for (const lightName of ['left', 'right'] as const) {
        for (const phase of ['before', 'after'] as const) {
          const id = `${side}-${viewName}-${phase}-${lightName}`
          const rt0 = Date.now()
          const result = await api.renderScene({
            baseRevision: pin, width: WIDTH, height: HEIGHT,
            yawDegrees: view.yawDegrees, tiltDegrees: view.tiltDegrees,
            lightDirection: LIGHTS[lightName],
            ...(phase === 'after'
              ? { bakeCandidateId: candidateId, removePartIds: eligible }
              : {}),
          })
          const durationMs = Date.now() - rt0
          transcript.push({ label: `render:${id}`, ok: result.ok, durationMs, view, light: LIGHTS[lightName] })
          check(result.ok === true, `render ${id} ok (${JSON.stringify(result).slice(0, 300)})`)
          if (!result.ok) continue
          captures.push({
            id, side, view: viewName, phase, light: lightName,
            yawDegrees: view.yawDegrees, tiltDegrees: view.tiltDegrees,
            lightDirection: LIGHTS[lightName],
            candidate: phase === 'after',
            removedPartIds: phase === 'after' ? eligible : [],
            durationMs,
            dataUrl: `data:image/png;base64,${result.png}`,
          })
        }
      }
    }
    check(session.revision === pin, `${side} candidate renders do not mutate revision`)

    const preCommitSnapshot = snapshot(session.document)
    const commitStarted = Date.now()
    const committed = bakeCall({
      action: 'commit', candidateId, baseRevision: pin, removePartIds: eligible,
    })
    runRecord.commitDurationMs = Date.now() - commitStarted
    runRecord.commit = committed
    check(committed.ok === true, `${side} commit ok (${JSON.stringify(committed).slice(0, 500)})`)
    check(session.revision === pin + 1, `${side} commit advances revision exactly once`)
    const committedDoc = session.document
    runRecord.postCommitSnapshot = snapshot(committedDoc)

    const relief = api.inspectDetails({ kind: 'relief-pages' }) as unknown as Record<string, unknown>
    runRecord.reliefPagesAfterCommit = relief
    transcript.push({ label: `inspect:relief-pages:${side}`, response: relief })

    // Lost-response replay must not re-apply.
    const replay = bakeCall({ action: 'commit', candidateId, baseRevision: pin, removePartIds: eligible })
    runRecord.replay = replay
    check(session.revision === pin + 1, `${side} replay does not re-apply`)

    // One-step undo restores the pre-commit document object exactly;
    // redo reapplies the committed object.
    check(session.undo() === true, `${side} undo applies`)
    runRecord.undoRestoresPreCommitExactly = session.document === preRunDoc
    runRecord.undoSnapshotMatches = JSON.stringify(snapshot(session.document)) === JSON.stringify(preCommitSnapshot)
    check(session.document === preRunDoc, `${side} undo restores pre-commit document exactly (identity)`)
    check(session.redo() === true, `${side} redo applies`)
    runRecord.redoRestoresCommittedExactly = session.document === committedDoc
    check(session.document === committedDoc, `${side} redo restores committed document exactly (identity)`)
    return runRecord
  }

  if (MODE === 'full') {
    const beforeExport = await exportGlb('glbBefore', session.revision)
    timings.exportBefore = beforeExport
    transcript.push({ label: 'export:before', response: beforeExport })
  }

  await doRun('dorsal')
  if (MODE === 'full') await doRun('ventral')

  const resultDetail: Record<string, unknown> = {
    checks,
    environment: { webgl: gl.detail },
    mode: MODE,
    sourceMeasurement,
    summaryRevision: summary.revision ?? null,
    timings,
    runs,
    captures,
    transcript,
    finalSnapshot: snapshot(session.document),
    finalRevision: session.revision,
    binaryKeys: Object.keys(binaries),
  }

  if (MODE === 'full') {
    const afterExport = await exportGlb('glbAfter', session.revision)
    timings.exportAfter = afterExport
    transcript.push({ label: 'export:after', response: afterExport })
    resultDetail.binaryByteLengths = Object.fromEntries(
      Object.entries(binaries).map(([k, v]) => [k, Math.floor((v.length * 3) / 4)]),
    )

    const encodeStarted = Date.now()
    const archiveBytes = encodeProjectArchive(session.document)
    timings.encodeArchiveMs = Date.now() - encodeStarted
    timings.archiveByteLength = archiveBytes.length
    binaries.archiveAfter = bytesToBase64(archiveBytes)

    const reopenStarted = Date.now()
    const reopened = decodeProjectArchive(archiveBytes)
    timings.reopenMs = Date.now() - reopenStarted
    resultDetail.reopenedArchive = snapshot(reopened)
    check(
      reopened.parts.length === session.document.parts.length &&
        reopened.textures.filter((t) => t.normalMap !== undefined).length ===
          session.document.textures.filter((t) => t.normalMap !== undefined).length,
      'reopened archive matches committed counts and relief layers',
    )
    resultDetail.binaryKeys = Object.keys(binaries)
  }

  finish('pass', resultDetail)
}

run().catch((error: unknown) => {
  finish('fail', {
    checks,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack?.slice(0, 4000) : null,
  })
})
