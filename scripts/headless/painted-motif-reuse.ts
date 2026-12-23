import { performance } from 'node:perf_hooks'
import {
  createIdentityTransform,
  createPart,
  createProject,
} from '../../src/editor/document'
import { EditorSession } from '../../src/editor/session'
import { createLiveEditorApi, type LiveEditorApi } from '../../src/scripting/liveEditorApi'
import type { EditBatchPreflightResult } from '../../src/scripting/editDsl'
import { facePaintBounds } from '../../src/paint/fillFace'

const WIDTH = 128
const HEIGHT = 32
const BACKGROUND = [16, 24, 40, 255] as const
const INK = [235, 195, 72, 255] as const
const RED_INK = [220, 64, 72, 255] as const
const STRIP_IDS = ['feather-a', 'feather-b', 'feather-mirror', 'feather-red', 'feather-independent'] as const
const FACE_IDS = STRIP_IDS.map((id) => `${id}-face-top`)

export type MotifStrategyResult = {
  readonly commandCount: number
  readonly primitiveCount: number
  readonly serializedBytes: number
  readonly preflightMs: number
  readonly applyMs: number
  readonly preflightOk: boolean
  readonly samples: readonly (readonly number[])[]
  readonly repairs: number
}

export interface PaintedMotifReuseReport {
  readonly baseline: MotifStrategyResult
  readonly shared: MotifStrategyResult
  readonly correspondingTexelSamplesMatch: boolean
  readonly mirroredOrientationPreserved: boolean
  readonly naiveUnflippedMirrorWouldChangeOrientation: boolean
  readonly baselineEditIsolation: boolean
  readonly intentionalSharedEditCoupling: boolean
  readonly independentNeighborUnchanged: boolean
  readonly undoRestoresSharedPixels: boolean
  readonly patternCandidate: {
    readonly kind: 'window-grid'
    readonly serializedBytes: number
    readonly exactMotifMatch: boolean
  }
  readonly preserved: {
    readonly partIds: boolean
    readonly faceIds: boolean
    readonly transformsAndPivots: boolean
    readonly animationTracks: boolean
  }
}

type Command = Record<string, unknown>
type Batch = { dslVersion: 1; baseRevision: number; commands: Command[] }

function freshDocument() {
  const parts = STRIP_IDS.map((id, index) => {
    const transform = createIdentityTransform()
    transform.position = { x: index * 1.25, y: 0, z: 0 }
    const outline = [
      [-0.48, 0], [-0.34, 0.16], [-0.16, 0.25], [0.08, 0.28],
      [0.3, 0.2], [0.46, 0.05], [0.35, -0.1], [0.12, -0.2],
      [-0.12, -0.22], [-0.34, -0.13],
    ] as const
    return createPart({
      id,
      name: `Low-poly feather strip ${index + 1}`,
      transform,
      mesh: {
        vertices: outline.map(([x, z], vertexIndex) => ({
          id: `${id}-v${vertexIndex + 1}`,
          position: { x, y: 0, z },
        })),
        faces: [{
          id: `${id}-face-top`,
          vertexIds: outline.map((_, vertexIndex) => `${id}-v${vertexIndex + 1}`),
          textureId: null,
          slot: null,
          uvs: null,
          baseColor: [100, 130, 170, 255],
        }],
      },
    })
  })
  return createProject({
    id: 'painted-motif-demo',
    name: 'Painted motif reuse demo',
    parts,
    clips: [{
      id: 'feather-sway',
      name: 'Feather sway',
      endFrame: 24,
      loop: true,
      tracks: [{
        nodeId: STRIP_IDS[0],
        keys: [
          { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          { frame: 24, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0.1, z: 0, w: 0.995 } },
        ],
      }],
    }],
  })
}

function motif(color: readonly number[] = INK) {
  return [
    {
      kind: 'filled-rectangle',
      start: { x: 0.12, y: 0.24 },
      end: { x: 0.54, y: 0.39 },
      color: [...color],
      space: 'face',
    },
    {
      kind: 'line',
      start: { x: 0.54, y: 0.39 },
      end: { x: 0.88, y: 0.72 },
      color: [...color],
      space: 'face',
    },
  ]
}

function allocate(textureId: string, partId: string, faceId: string): Command {
  return {
    type: 'allocate-face-region',
    textureId,
    name: textureId,
    partId,
    faceId,
    width: WIDTH,
    height: HEIGHT,
    background: [...BACKGROUND],
  }
}

function draw(faceId: string, shapes: ReturnType<typeof motif>): Command {
  return { type: 'draw-face-shapes', faceId, shapes }
}

