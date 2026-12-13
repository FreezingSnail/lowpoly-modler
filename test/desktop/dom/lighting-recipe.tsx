/**
 * Reproducible mixed-scale MCP lighting recipe replay (M03,
 * lowpoly-modler-krs.4.3).
 *
 * Drives a disposable, locally rebuilt fixture through the exact in-process
 * handlers the desktop MCP tools forward to (`createLiveEditorApi`):
 *
 * 1. `inspectDetails({kind:'lighting'})` (M01 read) — the client discovers
 *    the revision and both point-light ids/values from the reply. Nothing
 *    about the fixture's ids or revision is hardcoded in the client phase.
 * 2. Fixed-camera `renderScene` (explicit camera, AA off) — before PNG.
 * 3. Stale pin and invalid-grain batches — both reject atomically; the
 *    client re-inspects instead of blind-retrying (no blind writes).
 * 4. One revision-pinned `set-presentation` (M02 edit): Balanced grain,
 *    camera-relative directional, and the discovered second point moved by
 *    a delta on top of its authored record. `pointLights` is resent whole,
 *    cloned from the authored reply, so the sibling survives byte-identical.
 * 5. Fixed-camera `renderScene` again — after PNG.
 * 6. `snapshotProject` native archive, decoded into a fresh session
 *    (reopen): lighting authored state and the fixed-camera render must
 *    match the after state exactly (sibling point, look and framing
 *    preserved across reopen).
 * 7. Guide-free matched editor capture: a standalone `DocumentScene`
 *    (the editor's scene graph without the Viewport overlay that owns
 *    gizmos/helpers) at the same explicit camera must match the MCP PNG
 *    on object pixels within 2 RGB bytes, and its object names are only
 *    the fixture part ids.
 *
 * Missing WebGL reports status `skip` (never `pass`). The live packaged-app
 * socket is not driven here; the runner records that leg as skipped.
 */
import * as THREE from 'three'
import { decode as decodePng } from 'fast-png'
import {
  createIdentityTransform,
  createProject,
  type ProjectDocument,
  type Rgba,
  type Vec3,
} from '../../../src/editor/document'
import { createPrimitivePart } from '../../../src/editor/primitives'
import { EditorSession } from '../../../src/editor/session'
import { decodeProjectArchive } from '../../../src/storage/projectArchive'
import { DocumentScene } from '../../../src/viewport/sceneObjects'
import {
  createLiveEditorApi,
  type LiveEditorApi,
} from '../../../src/scripting/liveEditorApi'
import type { LightingInspectionResult } from '../../../src/scripting/editDsl'

const WIDTH = 512
const HEIGHT = 384
const CAMERA_POSITION = { x: 20, y: 13, z: 26 }
const CAMERA_TARGET = { x: 0, y: 2, z: 0 }
const BACKGROUND: [number, number, number] = [24, 24, 28]

const checks: string[] = []
const transcript: Array<Record<string, unknown>> = []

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
  document.title = `Lighting recipe ${status}`
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function boxPart(options: {
  id: string
  name: string
  position: Vec3
  scale: Vec3
  color: Rgba
}): ProjectDocument['parts'][number] {
  const transform = createIdentityTransform()
  transform.position = { ...options.position }
  transform.scale = { ...options.scale }
  return createPrimitivePart({
    id: options.id,
    name: options.name,
    kind: 'box',
    baseColor: options.color,
    transform,
  })
}

/**
 * Disposable mixed-scale fixture, rebuilt locally on every run: a large
 * hull, thin trim, a fin and a mast. The seeded point ids are arbitrary
 * fixture-internal values; the client phase below never references them.
 */
function buildFixture(): ProjectDocument {
  return createProject({
    id: 'm03-recipe-fixture',
    name: 'M03 lighting recipe fixture',
    parts: [
      boxPart({
        id: 'hull',
        name: 'Hull',
        position: { x: 0, y: 0, z: 0 },
        scale: { x: 26, y: 7, z: 5 },
        color: [150, 140, 128, 255],
      }),
      boxPart({
        id: 'trim',
        name: 'Trim',
        position: { x: 7, y: 4.2, z: 2.8 },
        scale: { x: 2.2, y: 0.35, z: 0.5 },
        color: [196, 120, 70, 255],
      }),
      boxPart({
        id: 'fin',
        name: 'Fin',
        position: { x: -10, y: 4.5, z: 0 },
        scale: { x: 0.6, y: 3, z: 0.5 },
        color: [110, 138, 168, 255],
      }),
      boxPart({
        id: 'mast',
        name: 'Mast',
        position: { x: 11, y: 4, z: 0 },
        scale: { x: 0.25, y: 2, z: 0.25 },
        color: [84, 84, 92, 255],
      }),
    ],
    presentation: {
      ditheredLighting: true,
      directional: {
        color: [255, 255, 255],
        intensity: 1,
        direction: { x: 6, y: 10, z: 8 },
      },
      pointLights: [
        {
          id: 'seeded-point-q7',
          color: [255, 180, 90],
          position: { x: 8, y: 6, z: 7 },
          intensity: 1.5,
          range: 18,
        },
        {
          id: 'seeded-point-m2',
          color: [90, 160, 255],
          position: { x: -6, y: 7, z: -3 },
          intensity: 0.9,
          range: 14,
        },
      ],
    },
  })
}

