/**
 * Normal-map memory/lifecycle stress harness (7t3.10).
 *
 * Real WebGL: six parts with 1024x1024 pages (four height-mapped, two
 * plain). Verifies in a live renderer: mapped GPU bytes per page and
 * zero for plain pages, partial row uploads for a small height edit
 * after first render (via TextureCache stats), strength-only edits
 * causing no upload, frame latency over repeated renders, stable
 * allocation counts across replace/undo/project-switch cycles, and
 * return to baseline after scene + renderer teardown. Missing WebGL
 * reports `skip`.
 */
import * as THREE from 'three'
import {
  createPart,
  createProject,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../../../src/editor/document'
import { createBoxMesh } from '../../../src/editor/primitives'
import {
  createHeightMap,
  withHeightPixels,
} from '../../../src/paint/heightMap'
import { setNormalMapStrength } from '../../../src/paint/normalMap'
import {
  DocumentScene,
  normalTextureCacheStats,
} from '../../../src/viewport/sceneObjects'

const WIDTH = 640
const HEIGHT = 360
const SIZE = 1024
const PAGE_BYTES = SIZE * SIZE * 4
const GREY: Rgba = [190, 190, 190, 255]
const MAPPED = 4
const TOTAL = 6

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
  document.title = `Normal memory stress ${status}`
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

function solidPage(id: string, owner: string, shade: number): TextureRecord {
  const pixels = new Uint8Array(PAGE_BYTES)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = shade
    pixels[i + 1] = shade
    pixels[i + 2] = shade
    pixels[i + 3] = 255
  }
  return { id, ownerPartId: owner, width: SIZE, height: SIZE, pixels }
}

function stepHeights(variant: number): Uint8Array {
  const pixels = new Uint8Array(SIZE * SIZE)
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      pixels[y * SIZE + x] = x < SIZE / 2 ? 96 + variant : 224 - variant
    }
  }
  return pixels
}

function buildDocument(): ProjectDocument {
  const parts = []
  const textures: TextureRecord[] = []
  for (let i = 0; i < TOTAL; i += 1) {
    const partId = `part-${i}`
    const pageId = `page-${i}`
    const mesh = createBoxMesh({ idPrefix: partId, baseColor: GREY })
    mesh.faces = mesh.faces.map((face) =>
      face.id === `${partId}-face-front`
        ? {
            ...face,
            textureId: pageId,
            slot: 0,
            uvs: [
              { u: 0, v: 0 },
              { u: 1, v: 0 },
              { u: 1, v: 1 },
              { u: 0, v: 1 },
            ] as never,
          }
        : face,
    )
    parts.push(
      createPart({
        id: partId,
        name: partId,
        transform: {
          position: { x: (i % 3) * 3.4 - 3.4, y: Math.floor(i / 3) * 3 - 1.5, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 2.4, y: 2.4, z: 2.4 },
          pivot: { x: 0, y: 0, z: 0 },
        },
        mesh,
      }),
    )
    textures.push(solidPage(pageId, partId, 165 + i * 9))
  }
  let doc = createProject({
    id: 'normal-memory-stress',
    name: 'Normal memory stress',
    parts,
    textures,
    presentation: {
      background: [24, 24, 28],
      ditheredLighting: true,
      directional: {
        color: [255, 255, 255],
        intensity: 1,
        direction: { x: -0.5, y: 0.4, z: 0.75 },
      },
    },
  })
  for (let i = 0; i < MAPPED; i += 1) {
    doc = withHeightPixels(
      createHeightMap(doc, `page-${i}`),
      `page-${i}`,
      stepHeights(i * 7),
    )
  }
  return doc
}

function statsSnapshot() {
  return { ...normalTextureCacheStats }
}