function baselineBatch(): Batch {
  const commands: Command[] = []
  for (let index = 0; index < STRIP_IDS.length; index += 1) {
    const partId = STRIP_IDS[index] as string
    const faceId = FACE_IDS[index] as string
    const textureId = `sheet-${partId}`
    commands.push(allocate(textureId, partId, faceId))
    commands.push({
      type: 'project-uv',
      partId,
      faceIds: [faceId],
      textureId,
      plane: 'XZ',
      rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
      ...(index === 2 ? { flipU: true } : {}),
    })
    const shapes = index === 3 ? motif(RED_INK) : motif()
    commands.push(draw(faceId, shapes))
  }
  return { dslVersion: 1, baseRevision: 0, commands }
}

function sharedBatch(): Batch {
  const commands: Command[] = [allocate('sheet-feather-shared', STRIP_IDS[0], FACE_IDS[0])]
  const fullRect = { x: 0, y: 0, width: WIDTH, height: HEIGHT }
  for (const index of [0, 1, 2]) {
    commands.push({
      type: 'project-uv',
      partId: STRIP_IDS[index],
      faceIds: [FACE_IDS[index]],
      textureId: 'sheet-feather-shared',
      plane: 'XZ',
      rect: fullRect,
      ...(index === 2 ? { flipU: true } : {}),
    })
  }
  commands.push(allocate('sheet-feather-red', STRIP_IDS[3], FACE_IDS[3]))
  commands.push(allocate('sheet-feather-independent', STRIP_IDS[4], FACE_IDS[4]))
  for (const index of [3, 4]) {
    commands.push({
      type: 'project-uv',
      partId: STRIP_IDS[index],
      faceIds: [FACE_IDS[index]],
      textureId: index === 3 ? 'sheet-feather-red' : 'sheet-feather-independent',
      plane: 'XZ',
      rect: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
    })
  }
  commands.push(draw(FACE_IDS[0], motif()))
  commands.push(draw(FACE_IDS[3], motif(RED_INK)))
  commands.push(draw(FACE_IDS[4], motif()))
  return { dslVersion: 1, baseRevision: 0, commands }
}

function batchBytes(batch: Batch): number {
  return Buffer.byteLength(JSON.stringify(batch), 'utf8')
}

function preflight(api: LiveEditorApi, batch: Batch): EditBatchPreflightResult {
  return api.inspectDetails({
    kind: 'edit-batch-preflight',
    baseRevision: batch.baseRevision,
    commands: batch.commands,
  }) as EditBatchPreflightResult
}

function sampleFace(document: ReturnType<typeof freshDocument>, faceId: string, point: readonly [number, number]): number[] {
  const part = document.parts.find((candidate) => candidate.mesh.faces.some((face) => face.id === faceId))
  const face = part?.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined || face.textureId === null) throw new Error(`missing mapped face ${faceId}`)
  if (part === undefined) throw new Error(`missing owner for ${faceId}`)
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)
  if (texture === undefined) throw new Error(`missing texture for ${faceId}`)
  const bounds = facePaintBounds(texture, face)
  if (bounds === null) throw new Error(`missing paint bounds for ${faceId}`)
  const [u, v] = point
  const x = bounds.x + Math.round(u * (bounds.width - 1))
  const y = bounds.y + Math.round(v * (bounds.height - 1))
  const offset = (y * texture.width + x) * 4
  return Array.from(texture.pixels.slice(offset, offset + 4))
}

const SAMPLES: readonly (readonly [number, number])[] = [
  [0, 0],
  [1, 0],
  [0, 1],
  [1, 1],
  [0.14, 0.29],
  [0.36, 0.31],
  [0.67, 0.5],
  [0.82, 0.67],
  [0.5, 0.85],
]

function measuredSamples(document: ReturnType<typeof freshDocument>): number[][] {
  return FACE_IDS.flatMap((faceId) => SAMPLES.map((point) => sampleFace(document, faceId, point)))
}

function runBatch(batch: Batch): {
  session: EditorSession
  api: LiveEditorApi
  result: MotifStrategyResult
} {
  const session = new EditorSession(freshDocument())
  const api = createLiveEditorApi({ session })
  const startPreflight = performance.now()
  const checked = preflight(api, batch)
  const preflightMs = performance.now() - startPreflight
  const startApply = performance.now()
  const applied = api.execute(batch)
  const applyMs = performance.now() - startApply
  if (!checked.ok || !applied.ok) {
    throw new Error(`fixture failed: preflight=${JSON.stringify(checked)} apply=${JSON.stringify(applied)}`)
  }
  const primitiveCount = batch.commands.reduce((total, command) =>
    total + (command.type === 'draw-face-shapes' && Array.isArray(command.shapes) ? command.shapes.length : 0), 0)
  return {
    session,
    api,
    result: {
      commandCount: batch.commands.length,
      primitiveCount,
      serializedBytes: batchBytes(batch),
      preflightMs,
      applyMs,
      preflightOk: checked.ok,
      samples: measuredSamples(session.document),
      repairs: 0,
    },
  }
}