function lightingOf(api: LiveEditorApi): LightingInspectionResult {
  return api.inspectDetails({ kind: 'lighting' }) as LightingInspectionResult
}

function renderRequest(baseRevision: number): Record<string, unknown> {
  return {
    baseRevision,
    width: WIDTH,
    height: HEIGHT,
    antialias: false,
    background: BACKGROUND,
    camera: {
      position: { ...CAMERA_POSITION },
      target: { ...CAMERA_TARGET },
      projection: 'perspective',
      fovDegrees: 42,
    },
  }
}

type RenderOk = {
  ok: true
  revision: number
  width: number
  height: number
  png: string
  fixedCamera?: unknown
  ditheredLighting: boolean
  antialias: boolean
  outline: boolean
  [key: string]: unknown
}

async function renderOf(
  api: LiveEditorApi,
  baseRevision: number,
): Promise<RenderOk> {
  const result = (await api.renderScene(renderRequest(baseRevision))) as RenderOk & {
    ok: false
    code?: string
    message?: string
  }
  check(result.ok === true, `renderScene ok at revision ${baseRevision}`)
  return result as RenderOk
}

function pngPixels(base64: string): Uint8Array {
  const decoded = decodePng(
    Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0)),
  )
  check(decoded.width === WIDTH && decoded.height === HEIGHT, 'PNG dimensions 512x384')
  return Uint8Array.from(decoded.data)
}

function pixelStats(
  a: Uint8Array,
  b: Uint8Array,
): { meanAbsDiff: number; maxDiff: number; changedFraction: number; mismatchesOver2: number } {
  let total = 0
  let maxDiff = 0
  let changed = 0
  let mismatches = 0
  const pixels = a.length / 4
  for (let i = 0; i < a.length; i += 4) {
    let pixelChanged = false
    for (let c = 0; c < 3; c += 1) {
      const diff = Math.abs(a[i + c] - b[i + c])
      total += diff
      if (diff > maxDiff) maxDiff = diff
      if (diff > 2) mismatches += 1
      if (diff > 0) pixelChanged = true
    }
    if (pixelChanged) changed += 1
  }
  return {
    meanAbsDiff: total / (pixels * 3),
    maxDiff,
    changedFraction: changed / pixels,
    mismatchesOver2: mismatches,
  }
}

/** Guide-free editor capture: standalone DocumentScene, no Viewport overlay. */
function editorCapture(doc: ProjectDocument): {
  pngDataUrl: string
  objectNames: string[]
  guideObjectNames: string[]
  renderedNames: string[]
  pixels: Uint8Array
} {
  const scene = new DocumentScene({ ditheredLighting: true })
  const threeScene = new THREE.Scene()
  threeScene.add(scene.root)
  scene.sync(doc)
  const renderer = new THREE.WebGLRenderer({
    antialias: false,
    preserveDrawingBuffer: true,
  })
  renderer.setPixelRatio(1)
  renderer.setSize(WIDTH, HEIGHT, false)
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.setClearColor(
    new THREE.Color(BACKGROUND[0] / 255, BACKGROUND[1] / 255, BACKGROUND[2] / 255, 1),
  )
  const camera = new THREE.PerspectiveCamera(42, WIDTH / HEIGHT, 0.1, 1000)
  camera.position.set(CAMERA_POSITION.x, CAMERA_POSITION.y, CAMERA_POSITION.z)
  camera.lookAt(CAMERA_TARGET.x, CAMERA_TARGET.y, CAMERA_TARGET.z)
  camera.updateMatrixWorld(true)
  scene.setLightingFrame(camera, HEIGHT)
  renderer.render(threeScene, camera)
  const objectNames: string[] = []
  scene.root.traverse((object) => {
    if (object.name !== '') objectNames.push(object.name)
  })
  // guidesRoot (socket guides) and outlineRoot are siblings of root in
  // DocumentScene; only root was added to threeScene above.
  const guideObjectNames: string[] = []
  scene.guidesRoot.traverse((object) => {
    if (object.name !== '') guideObjectNames.push(object.name)
  })
  const renderedNames: string[] = []
  threeScene.traverse((object) => {
    if (object.name !== '') renderedNames.push(object.name)
  })
  const pngDataUrl = renderer.domElement.toDataURL('image/png')
  const sample = document.createElement('canvas')
  sample.width = WIDTH
  sample.height = HEIGHT
  const ctx = sample.getContext('2d')
  check(ctx !== null, '2d sample canvas available')
  ctx.drawImage(renderer.domElement, 0, 0)
  const pixels = Uint8Array.from(ctx.getImageData(0, 0, WIDTH, HEIGHT).data)
  renderer.dispose()
  return { pngDataUrl, objectNames, guideObjectNames, renderedNames, pixels }
}