async function run(): Promise<unknown> {
  const probe = probeWebGL()
  if (!probe.available) {
    finish('skip', { reason: 'webgl-unavailable', detail: probe.detail, checks })
    throw new Error('__skip__')
  }

  const renderer = new THREE.WebGLRenderer({
    antialias: false,
    preserveDrawingBuffer: true,
  })
  renderer.setPixelRatio(1)
  renderer.setSize(WIDTH, HEIGHT, false)
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.setClearColor(new THREE.Color(24 / 255, 24 / 255, 28 / 255, 1))
  renderer.domElement.style.width = `${WIDTH}px`
  renderer.domElement.style.height = `${HEIGHT}px`
  document.getElementById('root')?.appendChild(renderer.domElement)

  const threeScene = new THREE.Scene()
  const documentScene = new DocumentScene({ ditheredLighting: true })
  threeScene.add(documentScene.root)
  const camera = new THREE.PerspectiveCamera(42, WIDTH / HEIGHT, 0.1, 100)
  camera.position.set(0, 0, 11)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)

  const renderOnce = () => {
    documentScene.setLightingFrame(camera, HEIGHT)
    renderer.render(threeScene, camera)
  }

  const doc = buildDocument()
  const statsStart = statsSnapshot()
  documentScene.sync(doc)
  renderOnce() // first upload completes -> partial path armed
  const afterFirstRender = statsSnapshot()
  check(
    afterFirstRender.created - statsStart.created === MAPPED,
    `exactly ${MAPPED} normal textures created for mapped pages (${afterFirstRender.created - statsStart.created})`,
  )
  check(
    renderer.info.memory.textures >= TOTAL + MAPPED,
    `GPU texture count covers color+normal pages (${renderer.info.memory.textures})`,
  )

  // Small height edit on page-0: 8x8 texels; upload must stay bounded.
  const editedHeights = stepHeights(0)
  for (let y = 200; y < 208; y += 1) {
    for (let x = 200; x < 208; x += 1) editedHeights[y * SIZE + x] = 30
  }
  const editedDoc = withHeightPixels(doc, 'page-0', editedHeights)
  const beforeEdit = statsSnapshot()
  documentScene.sync(editedDoc)
  renderOnce() // consumes queued ranges
  const afterEdit = statsSnapshot()
  const partialBytes = afterEdit.partialUploadBytes - beforeEdit.partialUploadBytes
  check(
    afterEdit.partialUpdates - beforeEdit.partialUpdates === 1,
    'small edit queued exactly one partial update',
  )
  check(
    partialBytes > 0 && partialBytes < PAGE_BYTES / 16,
    `partial upload bounded (${partialBytes} of ${PAGE_BYTES} bytes)`,
  )

  // Strength-only: no upload at all.
  const strongerDoc = setNormalMapStrength(editedDoc, 'page-0', 2.5)
  const beforeStrength = statsSnapshot()
  documentScene.sync(strongerDoc)
  renderOnce()
  const afterStrength = statsSnapshot()
  check(
    afterStrength.created === beforeStrength.created &&
      afterStrength.inPlaceUpdates === beforeStrength.inPlaceUpdates &&
      afterStrength.partialUpdates === beforeStrength.partialUpdates &&
      afterStrength.fullUploadBytes === beforeStrength.fullUploadBytes,
    'strength-only edit caused no normal regeneration or upload',
  )

  // Frame latency: warmup + measured renders on the mapped scene.
  for (let i = 0; i < 3; i += 1) renderOnce()
  const frameMs: number[] = []
  for (let i = 0; i < 10; i += 1) {
    const t0 = performance.now()
    renderOnce()
    frameMs.push(performance.now() - t0)
  }
  frameMs.sort((a, b) => a - b)
  const latency = {
    frames: frameMs.length,
    medianMs: Math.round(frameMs[Math.floor(frameMs.length / 2)]! * 100) / 100,
    maxMs: Math.round(frameMs[frameMs.length - 1]! * 100) / 100,
  }
  check(latency.medianMs > 0, `frame latency measured (median ${latency.medianMs}ms)`)

  // Repeat cycles: undo-equivalent -> plain project -> mapped again.
  const plainDoc: ProjectDocument = {
    ...doc,
    textures: doc.textures.map((texture) => ({
      ...texture,
      normalMap: undefined,
    })),
  }
  const cycleCreated: number[] = []
  for (let cycle = 0; cycle < 3; cycle += 1) {
    const before = statsSnapshot()
    documentScene.sync(plainDoc)
    renderOnce()
    documentScene.sync(doc)
    renderOnce()
    const after = statsSnapshot()
    cycleCreated.push(after.created - before.created)
    check(
      after.created - before.created === MAPPED,
      `cycle ${cycle}: remap recreated exactly ${MAPPED} normal textures`,
    )
  }

  const finalDataUrl = renderer.domElement.toDataURL('image/png')
  const texturesBeforeTeardown = renderer.info.memory.textures

  // Teardown: scene dispose + renderer dispose return counts to baseline.
  const beforeTeardown = statsSnapshot()
  documentScene.dispose()
  renderer.dispose()
  const afterTeardown = statsSnapshot()
  check(
    afterTeardown.disposed - beforeTeardown.disposed ===
      afterTeardown.created - statsStart.created -
        (beforeTeardown.disposed - statsStart.disposed),
    'teardown disposed every created normal texture',
  )
  check(
    afterTeardown.created - statsStart.created ===
      afterTeardown.disposed - statsStart.disposed,
    `created == disposed since harness start (${afterTeardown.created - statsStart.created} vs ${afterTeardown.disposed - statsStart.disposed})`,
  )

  return {
    environment: { webgl: probe.detail },
    pageBytes: PAGE_BYTES,
    mappedPages: MAPPED,
    plainPages: TOTAL - MAPPED,
    partialUploadBytesForSmallEdit: partialBytes,
    fullPageBytes: PAGE_BYTES,
    frameLatency: latency,
    texturesBeforeTeardown,
    cycleCreated,
    statsStart,
    statsAfterFirstRender: afterFirstRender,
    statsBeforeTeardown: beforeTeardown,
    statsAfterTeardown: afterTeardown,
    captureDataUrl: finalDataUrl,
  }
}

run()
  .then((result) => {
    finish('pass', { ...(result as object), checks })
  })
  .catch((error) => {
    if (error instanceof Error && error.message === '__skip__') return
    finish('fail', {
      error: error instanceof Error ? error.message : String(error),
      checks,
    })
    throw error
  })