export function runPaintedMotifReuseDemo(): PaintedMotifReuseReport {
  const baselineBatchValue = baselineBatch()
  const sharedBatchValue = sharedBatch()
  const baselineRun = runBatch(baselineBatchValue)
  const sharedRun = runBatch(sharedBatchValue)
  const baselineDocument = baselineRun.session.document
  const sharedBeforeEdit = sharedRun.session.document
  const correspondingTexelSamplesMatch = FACE_IDS.every((faceId, index) =>
    SAMPLES.every((point) => {
      return JSON.stringify(sampleFace(baselineDocument, faceId, point)) ===
        JSON.stringify(sampleFace(sharedBeforeEdit, faceId, point))
    }),
  )
  const isFlippedU = (document: ReturnType<typeof freshDocument>, faceId: string) => {
    const part = document.parts.find((candidate) => candidate.mesh.faces.some((face) => face.id === faceId))!
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)!
    const minX = Math.min(...face.vertexIds.map((id) => part.mesh.vertices.find((vertex) => vertex.id === id)!.position.x))
    const maxX = Math.max(...face.vertexIds.map((id) => part.mesh.vertices.find((vertex) => vertex.id === id)!.position.x))
    const minUv = face.uvs[face.vertexIds.findIndex((id) => part.mesh.vertices.find((vertex) => vertex.id === id)!.position.x === minX)]!
    const maxUv = face.uvs[face.vertexIds.findIndex((id) => part.mesh.vertices.find((vertex) => vertex.id === id)!.position.x === maxX)]!
    return maxUv.u < minUv.u
  }
  const baselineMirrorFlipped = isFlippedU(baselineDocument, FACE_IDS[2])
  const sharedMirrorFlipped = isFlippedU(sharedBeforeEdit, FACE_IDS[2])
  const sharedTextureBefore = Uint8Array.from(sharedBeforeEdit.textures.find((item) => item.id === 'sheet-feather-shared')!.pixels)
  const independentBefore = Uint8Array.from(sharedBeforeEdit.textures.find((item) => item.id === 'sheet-feather-independent')!.pixels)
  const baselineBTextureBefore = Uint8Array.from(baselineDocument.textures.find((item) => item.id === 'sheet-feather-b')!.pixels)

  const patchShape = [{
    kind: 'filled-rectangle',
    start: { x: 0.1, y: 0.82 },
    end: { x: 0.24, y: 0.92 },
    color: [48, 210, 180, 255],
    space: 'face',
  }]
  const baselinePatch = baselineRun.api.execute({
    dslVersion: 1,
    baseRevision: baselineRun.session.revision,
    commands: [draw(FACE_IDS[0], patchShape)],
  })
  const baselineEditIsolation = baselinePatch.ok && baselineRun.session.document.textures.find((item) => item.id === 'sheet-feather-b')!.pixels.every((value, index) => value === baselineBTextureBefore[index])
  baselineRun.session.undo()

  const sharedPatch = sharedRun.api.execute({
    dslVersion: 1,
    baseRevision: sharedRun.session.revision,
    commands: [draw(FACE_IDS[0], patchShape)],
  })
  const sharedAfterEdit = sharedRun.session.document
  const sharedPixelsChanged = sharedAfterEdit.textures.find((item) => item.id === 'sheet-feather-shared')!.pixels.some((value, index) => value !== sharedTextureBefore[index])
  const independentNeighborUnchanged = sharedAfterEdit.textures.find((item) => item.id === 'sheet-feather-independent')!.pixels.every((value, index) => value === independentBefore[index])
  const intentionalSharedEditCoupling = sharedPatch.ok && sharedPixelsChanged &&
    FACE_IDS.slice(0, 3).every((faceId) => sharedAfterEdit.parts.flatMap((part) => part.mesh.faces).find((face) => face.id === faceId)?.textureId === 'sheet-feather-shared')
  const undoOk = sharedRun.session.undo()
  const undoRestoresSharedPixels = undoOk && sharedRun.session.document.textures.find((item) => item.id === 'sheet-feather-shared')!.pixels.every((value, index) => value === sharedTextureBefore[index])

  const partsBefore = freshDocument().parts
  const partsAfter = sharedRun.session.document.parts
  const patternSession = new EditorSession(freshDocument())
  const patternApi = createLiveEditorApi({ session: patternSession })
  const patternSetupBatch: Batch = {
    dslVersion: 1,
    baseRevision: 0,
    commands: [
      allocate('sheet-pattern-probe', STRIP_IDS[0], FACE_IDS[0]),
      draw(FACE_IDS[0], motif()),
    ],
  }
  if (!preflight(patternApi, patternSetupBatch).ok || !patternApi.execute(patternSetupBatch).ok) {
    throw new Error('pattern comparison fixture setup failed')
  }
  const motifPixels = Uint8Array.from(patternSession.document.textures.find((item) => item.id === 'sheet-pattern-probe')!.pixels)
  const patternCommand = {
    type: 'paint-pattern',
    faceId: FACE_IDS[0],
    pattern: 'window-grid',
    color: [235, 195, 72, 255],
    columns: 4,
    rows: 1,
  }
  const patternBatch: Batch = { dslVersion: 1, baseRevision: patternSession.revision, commands: [patternCommand] }
  const patternPreflight = preflight(patternApi, patternBatch)
  const patternApplied = patternApi.execute(patternBatch)
  const patternPixels = patternSession.document.textures.find((item) => item.id === 'sheet-pattern-probe')!.pixels
  const patternExactMatch = patternApplied.ok && patternPreflight.ok && patternPixels.every((value, index) => value === motifPixels[index])

  const transformsEqual = (a: typeof partsBefore, b: typeof partsAfter) =>
    a.every((part, index) => {
      const after = b[index]
      return after !== undefined && part.id === after.id &&
        JSON.stringify([part.position, part.rotation, part.scale, part.pivot]) ===
          JSON.stringify([after.position, after.rotation, after.scale, after.pivot])
    })

  const baselineResult = baselineRun.result
  const sharedResult = {
    ...sharedRun.result,
    samples: measuredSamples(sharedBeforeEdit),
  }
  return {
    baseline: baselineResult,
    shared: sharedResult,
    correspondingTexelSamplesMatch,
    mirroredOrientationPreserved: baselineMirrorFlipped && sharedMirrorFlipped,
    naiveUnflippedMirrorWouldChangeOrientation: baselineMirrorFlipped,
    baselineEditIsolation,
    intentionalSharedEditCoupling,
    independentNeighborUnchanged,
    undoRestoresSharedPixels,
    patternCandidate: {
      kind: 'window-grid',
      serializedBytes: Buffer.byteLength(JSON.stringify(patternCommand), 'utf8'),
      exactMotifMatch: patternExactMatch,
    },
    preserved: {
      partIds: partsBefore.map((part) => part.id).join('|') === partsAfter.map((part) => part.id).join('|'),
      faceIds: partsBefore.flatMap((part) => part.mesh.faces.map((face) => face.id)).join('|') ===
        partsAfter.flatMap((part) => part.mesh.faces.map((face) => face.id)).join('|'),
      transformsAndPivots: transformsEqual(partsBefore, partsAfter),
      animationTracks: JSON.stringify(freshDocument().clips) === JSON.stringify(sharedRun.session.document.clips),
    },
  }
}