async function main(): Promise<void> {
  const probe = document.createElement('canvas')
  const gl =
    probe.getContext('webgl2') ??
    probe.getContext('webgl') ??
    probe.getContext('experimental-webgl')
  if (gl === null) {
    finish('skip', {
      reason: 'webgl-unavailable',
      detail: 'No WebGL context in this browser environment.',
      checks,
    })
    return
  }

  // Disposable session over the locally rebuilt fixture.
  const session = new EditorSession(buildFixture())
  const api = createLiveEditorApi({ session })
  check(session.document.parts.length === 4, 'fixture rebuilt locally (4 mixed-scale parts)')

  // 1. M01 read: discover revision, point ids and effective look.
  const before = lightingOf(api)
  transcript.push({ step: 'inspect-before', result: before })
  const discovered = before.authored.pointLights ?? []
  check(discovered.length === 2, 'client discovered two authored point lights')
  check(before.effective.space === 'world', 'before effective space is world (legacy absent)')
  check(before.effective.grain === null, 'before effective grain is null (legacy)')
  const sibling = clone(discovered[0])
  const target = clone(discovered[1])
  const discoveredIds = discovered.map((light) => light.id)

  // 2. Before render at the fixed camera, pinned to the inspected revision.
  const renderBefore = await renderOf(api, before.revision)
  transcript.push({
    step: 'render-before',
    baseRevision: before.revision,
    width: renderBefore.width,
    height: renderBefore.height,
    ditheredLighting: renderBefore.ditheredLighting,
    fixedCamera: renderBefore.fixedCamera ?? null,
  })

  // 3a. Stale-safe: a batch pinned to a wrong revision rejects atomically.
  const docBeforeStale = session.committedDocument
  const stale = api.execute({
    dslVersion: 1,
    baseRevision: before.revision + 7,
    label: 'M03 stale probe (must reject)',
    commands: [
      {
        type: 'set-presentation',
        grain: { cellPx: 2, strength: 0.65, bands: 4 },
      },
    ],
  })
  transcript.push({ step: 'stale-batch', result: stale })
  check(stale.ok === false, 'stale batch rejected')
  if (!stale.ok) check(stale.code === 'stale-revision', 'stale batch code is stale-revision')
  check(session.committedDocument === docBeforeStale, 'stale batch left document untouched')
  check(session.revision === before.revision, 'stale batch left revision untouched')

  // 3b. No blind writes: an invalid nested grain rejects at its field path,
  // and the valid point move in the same batch is not partially applied.
  const invalid = api.execute({
    dslVersion: 1,
    baseRevision: before.revision,
    label: 'M03 invalid grain probe (must reject)',
    commands: [
      {
        type: 'set-presentation',
        grain: { cellPx: 2, strength: 2, bands: 4 },
      },
      {
        type: 'set-presentation',
        pointLights: [sibling, target],
      },
    ],
  })
  transcript.push({ step: 'invalid-batch', result: invalid })
  check(invalid.ok === false, 'invalid grain batch rejected')
  if (!invalid.ok) {
    check(
      invalid.issues.some(
        (issue) => issue.path === 'commands[0].grain.strength' && issue.code === 'invalid-presentation',
      ),
      'invalid batch rejects at commands[0].grain.strength',
    )
  }
  check(session.committedDocument === docBeforeStale, 'invalid batch left document untouched')

  // Re-inspect after the rejections: the only legal edit basis is fresh state.
  const fresh = lightingOf(api)
  transcript.push({ step: 'inspect-after-rejections', result: fresh })
  check(fresh.revision === before.revision, 're-inspect revision unchanged after rejections')
  check(jsonEqual(fresh.authored, before.authored), 're-inspect authored unchanged')

  // 4. M02 edit: move the discovered target point (delta on its authored
  // record), set Balanced grain and a camera-relative key — one batch,
  // pinned to the freshly inspected revision. pointLights is resent whole
  // from authored clones so the sibling survives verbatim.
  const movedTarget = clone(target)
  movedTarget.position = {
    x: target.position.x + 5,
    y: target.position.y + 4,
    z: target.position.z + 9,
  }
  const edit = api.execute({
    dslVersion: 1,
    baseRevision: fresh.revision,
    label: 'M03 recipe: Balanced grain, camera sun, move second point',
    commands: [
      {
        type: 'set-presentation',
        ditheredLighting: true,
        grain: { cellPx: 2, strength: 0.65, bands: 4 },
        directional: {
          color: [255, 244, 230],
          intensity: 0.9,
          direction: { x: 0, y: 0.6, z: 0.8 },
        },
        directionSpace: 'camera',
        pointLights: [clone(sibling), movedTarget],
      },
    ],
  })
  transcript.push({ step: 'apply-edit', result: edit })
  check(edit.ok === true, 'recipe edit accepted')
  check(session.revision === fresh.revision + 1, 'edit advanced revision by exactly one')

  const after = lightingOf(api)
  transcript.push({ step: 'inspect-after', result: after })
  const afterPoints = after.authored.pointLights ?? []
  check(jsonEqual(afterPoints[0], sibling), 'sibling point record byte-identical after edit')
  check(afterPoints[1]?.id === target.id, 'moved point keeps its discovered id')
  check(
    jsonEqual({ ...afterPoints[1], position: target.position }, target),
    'moved point changed only its position',
  )
  check(
    jsonEqual(afterPoints[1]?.position, movedTarget.position),
    'moved point position is authored delta applied',
  )
  check(
    jsonEqual(after.authored.grain, { cellPx: 2, strength: 0.65, bands: 4 }),
    'after authored grain is Balanced',
  )
  check(after.authored.directionSpace === 'camera', 'after authored directionSpace is camera')
  check(after.effective.space === 'camera', 'after effective space is camera')
  check(
    jsonEqual(after.effective.direction, { x: 0, y: 0.6, z: 0.8 }),
    'after effective direction normalized in camera space',
  )

  // 5. After render, same fixed camera, pinned to the new revision.
  const renderAfter = await renderOf(api, after.revision)
  transcript.push({
    step: 'render-after',
    baseRevision: after.revision,
    width: renderAfter.width,
    height: renderAfter.height,
    ditheredLighting: renderAfter.ditheredLighting,
    fixedCamera: renderAfter.fixedCamera ?? null,
  })
  check(
    jsonEqual(renderAfter.fixedCamera, renderBefore.fixedCamera),
    'fixed camera identical before/after',
  )

  // 7. Guide-free matched editor capture of the after state.
  const editor = editorCapture(session.committedDocument)
  const partNames = new Set(session.committedDocument.parts.map((part) => part.name))
  transcript.push({
    step: 'editor-capture',
    objectNames: editor.objectNames,
    guideObjectNames: editor.guideObjectNames,
    renderedNames: editor.renderedNames,
    partNames: [...partNames],
  })
  check(
    editor.objectNames.every((name) => name === 'DocumentScene' || partNames.has(name)),
    'editor capture root contains only the document scene and part objects',
  )
  check(
    jsonEqual([...new Set(editor.renderedNames)].sort(), [...new Set(editor.objectNames)].sort()),
    'rendered editor scene excludes guidesRoot (guide-free capture)',
  )

  // 6. Native snapshot round trip: snapshot, decode into a fresh session,
  // re-inspect and re-render at the same fixed camera.
  const snapshot = await api.snapshotProject({ baseRevision: after.revision })
  transcript.push({
    step: 'snapshot',
    ok: snapshot.ok,
    revision: snapshot.ok ? snapshot.revision : null,
    filename: snapshot.ok ? snapshot.filename : null,
    byteLength: snapshot.ok ? snapshot.byteLength : null,
  })
  check(snapshot.ok === true, 'snapshotProject ok')
  if (!snapshot.ok) return
  const archiveBytes = Uint8Array.from(atob(snapshot.bytes), (ch) => ch.charCodeAt(0))
  check(archiveBytes.length === snapshot.byteLength, 'snapshot byte length matches payload')
  const reopenedDocument = decodeProjectArchive(archiveBytes)
  const reopenedSession = new EditorSession(reopenedDocument)
  const reopenedApi = createLiveEditorApi({ session: reopenedSession })
  const reopened = lightingOf(reopenedApi)
  transcript.push({ step: 'inspect-reopened', result: reopened })
  check(
    jsonEqual(reopened.authored, after.authored),
    'reopened authored lighting equals after authored (sibling point, look preserved)',
  )
  const renderReopened = await renderOf(reopenedApi, reopened.revision)
  transcript.push({
    step: 'render-reopened',
    baseRevision: reopened.revision,
    width: renderReopened.width,
    height: renderReopened.height,
    ditheredLighting: renderReopened.ditheredLighting,
    fixedCamera: renderReopened.fixedCamera ?? null,
  })
  check(
    jsonEqual(renderReopened.fixedCamera, renderAfter.fixedCamera),
    'fixed camera identical after reopen (framing preserved)',
  )

  // Pixel comparisons on the decoded PNGs.
  const beforePixels = pngPixels(renderBefore.png)
  const afterPixels = pngPixels(renderAfter.png)
  const reopenedPixels = pngPixels(renderReopened.png)
  const beforeAfter = pixelStats(beforePixels, afterPixels)
  const afterReopened = pixelStats(afterPixels, reopenedPixels)
  check(beforeAfter.changedFraction > 0.005, 'before/after PNGs differ (light+grain applied)')
  check(beforeAfter.meanAbsDiff > 0.05, 'before/after mean pixel diff is measurable')
  check(afterReopened.maxDiff === 0, 'after/reopened PNG pixels identical')
  check(afterReopened.changedFraction === 0, 'after/reopened changed fraction is zero')

  // Editor-vs-MCP object-pixel match (guide-free matched capture).
  // The editor clear colour passes through output colour-space
  // conversion, so sample the editor background from a corner pixel
  // (the fixture is centred; corners are background) instead of
  // comparing against the requested sRGB bytes.
  const editorBg = [editor.pixels[0], editor.pixels[1], editor.pixels[2]]
  let objectPixels = 0
  let editorMaxDiff = 0
  let editorMismatches = 0
  for (let i = 0; i < editor.pixels.length; i += 4) {
    const isBackground =
      Math.abs(editor.pixels[i] - editorBg[0]) <= 2 &&
      Math.abs(editor.pixels[i + 1] - editorBg[1]) <= 2 &&
      Math.abs(editor.pixels[i + 2] - editorBg[2]) <= 2
    if (isBackground) continue
    objectPixels += 1
    for (let c = 0; c < 3; c += 1) {
      const diff = Math.abs(editor.pixels[i + c] - afterPixels[i + c])
      if (diff > editorMaxDiff) editorMaxDiff = diff
      if (diff > 2) editorMismatches += 1
    }
  }
  transcript.push({
    step: 'editor-match',
    objectPixels,
    maxDiff: editorMaxDiff,
    mismatchesOver2: editorMismatches,
  })
  check(objectPixels > 1000, 'editor capture has >1000 object pixels')
  check(editorMaxDiff <= 2, 'editor vs MCP object pixels match within 2 RGB bytes')
  check(editorMismatches === 0, 'editor vs MCP has zero object-pixel mismatches over 2')

  finish('pass', {
    checks,
    transcript,
    discoveredIds,
    lighting: { before, after, reopened },
    renders: {
      before: {
        png: renderBefore.png,
        width: renderBefore.width,
        height: renderBefore.height,
        revision: renderBefore.revision,
        ditheredLighting: renderBefore.ditheredLighting,
        fixedCamera: renderBefore.fixedCamera ?? null,
      },
      after: {
        png: renderAfter.png,
        width: renderAfter.width,
        height: renderAfter.height,
        revision: renderAfter.revision,
        ditheredLighting: renderAfter.ditheredLighting,
        fixedCamera: renderAfter.fixedCamera ?? null,
      },
      reopened: {
        png: renderReopened.png,
        width: renderReopened.width,
        height: renderReopened.height,
        revision: renderReopened.revision,
        ditheredLighting: renderReopened.ditheredLighting,
        fixedCamera: renderReopened.fixedCamera ?? null,
      },
      editorPngDataUrl: editor.pngDataUrl,
    },
    snapshot: {
      filename: snapshot.filename,
      byteLength: snapshot.byteLength,
      bytesBase64: snapshot.bytes,
    },
    pixels: {
      beforeAfter,
      afterReopened,
      editorMatch: {
        objectPixels,
        maxDiff: editorMaxDiff,
        mismatchesOver2: editorMismatches,
      },
    },
  })
}

void main().catch((error) => {
  finish('fail', {
    error: error instanceof Error ? error.message : String(error),
    checks,
    transcript,
  })
})