if (process.argv[1]?.endsWith('/painted-motif-reuse.ts')) {
  const first = runPaintedMotifReuseDemo()
  const second = runPaintedMotifReuseDemo()
  const deterministic = JSON.stringify({
    baseline: { ...first.baseline, preflightMs: 0, applyMs: 0 },
    shared: { ...first.shared, preflightMs: 0, applyMs: 0 },
    baselineSamples: second.baseline.samples,
    sharedSamples: second.shared.samples,
  })
  const expected = JSON.stringify({
    baseline: { ...second.baseline, preflightMs: 0, applyMs: 0 },
    shared: { ...second.shared, preflightMs: 0, applyMs: 0 },
    baselineSamples: second.baseline.samples,
    sharedSamples: second.shared.samples,
  })
  const summarizeStrategy = (strategy: MotifStrategyResult) => ({
    commandCount: strategy.commandCount,
    shapePrimitives: strategy.primitiveCount,
    serializedBytes: strategy.serializedBytes,
    preflightMs: Number(strategy.preflightMs.toFixed(3)),
    applyMs: Number(strategy.applyMs.toFixed(3)),
    repairs: strategy.repairs,
    sampledRgba: strategy.samples.map((rgba) => `#${rgba.slice(0, 3).map((part) => part.toString(16).padStart(2, '0')).join('')}`),
  })
  process.stdout.write(`${JSON.stringify({
    deterministic: deterministic === expected,
    baseline: summarizeStrategy(first.baseline),
    shared: summarizeStrategy(first.shared),
    correspondingTexelSamplesMatch: first.correspondingTexelSamplesMatch,
    mirroredOrientationPreserved: first.mirroredOrientationPreserved,
    naiveUnflippedMirrorWouldChangeOrientation: first.naiveUnflippedMirrorWouldChangeOrientation,
    baselineEditIsolation: first.baselineEditIsolation,
    intentionalSharedEditCoupling: first.intentionalSharedEditCoupling,
    independentNeighborUnchanged: first.independentNeighborUnchanged,
    undoRestoresSharedPixels: first.undoRestoresSharedPixels,
    patternCandidate: first.patternCandidate,
    preserved: first.preserved,
  })}\n`)
}
