/**
 * Reproducible legacy-versus-flat lighting comparison fixture (D01,
 * lowpoly-modler-krs.1.1).
 *
 * Builds a deterministic DocumentScene in-page (no MCP session, no project
 * file, no absolute paths), renders it with a fixed camera through the real
 * DocumentScene/dithered-lighting shader in Legacy (enabled) and Off modes,
 * and samples per-region CPU measurements from the captured pixels.
 *
 * Scene contents (all front faces use the same mid grey so Off is a flat
 * reference):
 * - `solid` panel: unmapped solid face (legacy solid fallback grid).
 * - `mapped-coarse` panel: coplanar with `solid` (same size, y, front z),
 *   mapped with a small UV span (32 texels across the face).
 * - `mapped-fine` panel: coplanar, mapped with a full-texture UV span
 *   (256 texels across the face).
 * - `trim`: thin solid strip above the coplanar pair.
 * - `rotated-parent` panel: solid panel inside a rotated/scaled parent group.
 * - `mover`: small solid part captured at rest and under a pose override.
 *
 * The failing case this characterises: painting the second half of the
 * uniformly coloured coplanar pair changes the legacy measured grain
 * (projected cell spacing) versus the solid half, even though the Off
 * (flat) reference is uniform. Legacy differences are recorded as
 * characterisation only; they are not a requirement for the future grain
 * mode (D02/D03 will compare against this frozen baseline).
 *
 * D02 additive captures (same fixture, explicit grain profile
 * `{cellPx:2, strength:1, bands:3}`): `grain` rest on the original
 * document, `grain-repainted` after repacking the mapped-coarse UV span,
 * and `grain` under a combined mover + rotating-parent pose. The profile
 * lattice is rest-frame geometry, so solid/mapped/fine panels share phase
 * and the repainted capture is pixel-identical inside the panel quad.
 * Legacy/off captures above are unchanged (frozen D01 baseline).
 *
 * D03 additive captures (same profile, adaptive pitch): a slow front-on
 * zoom across two octave scale boundaries (`zoom-*`, depths bracketing the
 * k=1 and k=0 boundaries plus mid-octave points), pan+orbit views at three
 * distances (`panorbit-*`, 35° yaw with a panned target), a DPR-2 whole
 * view (`whole-dpr2`, logical height unchanged), and a moved-sun capture
 * at the fixed whole camera (`whole-light-moved`). Every grain capture
 * records its CPU pitch data (spacing, blend weight, px-per-cell, centre
 * cell indices); the panel pitch must stay ~2 logical px at matched depth
 * regardless of zoom, UV density or part, and the light move must not
 * change any pitch value.
 *
 * D04 additive parity demo: one posed frame (clip frame 8, mover moved)
 * of a grain+camera-locked document rendered through the editor scene,
 * the turntable capture, `renderScenePng` (MCP), a frames contact sheet
 * and the GIF pre-palette capture (plus its orthographic editor twin).
 * Same camera/dimensions, AA off, glow off; opaque interior pixels must
 * match within 2 RGB bytes. Results ride in the top-level `parity`
 * record (images, solid-panel crops, mask-diff image, metrics) written
 * to `evidence/lowpoly-modler-krs.1.4/` by the runner. Existing
 * captures/checks above are unchanged.
 *
 * Missing WebGL reports status `skip` (never `pass`).
 */
import * as THREE from 'three'
import {
  createGroup,
  createPart,
  createProject,
  type GrainRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
  type Transform,
} from '../../../src/editor/document'
import { createBoxMesh } from '../../../src/editor/primitives'
import { DocumentScene } from '../../../src/viewport/sceneObjects'
import {
  resolveGrainFrame,
  resolveGrainOctave,
  grainOctaveForTarget,
  grainCellShadeFactor,
} from '../../../src/viewport/ditheredLighting'
import type { PoseOverrideMap } from '../../../src/scene/sceneMath'
import type { AnimationClip } from '../../../src/editor/animationTypes'
import {
  resolveClipTracks,
  sampleClipPose,
} from '../../../src/editor/animationPose'
import { renderTurntableFrames } from '../../../src/export/turntableRenderer'
import { captureAnimationGifFrames } from '../../../src/export/gifRenderer'
import { planGifExport } from '../../../src/export/gifPlan'
import {
  planTurntableFraming,
  visiblePosedBounds,
} from '../../../src/export/turntableFraming'
import {
  parseSceneRenderRequest,
  renderScenePng,
} from '../../../src/scripting/sceneRender'
import { decode as decodePng, encode as encodePng } from 'fast-png'

const WIDTH = 800
const HEIGHT = 600
const PIXEL_RATIO = 1
const GREY: Rgba = [136, 136, 136, 255]
const TEXTURE_SIZE = 256
const SOLID_CELLS_PER_WORLD_UNIT = 64

interface ViewDef {
  id: string
  position: [number, number, number]
  target: [number, number, number]
  fovDegrees: number
  /** Regions expected on-screen in this view (all regions are still sampled). */
  expectedRegions: string[]
}

const VIEWS: ViewDef[] = [
  {
    id: 'whole',
    position: [5.2, 3.2, 10.5],
    target: [-0.4, -0.1, 0],
    fovDegrees: 42,
    expectedRegions: ['solid', 'mapped-coarse', 'mapped-fine', 'trim', 'panel-rotated', 'mover'],
  },
  {
    id: 'close',
    position: [-1.0, 1.3, 5.0],
    target: [-2.6, 0, 0.12],
    fovDegrees: 42,
    expectedRegions: ['solid', 'mapped-coarse', 'mapped-fine', 'trim'],
  },
]

interface RegionDef {
  id: string
  label: string
  kind: 'solid' | 'mapped-coarse' | 'mapped-fine' | 'trim' | 'rotated-parent' | 'mover'
  /** Front-face corners in world space (current pose). */
  corners: THREE.Vector3[]
  /** World-space step for one legacy dither cell along face X/Y. */
  cellStepX: THREE.Vector3
  cellStepY: THREE.Vector3
  texelsAcrossFaceX: number | null
  insetFraction: number
}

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
  document.title = `Lighting comparison ${status}`
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

function quatY(degrees: number): THREE.Quaternion {
  return new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    (degrees * Math.PI) / 180,
  )
}

function transformOf(
  position: [number, number, number],
  rotation: THREE.Quaternion,
  scale: [number, number, number],
): Transform {
  return {
    position: { x: position[0], y: position[1], z: position[2] },
    rotation: { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w },
    scale: { x: scale[0], y: scale[1], z: scale[2] },
    pivot: { x: 0, y: 0, z: 0 },
  }
}

function uniformTexture(): TextureRecord {
  const pixels = new Uint8Array(TEXTURE_SIZE * TEXTURE_SIZE * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = GREY[0]
    pixels[i + 1] = GREY[1]
    pixels[i + 2] = GREY[2]
    pixels[i + 3] = 255
  }
  return {
    id: 'texture-uniform-grey',
    ownerPartId: 'mapped-coarse',
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    pixels,
  }
}

/** Box part; when `uvSpan` is set the front face is mapped into the texture. */
function boxPart(options: {
  id: string
  name: string
  parentGroupId?: string | null
  position: [number, number, number]
  scale: [number, number, number]
  rotation?: THREE.Quaternion
  uvSpan?: { u0: number; v0: number; u1: number; v1: number }
  color?: Rgba
}) {
  const mesh = createBoxMesh({
    idPrefix: options.id,
    baseColor: options.color ?? GREY,
  })
  if (options.uvSpan !== undefined) {
    const { u0, v0, u1, v1 } = options.uvSpan
    mesh.faces = mesh.faces.map((face) =>
      face.id === `${options.id}-face-front`
        ? {
            id: face.id,
            vertexIds: face.vertexIds,
            baseColor: face.baseColor,
            textureId: 'texture-uniform-grey',
            slot: 0,
            uvs: [
              { u: u0, v: v0 },
              { u: u1, v: v0 },
              { u: u1, v: v1 },
              { u: u0, v: v1 },
            ],
          }
        : face,
    )
  }
  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: transformOf(
      options.position,
      options.rotation ?? new THREE.Quaternion(),
      options.scale,
    ),
    mesh,
  })
}

/** Front-face corners (local unit-box coords) transformed by `matrix`. */
function frontCorners(matrix: THREE.Matrix4): THREE.Vector3[] {
  const local = [
    [-0.5, -0.5, 0.5],
    [0.5, -0.5, 0.5],
    [0.5, 0.5, 0.5],
    [-0.5, 0.5, 0.5],
  ] as const
  return local.map(([x, y, z]) => new THREE.Vector3(x, y, z).applyMatrix4(matrix))
}

function matrixOf(
  position: [number, number, number],
  rotation: THREE.Quaternion,
  scale: [number, number, number],
): THREE.Matrix4 {
  return new THREE.Matrix4().compose(
    new THREE.Vector3(...position),
    rotation,
    new THREE.Vector3(...scale),
  )
}

/** World step of a local offset: M*(p+step) - M*p (translation cancels). */
function worldStep(matrix: THREE.Matrix4, at: THREE.Vector3, step: THREE.Vector3): THREE.Vector3 {
  const a = at.clone().applyMatrix4(matrix)
  const b = at.clone().add(step).applyMatrix4(matrix)
  return b.sub(a)
}

const PANEL_SCALE: [number, number, number] = [2, 2, 0.24]
const FRONT_Z = PANEL_SCALE[2] / 2
const MOVER_REST_POSITION: [number, number, number] = [2.4, -1.5, 0.6]
const MOVER_SCALE: [number, number, number] = [1.2, 0.8, 0.4]
const MOVER_MOVED_POSITION: [number, number, number] = [3.3, -1.15, 0.6]
const PARENT_POSITION: [number, number, number] = [2.6, 0.4, 0]
const PARENT_QUAT = quatY(28)
const PARENT_SCALE: [number, number, number] = [1.25, 1.25, 1.25]
const ROTATED_LOCAL_POSITION: [number, number, number] = [0.6, 0, 0]

function buildDocument(options?: {
  grain?: GrainRecord
  coarseUvSpan?: { u0: number; v0: number; u1: number; v1: number }
  lightDirection?: { x: number; y: number; z: number }
  /** D04: camera-locked saved sun (requires the directional below). */
  directionSpace?: 'camera'
  /** D04: authored clip for posed-frame parity captures. */
  clips?: AnimationClip[]
}): ProjectDocument {
  const parent = createGroup({
    id: 'parent-rotated',
    name: 'Rotated parent',
    transform: transformOf(PARENT_POSITION, PARENT_QUAT, PARENT_SCALE),
  })
  return createProject({
    id: 'lighting-comparison',
    name: 'Lighting comparison fixture',
    groups: [parent],
    parts: [
      boxPart({ id: 'solid', name: 'Solid panel', position: [-4.5, 0, 0], scale: PANEL_SCALE }),
      boxPart({
        id: 'mapped-coarse',
        name: 'Mapped coarse (painted half)',
        position: [-2.35, 0, 0],
        scale: PANEL_SCALE,
        uvSpan: options?.coarseUvSpan ?? { u0: 0, v0: 0, u1: 0.125, v1: 0.125 },
      }),
      boxPart({
        id: 'mapped-fine',
        name: 'Mapped fine',
        position: [-0.2, 0, 0],
        scale: PANEL_SCALE,
        uvSpan: { u0: 0, v0: 0, u1: 1, v1: 1 },
      }),
      boxPart({ id: 'trim', name: 'Thin trim', position: [-2.35, 1.35, 0.03], scale: [4.3, 0.14, 0.3] }),
      boxPart({
        id: 'panel-rotated',
        name: 'Rotated-parent panel',
        parentGroupId: 'parent-rotated',
        position: ROTATED_LOCAL_POSITION,
        scale: PANEL_SCALE,
      }),
      boxPart({ id: 'mover', name: 'Moving panel', position: MOVER_REST_POSITION, scale: MOVER_SCALE }),
    ],
    ...(options?.clips === undefined ? {} : { clips: options.clips }),
    textures: [uniformTexture()],
    presentation: {
      background: [24, 24, 28],
      ditheredLighting: true,
      ...(options?.grain === undefined ? {} : { grain: options.grain }),
      ...(options?.directionSpace === undefined
        ? {}
        : { directionSpace: options.directionSpace }),
      // Oblique midtone key: normalised z ~= 0.64, so the +Z front faces
      // sit between the first two legacy bands and mix both.
      directional: {
        color: [255, 255, 255],
        intensity: 1,
        direction: options?.lightDirection ?? { x: 0.8, y: 1.0, z: 0.9 },
      },
    },
  })
}

function regionDefs(pose: 'rest' | 'motion' | 'motion-parent'): RegionDef[] {
  const solidCell = 1 / SOLID_CELLS_PER_WORLD_UNIT
  const defs: RegionDef[] = []
  const panel = (
    id: string,
    label: string,
    kind: RegionDef['kind'],
    centerX: number,
    texelsAcross: number | null,
  ) => {
    const matrix = matrixOf([centerX, 0, 0], new THREE.Quaternion(), PANEL_SCALE)
    const centreLocal = new THREE.Vector3(0, 0, 0.5)
    defs.push({
      id,
      label,
      kind,
      corners: frontCorners(matrix),
      cellStepX:
        texelsAcross === null
          ? new THREE.Vector3(solidCell, 0, 0)
          : worldStep(matrix, centreLocal, new THREE.Vector3(1 / texelsAcross, 0, 0)),
      cellStepY:
        texelsAcross === null
          ? new THREE.Vector3(0, solidCell, 0)
          : worldStep(matrix, centreLocal, new THREE.Vector3(0, 1 / texelsAcross, 0)),
      texelsAcrossFaceX: texelsAcross,
      insetFraction: 0.3,
    })
  }
  panel('solid', 'Solid panel', 'solid', -4.5, null)
  panel('mapped-coarse', 'Mapped coarse (painted half of coplanar pair)', 'mapped-coarse', -2.35, TEXTURE_SIZE * 0.125)
  panel('mapped-fine', 'Mapped fine', 'mapped-fine', -0.2, TEXTURE_SIZE)

  const trimMatrix = matrixOf([-2.35, 1.35, 0.03], new THREE.Quaternion(), [4.3, 0.14, 0.3])
  defs.push({
    id: 'trim',
    label: 'Thin trim',
    kind: 'trim',
    corners: frontCorners(trimMatrix),
    cellStepX: new THREE.Vector3(solidCell, 0, 0),
    cellStepY: new THREE.Vector3(0, solidCell, 0),
    texelsAcrossFaceX: null,
    insetFraction: 0.3,
  })

  // 'motion-parent' additionally rotates the parent group by 35 degrees
  // (28 rest + 35 pose = 63), matching the combined pose override below.
  const parentQuat = pose === 'motion-parent' ? quatY(63) : PARENT_QUAT
  const parentMatrix = matrixOf(PARENT_POSITION, parentQuat, PARENT_SCALE)
  const localMatrix = matrixOf(ROTATED_LOCAL_POSITION, new THREE.Quaternion(), PANEL_SCALE)
  const rotatedMatrix = parentMatrix.clone().multiply(localMatrix)
  defs.push({
    id: 'panel-rotated',
    label: 'Panel in rotated/scaled parent',
    kind: 'rotated-parent',
    corners: frontCorners(rotatedMatrix),
    cellStepX: worldStep(rotatedMatrix, new THREE.Vector3(0, 0, 0.5), new THREE.Vector3(1 / (SOLID_CELLS_PER_WORLD_UNIT * PANEL_SCALE[0]), 0, 0)),
    cellStepY: worldStep(rotatedMatrix, new THREE.Vector3(0, 0, 0.5), new THREE.Vector3(0, 1 / (SOLID_CELLS_PER_WORLD_UNIT * PANEL_SCALE[1]), 0)),
    texelsAcrossFaceX: null,
    insetFraction: 0.3,
  })

  const moverPosition = pose !== 'rest' ? MOVER_MOVED_POSITION : MOVER_REST_POSITION
  const moverQuat = pose !== 'rest' ? quatY(35) : new THREE.Quaternion()
  const moverMatrix = matrixOf(moverPosition, moverQuat, MOVER_SCALE)
  defs.push({
    id: 'mover',
    label: 'Moving panel',
    kind: 'mover',
    corners: frontCorners(moverMatrix),
    cellStepX: worldStep(moverMatrix, new THREE.Vector3(0, 0, 0.5), new THREE.Vector3(1 / (SOLID_CELLS_PER_WORLD_UNIT * MOVER_SCALE[0]), 0, 0)),
    cellStepY: worldStep(moverMatrix, new THREE.Vector3(0, 0, 0.5), new THREE.Vector3(0, 1 / (SOLID_CELLS_PER_WORLD_UNIT * MOVER_SCALE[1]), 0)),
    texelsAcrossFaceX: null,
    insetFraction: 0.3,
  })
  return defs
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
    return { available: true, detail: `${context instanceof WebGL2RenderingContext ? 'webgl2' : 'webgl'}: ${renderer}` }
  } catch (error) {
    return { available: false, detail: error instanceof Error ? error.message : String(error) }
  }
}

function projectPx(point: THREE.Vector3, camera: THREE.Camera): { x: number; y: number } {
  const v = point.clone().project(camera)
  return { x: ((v.x + 1) / 2) * WIDTH, y: ((1 - v.y) / 2) * HEIGHT }
}

interface RegionMeasurement {
  id: string
  label: string
  kind: RegionDef['kind']
  pixelRect: { x: number; y: number; width: number; height: number }
  pixelCount: number
  meanRgbBytes: [number, number, number]
  meanLuminanceBytes: number
  luminanceStdDevBytes: number
  distinctLuminanceValues: number
  luminanceRangeBytes: [number, number]
  meanNeighbourDiffBytes: number
  transitionSpacingPxX: number | null
  analyticCellSpacingPx: { x: number; y: number }
  texelsAcrossFaceX: number | null
  centrePx: { x: number; y: number }
}

/** Shrunk projected quad of a region (corners in BL, BR, TR, TL order). */
function shrunkQuad(
  region: RegionDef,
  camera: THREE.Camera,
): Array<{ x: number; y: number }> {
  const projected = region.corners.map((corner) => projectPx(corner, camera))
  // Shrink the projected quad in its own parametric space (corners are in
  // BL, BR, TR, TL order), then sample only pixels inside the shrunk quad.
  // A bbox inset alone leaks background at the slanted corners of thin or
  // rotated regions; edges are excluded here instead.
  const f = region.insetFraction
  const lerpPt = (
    a: { x: number; y: number },
    b: { x: number; y: number },
    t: number,
  ) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })
  const bilin = (u: number, v: number) => {
    const bottom = lerpPt(projected[0], projected[1], u)
    const top = lerpPt(projected[3], projected[2], u)
    return lerpPt(bottom, top, v)
  }
  return [bilin(f, f), bilin(1 - f, f), bilin(1 - f, 1 - f), bilin(f, 1 - f)]
}

function insideQuadPoints(
  quad: Array<{ x: number; y: number }>,
  x: number,
  y: number,
): boolean {
  let positive = false
  let negative = false
  for (let i = 0; i < 4; i += 1) {
    const a = quad[i]
    const b = quad[(i + 1) % 4]
    const cross = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x)
    if (cross > 0) positive = true
    if (cross < 0) negative = true
  }
  return !(positive && negative)
}

/** Pixel indices (row-major) inside a region's shrunk quad (D02 mask compares). */
function regionPixelIndices(
  region: RegionDef,
  camera: THREE.Camera,
): number[] {
  const quad = shrunkQuad(region, camera)
  const minX = Math.max(0, Math.round(Math.min(...quad.map((p) => p.x))))
  const maxX = Math.min(WIDTH - 1, Math.round(Math.max(...quad.map((p) => p.x))))
  const minY = Math.max(0, Math.round(Math.min(...quad.map((p) => p.y))))
  const maxY = Math.min(HEIGHT - 1, Math.round(Math.max(...quad.map((p) => p.y))))
  const indices: number[] = []
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      if (insideQuadPoints(quad, x, y)) indices.push(y * WIDTH + x)
    }
  }
  return indices
}

function countMaskDifferences(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  indices: readonly number[],
): number {
  let differences = 0
  for (const index of indices) {
    const base = index * 4
    if (
      a[base] !== b[base] ||
      a[base + 1] !== b[base + 1] ||
      a[base + 2] !== b[base + 2] ||
      a[base + 3] !== b[base + 3]
    ) {
      differences += 1
    }
  }
  return differences
}

/** CPU region sampler over top-down RGBA pixels (edges already excluded). */
function sampleRegion(
  pixels: Uint8ClampedArray,
  region: RegionDef,
  camera: THREE.Camera,
): RegionMeasurement {
  const quad = shrunkQuad(region, camera)
  const insideQuad = (x: number, y: number): boolean =>
    insideQuadPoints(quad, x, y)
  const minX = Math.min(...quad.map((p) => p.x))
  const maxX = Math.max(...quad.map((p) => p.x))
  const minY = Math.min(...quad.map((p) => p.y))
  const maxY = Math.max(...quad.map((p) => p.y))
  const x0 = Math.max(0, Math.round(minX))
  const x1 = Math.min(WIDTH - 1, Math.round(maxX))
  const y0 = Math.max(0, Math.round(minY))
  const y1 = Math.min(HEIGHT - 1, Math.round(maxY))
  const w = Math.max(0, x1 - x0 + 1)
  const h = Math.max(0, y1 - y0 + 1)

  const lum = new Float32Array(Math.max(1, w * h)).fill(Number.NaN)
  let sumR = 0
  let sumG = 0
  let sumB = 0
  let sumL = 0
  let count = 0
  let minL = Number.POSITIVE_INFINITY
  let maxL = Number.NEGATIVE_INFINITY
  const distinct = new Set<number>()
  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      if (!insideQuad(x0 + col, y0 + row)) continue
      const i = ((y0 + row) * WIDTH + (x0 + col)) * 4
      const r = pixels[i]
      const g = pixels[i + 1]
      const b = pixels[i + 2]
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
      lum[row * w + col] = l
      count += 1
      sumR += r
      sumG += g
      sumB += b
      sumL += l
      if (l < minL) minL = l
      if (l > maxL) maxL = l
      distinct.add(Math.round(l))
    }
  }
  const meanL = count > 0 ? sumL / count : 0
  let varSum = 0
  let diffSum = 0
  let diffCount = 0
  let transitions = 0
  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      const l = lum[row * w + col]
      if (Number.isNaN(l)) continue
      varSum += (l - meanL) * (l - meanL)
      if (col + 1 < w && !Number.isNaN(lum[row * w + col + 1])) {
        const d = Math.abs(lum[row * w + col + 1] - l)
        diffSum += d
        diffCount += 1
        if (d > 12) transitions += 1
      }
      if (row + 1 < h && !Number.isNaN(lum[(row + 1) * w + col])) {
        diffSum += Math.abs(lum[(row + 1) * w + col] - l)
        diffCount += 1
      }
    }
  }
  // Transitions per sampled row: normalise by rows that have any samples.
  const sampledRows = new Set<number>()
  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      if (!Number.isNaN(lum[row * w + col])) sampledRows.add(row)
    }
  }
  const transitionsPerRow = sampledRows.size > 0 ? transitions / sampledRows.size : 0
  const avgSampledRowWidth = count > 0 && sampledRows.size > 0 ? count / sampledRows.size : 0
  const centre = region.corners.reduce(
    (sum, corner) => sum.add(corner),
    new THREE.Vector3(),
  ).multiplyScalar(1 / region.corners.length)
  const centrePx = projectPx(centre, camera)
  const stepXPx = projectPx(centre.clone().add(region.cellStepX), camera)
  const stepYPx = projectPx(centre.clone().add(region.cellStepY), camera)
  return {
    id: region.id,
    label: region.label,
    kind: region.kind,
    pixelRect: { x: x0, y: y0, width: w, height: h },
    pixelCount: count,
    meanRgbBytes: count > 0
      ? [round6(sumR / count), round6(sumG / count), round6(sumB / count)]
      : [0, 0, 0],
    meanLuminanceBytes: round6(meanL),
    luminanceStdDevBytes: round6(count > 0 ? Math.sqrt(varSum / count) : 0),
    distinctLuminanceValues: distinct.size,
    luminanceRangeBytes: count > 0 ? [round6(minL), round6(maxL)] : [0, 0],
    meanNeighbourDiffBytes: round6(diffCount > 0 ? diffSum / diffCount : 0),
    transitionSpacingPxX:
      transitionsPerRow > 0 ? round6(avgSampledRowWidth / transitionsPerRow) : null,
    analyticCellSpacingPx: {
      x: round6(Math.hypot(stepXPx.x - centrePx.x, stepXPx.y - centrePx.y)),
      y: round6(Math.hypot(stepYPx.x - centrePx.x, stepYPx.y - centrePx.y)),
    },
    texelsAcrossFaceX: region.texelsAcrossFaceX,
    centrePx: { x: round6(centrePx.x), y: round6(centrePx.y) },
  }
}

interface CaptureRecord {
  id: string
  view: string
  mode: 'legacy' | 'off' | 'grain' | 'grain-repainted'
  pose: 'rest' | 'motion' | 'motion-parent'
  width: number
  height: number
  pixelRatio: number
  dataUrl: string
  regions: RegionMeasurement[]
  /** D03 measured pitch data for grain captures (CPU mirror at the solid centre). */
  grainFrame?: {
    logicalHeight: number
    projectionScale: number
    orthographic: boolean
    viewDepth: number
    unitsPerPixel: number
    fineSpacing: number
    coarseSpacing: number
    weight: number
    exponent: number
    fineCellPx: number
    coarseCellPx: number
    blendedCellPx: number
    centreFineCell: [number, number]
    centreCoarseCell: [number, number]
  }
}

/** CPU pitch data at the solid panel sample point (rest XY -4.13, 0.53). */
function grainFrameData(
  camera: THREE.Camera,
  cellPx: number,
): CaptureRecord['grainFrame'] {
  camera.updateMatrixWorld(true)
  const sample = new THREE.Vector3(-4.13, 0.53, FRONT_Z)
  const viewPoint = sample.clone().applyMatrix4(camera.matrixWorldInverse)
  const depth = -viewPoint.z
  const frame = resolveGrainFrame(camera, HEIGHT)
  const selection = resolveGrainOctave(frame, cellPx, depth)
  const upp = selection.unitsPerPixel
  return {
    logicalHeight: HEIGHT,
    projectionScale: frame.projectionScale,
    orthographic: frame.orthographic,
    viewDepth: round6(depth),
    unitsPerPixel: round6(upp),
    fineSpacing: round6(selection.spacing),
    coarseSpacing: round6(selection.coarseSpacing),
    weight: round6(selection.weight),
    exponent: round6(selection.exponent),
    fineCellPx: round6(selection.spacing / upp),
    coarseCellPx: round6(selection.coarseSpacing / upp),
    blendedCellPx: round6(
      selection.spacing / upp +
        ((selection.coarseSpacing - selection.spacing) / upp) * selection.weight,
    ),
    centreFineCell: [
      Math.floor(sample.x / selection.spacing),
      Math.floor(sample.y / selection.spacing),
    ],
    centreCoarseCell: [
      Math.floor(sample.x / selection.coarseSpacing),
      Math.floor(sample.y / selection.coarseSpacing),
    ],
  }
}

/** D04: editor vs offscreen-capture pixel parity for one posed frame. */
async function captureParityDemo() {
  const W = 400
  const H = 300
  const CAM_POS = { x: 5.2, y: 3.2, z: 10.5 }
  const CAM_TARGET = { x: -0.4, y: -0.1, z: 0 }
  const moverQuat = quatY(35)
  const clip: AnimationClip = {
    id: 'clip-parity',
    name: 'Parity mover',
    endFrame: 8,
    loop: false,
    tracks: [
      {
        nodeId: 'mover',
        keys: [
          {
            frame: 0,
            position: { x: MOVER_REST_POSITION[0], y: MOVER_REST_POSITION[1], z: MOVER_REST_POSITION[2] },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: MOVER_SCALE[0], y: MOVER_SCALE[1], z: MOVER_SCALE[2] },
          },
          {
            frame: 8,
            position: { x: MOVER_MOVED_POSITION[0], y: MOVER_MOVED_POSITION[1], z: MOVER_MOVED_POSITION[2] },
            rotation: { x: moverQuat.x, y: moverQuat.y, z: moverQuat.z, w: moverQuat.w },
            scale: { x: MOVER_SCALE[0], y: MOVER_SCALE[1], z: MOVER_SCALE[2] },
          },
        ],
      },
    ],
  }
  const doc = buildDocument({
    grain: { cellPx: 2, strength: 1, bands: 3 },
    directionSpace: 'camera',
    clips: [clip],
  })
  const tracks = resolveClipTracks(doc, clip)
  const pose8 = sampleClipPose(tracks, 8)

  const sampleCanvas = document.createElement('canvas')
  const readPixels = (
    canvas: HTMLCanvasElement,
    w: number,
    h: number,
  ): Uint8ClampedArray => {
    sampleCanvas.width = w
    sampleCanvas.height = h
    const ctx = sampleCanvas.getContext('2d')!
    ctx.clearRect(0, 0, w, h)
    ctx.drawImage(canvas, 0, 0)
    return ctx.getImageData(0, 0, w, h).data
  }
  const pngDataUrl = (pixels: Uint8Array, w: number, h: number): string =>
    `data:image/png;base64,${btoa(
      String.fromCharCode(
        ...encodePng({ width: w, height: h, data: pixels, channels: 4, depth: 8 }),
      ),
    )}`

  // Editor side: direct DocumentScene render, AA off, glow absent.
  const editorScene = new DocumentScene({ ditheredLighting: true })
  const editorThree = new THREE.Scene()
  editorThree.add(editorScene.root)
  editorScene.sync(doc, pose8)
  const editorRenderer = new THREE.WebGLRenderer({
    antialias: false,
    preserveDrawingBuffer: true,
  })
  editorRenderer.setPixelRatio(1)
  editorRenderer.setSize(W, H, false)
  editorRenderer.outputColorSpace = THREE.SRGBColorSpace
  editorRenderer.setClearColor(new THREE.Color(24 / 255, 24 / 255, 28 / 255, 1))
  const editorCamera = new THREE.PerspectiveCamera(42, W / H, 0.1, 100)
  editorCamera.position.set(CAM_POS.x, CAM_POS.y, CAM_POS.z)
  editorCamera.lookAt(CAM_TARGET.x, CAM_TARGET.y, CAM_TARGET.z)
  editorCamera.updateMatrixWorld(true)
  editorScene.setLightingFrame(editorCamera, H)
  editorRenderer.render(editorThree, editorCamera)
  const editorPixels = readPixels(editorRenderer.domElement, W, H)
  const editorPng = editorRenderer.domElement.toDataURL('image/png')

  // Turntable capture: same perspective camera, one pinned frame.
  const tt = await renderTurntableFrames(
    {
      document: doc,
      poseOverrides: pose8,
      hiddenPartIds: new Set<string>(),
      headingDegrees: 0,
      tiltDegrees: -20,
      ditheredLighting: true,
      antialias: false,
      clearColor: { r: 24, g: 24, b: 28 },
      settings: {
        shotCount: 2,
        cellWidth: W,
        cellHeight: H,
        columns: 1,
        gap: 0,
        startAngleDegrees: 0,
      },
    },
    {
      anglesDegrees: [0],
      camera: {
        fovDegrees: 42,
        aspect: W / H,
        position: CAM_POS,
        target: CAM_TARGET,
      },
    },
  )
  const ttPixels = tt.frames[0].rgba

  // MCP path: renderScenePng with the equivalent explicit fixed camera.
  const explicitCamera = {
    position: { ...CAM_POS },
    target: { ...CAM_TARGET },
    projection: 'perspective' as const,
    fovDegrees: 42,
  }
  const mcp = await renderScenePng(
    doc,
    0,
    parseSceneRenderRequest({
      baseRevision: 0,
      width: W,
      height: H,
      antialias: false,
      ditheredLighting: true,
      background: [24, 24, 28],
      clipId: clip.id,
      frame: 8,
      camera: explicitCamera,
    }),
  )
  const mcpDecoded = decodePng(
    Uint8Array.from(atob(mcp.png), (ch) => ch.charCodeAt(0)),
  )
  const mcpPixels = Uint8Array.from(mcpDecoded.data)

  // Sheet path: frames sheet under the same locked explicit camera.
  const sheet = await renderScenePng(
    doc,
    0,
    parseSceneRenderRequest({
      baseRevision: 0,
      width: W,
      height: H,
      antialias: false,
      ditheredLighting: true,
      background: [24, 24, 28],
      clipId: clip.id,
      frames: [8, 8],
      columns: 2,
      camera: explicitCamera,
    }),
  )
  const sheetDecoded = decodePng(
    Uint8Array.from(atob(sheet.png), (ch) => ch.charCodeAt(0)),
  )
  const cropCell = (
    src: Uint8Array,
    srcW: number,
    x: number,
    y: number,
  ): Uint8Array => {
    const out = new Uint8Array(W * H * 4)
    for (let row = 0; row < H; row += 1) {
      const start = ((y + row) * srcW + x) * 4
      out.set(src.subarray(start, start + W * 4), row * W * 4)
    }
    return out
  }
  const sheetCell0 = cropCell(Uint8Array.from(sheetDecoded.data), sheetDecoded.width, 0, 0)
  const sheet1 = await renderScenePng(
    doc,
    0,
    parseSceneRenderRequest({
      baseRevision: 0,
      width: W,
      height: H,
      antialias: false,
      ditheredLighting: true,
      background: [24, 24, 28],
      clipId: clip.id,
      frames: [8, 8],
      columns: 1,
      camera: explicitCamera,
    }),
  )
  const sheet1Decoded = decodePng(
    Uint8Array.from(atob(sheet1.png), (ch) => ch.charCodeAt(0)),
  )
  const sheet1Cell0 = cropCell(
    Uint8Array.from(sheet1Decoded.data),
    sheet1Decoded.width,
    0,
    0,
  )

  // GIF-input path: pre-palette captured frames at authored frame 8,
  // plus an editor orthographic twin of the GIF raster camera.
  const gifPlan = planGifExport(doc, clip.id, { size: 256 }, new Set<string>())
  const gifCaptured = await captureAnimationGifFrames({
    document: doc,
    clip,
    hiddenPartIds: new Set<string>(),
    headingDegrees: 0,
    tiltDegrees: -20,
    ditheredLighting: true,
    plan: gifPlan,
  })
  const gifFrame = gifCaptured.frames.find((f) => f.frame === 8)!
  check(gifFrame !== undefined, 'D04: GIF capture contains authored frame 8')

  const union = new THREE.Box3()
  for (const frameNumber of gifPlan.sampleFrames) {
    const bounds = visiblePosedBounds(
      doc,
      new Set<string>(),
      sampleClipPose(tracks, frameNumber),
    )
    if (bounds !== null) union.union(bounds)
  }
  const framing = planTurntableFraming({
    bounds: union,
    tiltDegrees: -20,
    anglesDegrees: [0],
    cellWidth: gifPlan.width,
    cellHeight: gifPlan.height,
  })
  const gifScene = new DocumentScene({ ditheredLighting: true })
  gifScene.sync(doc, pose8)
  const gifPivot = new THREE.Group()
  gifPivot.position.copy(framing.pivot)
  gifScene.root.position.copy(framing.pivot).multiplyScalar(-1)
  gifPivot.add(gifScene.root)
  const gifThree = new THREE.Scene()
  gifThree.add(gifPivot)
  // AA disabled on both sides: the GIF capture renders into a
  // non-multisampled render target, so its effective raster has no MSAA
  // resolve; the editor twin uses a plain canvas to match.
  const gifRenderer = new THREE.WebGLRenderer({
    antialias: false,
    preserveDrawingBuffer: true,
  })
  gifRenderer.setPixelRatio(1)
  gifRenderer.setSize(gifPlan.width, gifPlan.height, false)
  gifRenderer.outputColorSpace = THREE.SRGBColorSpace
  gifRenderer.setClearColor(0x000000, 0)
  const gifCamera = new THREE.OrthographicCamera(
    -framing.halfWidth,
    framing.halfWidth,
    framing.halfHeight,
    -framing.halfHeight,
    framing.near,
    framing.far,
  )
  gifCamera.position.copy(framing.cameraPosition)
  gifCamera.rotation.set(THREE.MathUtils.degToRad(-20), 0, 0, 'YXZ')
  gifCamera.updateMatrixWorld(true)
  gifCamera.updateProjectionMatrix()
  gifScene.setLightingFrame(gifCamera, gifPlan.height)
  gifRenderer.render(gifThree, gifCamera)
  const gifTwinPixels = readPixels(
    gifRenderer.domElement,
    gifPlan.width,
    gifPlan.height,
  )
  const gifTwinPng = gifRenderer.domElement.toDataURL('image/png')

  // Interior-mask comparison: opaque in both, 2px-eroded reference mask.
  interface ParityMetric {
    sampledInteriorPixels: number
    maxChannelDiff: number
    mismatchesOver2: number
  }
  const parityMetric = (
    reference: Uint8Array | Uint8ClampedArray,
    candidate: Uint8Array | Uint8ClampedArray,
    w: number,
    h: number,
    clearRgb?: readonly [number, number, number],
  ): ParityMetric & { meanRef: number[]; meanCand: number[]; firstMismatches: unknown[] } => {
    let sampled = 0
    let maxDiff = 0
    let mismatches = 0
    const sumRef = [0, 0, 0]
    const sumCand = [0, 0, 0]
    const firstMismatches: unknown[] = []
    for (let y = 3; y < h - 3; y += 1) {
      for (let x = 3; x < w - 3; x += 1) {
        const idx = (y * w + x) * 4
        if (reference[idx + 3] !== 255 || candidate[idx + 3] !== 255) continue
        // Exclude clear-colour background: acceptance is object interior.
        if (
          clearRgb !== undefined &&
          reference[idx] === clearRgb[0] &&
          reference[idx + 1] === clearRgb[1] &&
          reference[idx + 2] === clearRgb[2]
        ) {
          continue
        }
        let interior = true
        for (let dy = -3; dy <= 3 && interior; dy += 1) {
          for (let dx = -3; dx <= 3; dx += 1) {
            const nIdx = ((y + dy) * w + x + dx) * 4 + 3
            if (reference[nIdx] !== 255 || candidate[nIdx] !== 255) {
              interior = false
              break
            }
          }
        }
        if (!interior) continue
        sampled += 1
        for (let c = 0; c < 3; c += 1) {
          sumRef[c] += reference[idx + c]
          sumCand[c] += candidate[idx + c]
        }
        const diff = Math.max(
          Math.abs(reference[idx] - candidate[idx]),
          Math.abs(reference[idx + 1] - candidate[idx + 1]),
          Math.abs(reference[idx + 2] - candidate[idx + 2]),
        )
        if (diff > maxDiff) maxDiff = diff
        if (diff > 2) {
          mismatches += 1
          if (firstMismatches.length < 5) {
            firstMismatches.push([
              x,
              y,
              [reference[idx], reference[idx + 1], reference[idx + 2]],
              [candidate[idx], candidate[idx + 1], candidate[idx + 2]],
            ])
          }
        }
      }
    }
    return {
      sampledInteriorPixels: sampled,
      maxChannelDiff: maxDiff,
      mismatchesOver2: mismatches,
      meanRef: sumRef.map((v) => Math.round((v / Math.max(1, sampled)) * 10) / 10),
      meanCand: sumCand.map((v) => Math.round((v / Math.max(1, sampled)) * 10) / 10),
      firstMismatches,
    }
  }

  // Editor clear written through three's linear->sRGB output conversion;
  // read the actual background bytes back instead of assuming 24/24/28.
  const editorBg: readonly [number, number, number] = [
    editorPixels[0],
    editorPixels[1],
    editorPixels[2],
  ]
  const mcpBg: readonly [number, number, number] = [
    mcpPixels[0],
    mcpPixels[1],
    mcpPixels[2],
  ]
  const metrics = {
    turntableVsEditor: parityMetric(editorPixels, ttPixels, W, H, editorBg),
    mcpVsEditor: parityMetric(editorPixels, mcpPixels, W, H, editorBg),
    sheetVsEditor: parityMetric(editorPixels, sheetCell0, W, H, editorBg),
    sheetVsMcp: parityMetric(mcpPixels, sheetCell0, W, H, mcpBg),
    gifVsEditorTwin: parityMetric(
      gifTwinPixels,
      gifFrame.rgba,
      gifPlan.width,
      gifPlan.height,
    ),
  }
  const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
    a.length === b.length && a.every((value, index) => value === b[index])
  const layoutEqual = bytesEqual(sheetCell0, sheet1Cell0)

  for (const [name, metric] of Object.entries(metrics)) {
    check(
      metric.sampledInteriorPixels > 1000 &&
        metric.maxChannelDiff <= 2 &&
        metric.mismatchesOver2 === 0,
      `D04 parity ${name}: opaque interior within 2 RGB bytes ` +
        `(sampled=${metric.sampledInteriorPixels} maxDiff=${metric.maxChannelDiff} mismatches=${metric.mismatchesOver2} meanRef=${JSON.stringify(metric.meanRef)} meanCand=${JSON.stringify(metric.meanCand)} first=${JSON.stringify(metric.firstMismatches)})`,
    )
  }
  check(layoutEqual, 'D04 parity: sheet layout (columns 2 vs 1) leaves cell 0 byte-identical')
  check(
    tt.rasterProjection === 'perspective' && mcp.rasterProjection === 'perspective',
    'D04 parity: turntable and MCP used the perspective raster camera',
  )

  // Aligned solid-panel crops + mask-diff image for the demo bundle.
  const cropAround = (
    pixels: Uint8Array | Uint8ClampedArray,
    w: number,
    h: number,
    centreX: number,
    centreY: number,
  ): string => {
    const cw = Math.min(180, w)
    const chh = Math.min(140, h)
    const sx = Math.max(0, Math.min(w - cw, Math.round(centreX - cw / 2)))
    const sy = Math.max(0, Math.min(h - chh, Math.round(centreY - chh / 2)))
    const sourceCanvas = document.createElement('canvas')
    sourceCanvas.width = w
    sourceCanvas.height = h
    const sctx = sourceCanvas.getContext('2d')!
    sctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), w, h), 0, 0)
    const cropCanvas = document.createElement('canvas')
    cropCanvas.width = cw
    cropCanvas.height = chh
    cropCanvas.getContext('2d')!.drawImage(sourceCanvas, sx, sy, cw, chh, 0, 0, cw, chh)
    return cropCanvas.toDataURL('image/png')
  }
  const projectTo = (camera: THREE.Camera, w: number, h: number) => {
    const v = new THREE.Vector3(-4.5, 0, FRONT_Z).project(camera)
    return { x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h }
  }
  const editorCentre = projectTo(editorCamera, W, H)
  const gifCentre = projectTo(gifCamera, gifPlan.width, gifPlan.height)
  const sheetCentre = projectTo(editorCamera, W, H)
  const crops = {
    editor: cropAround(editorPixels, W, H, editorCentre.x, editorCentre.y),
    turntable: cropAround(ttPixels, W, H, editorCentre.x, editorCentre.y),
    mcp: cropAround(mcpPixels, W, H, editorCentre.x, editorCentre.y),
    sheet: cropAround(sheetCell0, W, H, sheetCentre.x, sheetCentre.y),
    gifInput: cropAround(gifFrame.rgba, gifPlan.width, gifPlan.height, gifCentre.x, gifCentre.y),
    gifEditor: cropAround(gifTwinPixels, gifPlan.width, gifPlan.height, gifCentre.x, gifCentre.y),
  }

  const maskCanvas = document.createElement('canvas')
  maskCanvas.width = W
  maskCanvas.height = H
  const maskCtx = maskCanvas.getContext('2d')!
  const maskImage = maskCtx.createImageData(W, H)
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const idx = (y * W + x) * 4
      let bad = false
      if (editorPixels[idx + 3] === 255 && mcpPixels[idx + 3] === 255) {
        bad =
          Math.abs(editorPixels[idx] - mcpPixels[idx]) > 2 ||
          Math.abs(editorPixels[idx + 1] - mcpPixels[idx + 1]) > 2 ||
          Math.abs(editorPixels[idx + 2] - mcpPixels[idx + 2]) > 2
      }
      maskImage.data[idx] = bad ? 255 : editorPixels[idx + 3] === 255 ? 30 : 200
      maskImage.data[idx + 1] = bad ? 0 : editorPixels[idx + 3] === 255 ? 30 : 200
      maskImage.data[idx + 2] = bad ? 0 : editorPixels[idx + 3] === 255 ? 30 : 200
      maskImage.data[idx + 3] = 255
    }
  }
  maskCtx.putImageData(maskImage, 0, 0)
  const maskDiff = maskCanvas.toDataURL('image/png')

  editorScene.dispose()
  editorRenderer.dispose()
  gifScene.dispose()
  gifRenderer.dispose()

  return {
    width: W,
    height: H,
    posedFrame: 8,
    clipId: clip.id,
    directionSpace: 'camera',
    antialias: false,
    glow: false,
    metrics,
    sheetLayoutColumnsIdentical: layoutEqual,
    dimensions: {
      editor: [W, H],
      turntable: [tt.frames[0].width, tt.frames[0].height],
      mcp: [mcpDecoded.width, mcpDecoded.height],
      sheet: [sheetDecoded.width, sheetDecoded.height],
      gifInput: [gifFrame.width, gifFrame.height],
      gifEditor: [gifPlan.width, gifPlan.height],
    },
    images: {
      editor: editorPng,
      turntable: pngDataUrl(ttPixels, W, H),
      mcp: `data:image/png;base64,${mcp.png}`,
      sheet: `data:image/png;base64,${sheet.png}`,
      gifInput: pngDataUrl(gifFrame.rgba, gifPlan.width, gifPlan.height),
      gifEditor: gifTwinPng,
    },
    crops,
    maskDiff,
    gifMetricNote:
      'GIF input is the pre-palette captureAnimationGifFrames frame; the metric compares it against the editor orthographic twin of the fixed GIF raster camera.',
  }
}

async function run(): Promise<{
  captures: CaptureRecord[]
  environment: Record<string, string>
  parity?: unknown
}> {
  const probe = probeWebGL()
  if (!probe.available) {
    finish('skip', {
      reason: 'webgl-unavailable',
      detail: probe.detail,
      checks,
    })
    throw new Error('__skip__')
  }

  const renderer = new THREE.WebGLRenderer({
    antialias: false,
    preserveDrawingBuffer: true,
  })
  // Surface shader compile/link errors instead of silently blank panels.
  renderer.debug.checkShaderErrors = true
  renderer.setPixelRatio(PIXEL_RATIO)
  renderer.setSize(WIDTH, HEIGHT, false)
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.setClearColor(new THREE.Color(24 / 255, 24 / 255, 28 / 255, 1))
  renderer.domElement.style.width = `${WIDTH}px`
  renderer.domElement.style.height = `${HEIGHT}px`
  document.getElementById('root')?.appendChild(renderer.domElement)

  const threeScene = new THREE.Scene()
  const documentScene = new DocumentScene({ ditheredLighting: true })
  threeScene.add(documentScene.root)
  const fixtureDocument = buildDocument()
  const sampleCanvas = document.createElement('canvas')
  sampleCanvas.width = WIDTH
  sampleCanvas.height = HEIGHT
  const sampleContext = sampleCanvas.getContext('2d')
  check(sampleContext !== null, '2d sample canvas available')

  const motionOverrides: PoseOverrideMap = new Map([
    [
      'mover',
      {
        position: { x: MOVER_MOVED_POSITION[0], y: MOVER_MOVED_POSITION[1], z: MOVER_MOVED_POSITION[2] },
        rotation: (() => {
          const q = quatY(35)
          return { x: q.x, y: q.y, z: q.z, w: q.w }
        })(),
      },
    ],
  ])

  // D02 profile documents: same fixture geometry/lights, explicit grain
  // profile; the repainted variant only repacks the mapped-coarse UV span
  // (uniform grey texture, so paint colour is unchanged).
  const grainProfile: GrainRecord = { cellPx: 2, strength: 1, bands: 3 }
  const profileDocument = buildDocument({ grain: grainProfile })
  const repaintedDocument = buildDocument({
    grain: grainProfile,
    coarseUvSpan: { u0: 0.37, v0: 0.21, u1: 0.94, v1: 0.86 },
  })
  const parentMotionOverrides: PoseOverrideMap = new Map([
    ...motionOverrides,
    [
      'parent-rotated',
      {
        position: {
          x: PARENT_POSITION[0],
          y: PARENT_POSITION[1],
          z: PARENT_POSITION[2],
        },
        rotation: (() => {
          const q = quatY(63)
          return { x: q.x, y: q.y, z: q.z, w: q.w }
        })(),
      },
    ],
  ])
  // Retained grain-capture pixels for in-page mask comparisons (kept out
  // of the serialized capture records).
  const grainPixels = new Map<string, Uint8ClampedArray>()

  const captures: CaptureRecord[] = []
  const capture = (
    view: ViewDef,
    mode: CaptureRecord['mode'],
    pose: CaptureRecord['pose'],
    captureDocument: ProjectDocument = fixtureDocument,
    options?: { camera?: THREE.Camera; pixelRatio?: number },
  ) => {
    const camera =
      options?.camera ??
      (() => {
        const c = new THREE.PerspectiveCamera(view.fovDegrees, WIDTH / HEIGHT, 0.1, 100)
        c.position.set(...view.position)
        c.lookAt(...view.target)
        return c
      })()
    camera.updateMatrixWorld(true)
    documentScene.setDitheredLightingEnabled(mode !== 'off')
    documentScene.sync(
      captureDocument,
      pose === 'rest'
        ? undefined
        : pose === 'motion'
          ? motionOverrides
          : parentMotionOverrides,
    )
    // D03: push the real frame with the LOGICAL height before every capture
    // (identical at DPR 1 and 2 — device pixels are never supplied).
    documentScene.setLightingFrame(camera, HEIGHT)
    const pixelRatio = options?.pixelRatio ?? PIXEL_RATIO
    renderer.setPixelRatio(pixelRatio)
    renderer.render(threeScene, camera)
    sampleContext.drawImage(renderer.domElement, 0, 0, WIDTH, HEIGHT)
    const dataUrl = renderer.domElement.toDataURL('image/png')
    renderer.setPixelRatio(PIXEL_RATIO)
    const image = sampleContext.getImageData(0, 0, WIDTH, HEIGHT)
    const regions = regionDefs(pose).map((region) =>
      sampleRegion(image.data, region, camera),
    )
    const captureId = `${view.id}-${pose}-${mode}`
    if (mode.startsWith('grain')) {
      grainPixels.set(captureId, new Uint8ClampedArray(image.data))
    }
    captures.push({
      id: captureId,
      view: view.id,
      mode,
      pose,
      width: WIDTH * pixelRatio,
      height: HEIGHT * pixelRatio,
      pixelRatio,
      dataUrl,
      regions,
      ...(mode.startsWith('grain')
        ? { grainFrame: grainFrameData(camera, grainProfile.cellPx) }
        : {}),
    })
  }

  for (const view of VIEWS) {
    capture(view, 'legacy', 'rest')
    capture(view, 'off', 'rest')
  }
  const whole = VIEWS[0]
  capture(whole, 'legacy', 'motion')
  capture(whole, 'off', 'motion')

  // D02 grain-profile captures (additive; legacy/off above unchanged).
  for (const view of VIEWS) {
    capture(view, 'grain', 'rest', profileDocument)
  }
  capture(whole, 'grain-repainted', 'rest', repaintedDocument)
  capture(whole, 'grain', 'motion-parent', profileDocument)

  // D03 captures: slow zoom across two octave boundaries at the solid panel
  // (front-on, so view depth = camera distance to the panel front).
  const probeCamera = new THREE.PerspectiveCamera(42, WIDTH / HEIGHT, 0.1, 100)
  probeCamera.updateProjectionMatrix()
  const probeP = Math.abs(probeCamera.projectionMatrix.elements[5])
  const boundaryDepth = (k: number) =>
    (Math.pow(2, k) / (64 * grainProfile.cellPx)) * ((HEIGHT * probeP) / 2)
  const zoomFactors = [1.5, 1.03, 0.97, 0.7071, 1.03, 0.97] as const
  const zoomDepths = [
    ...zoomFactors.slice(0, 4).map((f) => boundaryDepth(1) * f),
    ...zoomFactors.slice(4).map((f) => boundaryDepth(0) * f),
    boundaryDepth(0) * 0.55,
  ]
  const solidCentre: [number, number, number] = [-4.5, 0, FRONT_Z]
  const frontCameraAt = (depth: number) => {
    const c = new THREE.PerspectiveCamera(42, WIDTH / HEIGHT, 0.1, 100)
    c.position.set(solidCentre[0], solidCentre[1], solidCentre[2] + depth)
    c.lookAt(...solidCentre)
    return c
  }
  const pseudoView = (id: string): ViewDef => ({
    id,
    position: [0, 0, 0],
    target: [0, 0, 0],
    fovDegrees: 42,
    expectedRegions: [],
  })
  zoomDepths.forEach((depth, index) => {
    capture(pseudoView(`zoom-${index}`), 'grain', 'rest', profileDocument, {
      camera: frontCameraAt(depth),
    })
  })

  // Pan + orbit at three distances: 35° yaw, target panned off the panel
  // centre, slight elevation.
  const panOrbitDepths = [boundaryDepth(1) * 0.7071 * 2, boundaryDepth(0) * 1.35, boundaryDepth(0) * 0.62]
  panOrbitDepths.forEach((depth, index) => {
    const yaw = (35 * Math.PI) / 180
    const target = new THREE.Vector3(
      solidCentre[0] + 0.55,
      solidCentre[1] + 0.25,
      solidCentre[2],
    )
    const camera = new THREE.PerspectiveCamera(42, WIDTH / HEIGHT, 0.1, 100)
    camera.position.set(
      target.x + Math.sin(yaw) * depth,
      target.y + 0.22 * depth,
      target.z + Math.cos(yaw) * depth,
    )
    camera.lookAt(target)
    capture(pseudoView(`panorbit-${index}`), 'grain', 'rest', profileDocument, {
      camera,
    })
  })

  // DPR 2 at the whole view: same logical height, double device pixels.
  capture({ ...whole, id: 'whole-dpr2' }, 'grain', 'rest', profileDocument, {
    pixelRatio: 2,
  })

  // Fixed whole camera, moved sun: pitch data must not change.
  const lightMovedDocument = buildDocument({
    grain: grainProfile,
    lightDirection: { x: -0.7, y: 0.25, z: 0.55 },
  })
  capture(
    { ...whole, id: 'whole-light-moved' },
    'grain',
    'rest',
    lightMovedDocument,
  )

  const find = (id: string, view: string, mode: string, pose = 'rest') =>
    captures
      .find((c) => c.view === view && c.mode === mode && c.pose === pose)
      ?.regions.find((r) => r.id === id)
  function captureOfGrainFrame(list: CaptureRecord[], view: string) {
    return list.find((c) => c.view === view && c.mode === 'grain')?.grainFrame
  }

  for (const view of VIEWS) {
    const offSolid = find('solid', view.id, 'off')!
    const offCoarse = find('mapped-coarse', view.id, 'off')!
    const offFine = find('mapped-fine', view.id, 'off')!
    check(
      Math.abs(offSolid.meanLuminanceBytes - offCoarse.meanLuminanceBytes) <= 8 &&
        Math.abs(offSolid.meanLuminanceBytes - offFine.meanLuminanceBytes) <= 8,
      `${view.id}: off (flat) reference uniform across coplanar pair (solid=${offSolid.meanLuminanceBytes} coarse=${offCoarse.meanLuminanceBytes} fine=${offFine.meanLuminanceBytes}; rects solid=${JSON.stringify(offSolid.pixelRect)} coarse=${JSON.stringify(offCoarse.pixelRect)} fine=${JSON.stringify(offFine.pixelRect)})`,
    )
    check(
      Math.abs(offSolid.meanLuminanceBytes - offCoarse.meanLuminanceBytes) <= 8 &&
        offSolid.luminanceStdDevBytes < 3,
      `${view.id}: off solid panel is flat`,
    )

    const legSolid = find('solid', view.id, 'legacy')!
    const legCoarse = find('mapped-coarse', view.id, 'legacy')!
    const legFine = find('mapped-fine', view.id, 'legacy')!
    check(
      legSolid.distinctLuminanceValues >= 2 && legSolid.luminanceStdDevBytes > 5,
      `${view.id}: legacy solid panel shows mixed bands (midtone oblique light; mean=${legSolid.meanLuminanceBytes} std=${legSolid.luminanceStdDevBytes} distinct=${legSolid.distinctLuminanceValues} count=${legSolid.pixelCount})`,
    )
    check(
      legCoarse.transitionSpacingPxX !== null &&
        legSolid.transitionSpacingPxX !== null &&
        legCoarse.transitionSpacingPxX > legSolid.transitionSpacingPxX * 1.8,
      `${view.id}: FAILING CASE - painting coplanar half (mapped-coarse) changes legacy grain spacing vs solid (${legCoarse.transitionSpacingPxX} vs ${legSolid.transitionSpacingPxX} px)`,
    )
    check(
      legFine.analyticCellSpacingPx.x < legCoarse.analyticCellSpacingPx.x / 4,
      `${view.id}: mapped-fine analytic cell spacing < mapped-coarse / 4`,
    )
    for (const regionId of view.expectedRegions) {
      check(
        find(regionId, view.id, 'legacy')!.pixelCount > 20,
        `${view.id}: region ${regionId} on-screen and sampled`,
      )
    }
  }

  const restCentre = find('mover', 'whole', 'legacy', 'rest')!.centrePx
  const motionCentre = find('mover', 'whole', 'legacy', 'motion')!.centrePx
  check(
    Math.hypot(motionCentre.x - restCentre.x, motionCentre.y - restCentre.y) > 20,
    'moving part region moves under pose override',
  )
  check(
    find('mover', 'whole', 'legacy', 'motion')!.luminanceStdDevBytes > 3,
    'moving part shows legacy bands after pose change',
  )

  // D02 acceptance: same explicit profile, one rest lattice for solid and
  // painted faces; repaint/repack and pose do not move the mask.
  const makeCamera = (view: ViewDef) => {
    const camera = new THREE.PerspectiveCamera(view.fovDegrees, WIDTH / HEIGHT, 0.1, 100)
    camera.position.set(...view.position)
    camera.lookAt(...view.target)
    camera.updateMatrixWorld(true)
    return camera
  }
  const sameStats = (a: RegionMeasurement, b: RegionMeasurement) =>
    Math.abs(a.meanLuminanceBytes - b.meanLuminanceBytes) <= 0.01 &&
    Math.abs(a.luminanceStdDevBytes - b.luminanceStdDevBytes) <= 0.01 &&
    ((a.transitionSpacingPxX === null && b.transitionSpacingPxX === null) ||
      (a.transitionSpacingPxX !== null &&
        b.transitionSpacingPxX !== null &&
        Math.abs(a.transitionSpacingPxX - b.transitionSpacingPxX) <= 0.01))

  for (const view of VIEWS) {
    const gSolid = find('solid', view.id, 'grain')!
    const gCoarse = find('mapped-coarse', view.id, 'grain')!
    const gFine = find('mapped-fine', view.id, 'grain')!
    const spacings = [
      gSolid.transitionSpacingPxX,
      gCoarse.transitionSpacingPxX,
      gFine.transitionSpacingPxX,
    ]
    // D03: panels sit at different depths/obliquities, so the transition
    // estimator (not the pitch — exact unit tests cover matched depth)
    // gets a 2x window; phase alignment stays exact via the mask checks.
    check(
      spacings.every((value) => value !== null && value > 0) &&
        Math.max(...(spacings as number[])) <=
          Math.min(...(spacings as number[])) * 2,
      `${view.id}: D02/D03 grain spacing aligned across solid/coarse/fine (${spacings.join('/')} px; std=${gSolid.luminanceStdDevBytes}/${gCoarse.luminanceStdDevBytes}/${gFine.luminanceStdDevBytes} count=${gSolid.pixelCount}/${gCoarse.pixelCount}/${gFine.pixelCount} distinct=${gSolid.distinctLuminanceValues}/${gCoarse.distinctLuminanceValues}/${gFine.distinctLuminanceValues} frame=${JSON.stringify(captureOfGrainFrame(captures, view.id))})`,
    )
    check(
      Math.abs(gSolid.meanLuminanceBytes - gCoarse.meanLuminanceBytes) <= 6 &&
        Math.abs(gSolid.meanLuminanceBytes - gFine.meanLuminanceBytes) <= 6,
      `${view.id}: D02 grain means aligned across coplanar panels (solid=${gSolid.meanLuminanceBytes} coarse=${gCoarse.meanLuminanceBytes} fine=${gFine.meanLuminanceBytes})`,
    )
    check(
      gSolid.distinctLuminanceValues >= 2 &&
        gCoarse.distinctLuminanceValues >= 2 &&
        gFine.distinctLuminanceValues >= 2 &&
        gSolid.luminanceStdDevBytes > 3 &&
        gCoarse.luminanceStdDevBytes > 3,
      `${view.id}: D02 grain panels show mixed bands on solid and painted faces`,
    )
    for (const regionId of ['solid', 'mapped-coarse', 'mapped-fine']) {
      check(
        find(regionId, view.id, 'grain')!.pixelCount > 20,
        `${view.id}: grain region ${regionId} on-screen and sampled`,
      )
    }
  }

  // Repaint/repack: identical statistics and a pixel-identical lighting
  // mask inside the mapped-coarse quad (seams/background excluded).
  for (const regionId of ['solid', 'mapped-coarse', 'mapped-fine']) {
    check(
      sameStats(
        find(regionId, 'whole', 'grain')!,
        find(regionId, 'whole', 'grain-repainted')!,
      ),
      `whole: D02 repaint/repack leaves ${regionId} statistics unchanged`,
    )
  }
  const wholeCamera = makeCamera(whole)
  const coarseRegion = regionDefs('rest').find((r) => r.id === 'mapped-coarse')!
  const coarseIndices = regionPixelIndices(coarseRegion, wholeCamera)
  const grainRestPixels = grainPixels.get('whole-rest-grain')!
  const grainRepaintedPixels = grainPixels.get('whole-rest-grain-repainted')!
  check(
    coarseIndices.length > 50 &&
      countMaskDifferences(grainRestPixels, grainRepaintedPixels, coarseIndices) === 0,
    `whole: D02 repaint/repack lighting mask pixel-identical inside mapped-coarse quad (${coarseIndices.length} px)`,
  )

  // Rotating the parent (and moving the mover) in animation: moved parts
  // keep their bands; untouched panels keep the identical mask.
  const grainMotionMover = find('mover', 'whole', 'grain', 'motion-parent')!
  const grainMotionRotated = find('panel-rotated', 'whole', 'grain', 'motion-parent')!
  check(
    grainMotionMover.pixelCount > 20 && grainMotionMover.luminanceStdDevBytes > 3,
    `whole: D02 mover keeps grain bands under pose override (mean=${grainMotionMover.meanLuminanceBytes} std=${grainMotionMover.luminanceStdDevBytes} distinct=${grainMotionMover.distinctLuminanceValues} count=${grainMotionMover.pixelCount})`,
  )
  check(
    grainMotionRotated.pixelCount > 20 && grainMotionRotated.luminanceStdDevBytes > 3,
    `whole: D02 rotated-parent panel keeps grain bands under parent pose (mean=${grainMotionRotated.meanLuminanceBytes} std=${grainMotionRotated.luminanceStdDevBytes} distinct=${grainMotionRotated.distinctLuminanceValues} count=${grainMotionRotated.pixelCount})`,
  )
  check(
    sameStats(
      find('solid', 'whole', 'grain')!,
      find('solid', 'whole', 'grain', 'motion-parent')!,
    ),
    'whole: D02 static solid panel statistics unchanged under motion pose',
  )
  const solidRegion = regionDefs('rest').find((r) => r.id === 'solid')!
  const solidIndices = regionPixelIndices(solidRegion, wholeCamera)
  const grainMotionPixels = grainPixels.get('whole-motion-parent-grain')!
  check(
    solidIndices.length > 50 &&
      countMaskDifferences(grainRestPixels, grainMotionPixels, solidIndices) === 0,
    `whole: D02 static solid lighting mask pixel-identical under motion pose (${solidIndices.length} px)`,
  )

  // D03 acceptance: adaptive pitch across zoom, pan/orbit, DPR and light moves.
  const captureOf = (viewId: string) =>
    captures.find((c) => c.view === viewId && c.mode === 'grain')!
  const zoomSolid = (index: number) =>
    captureOf(`zoom-${index}`).regions.find((r) => r.id === 'solid')!

  zoomDepths.forEach((depth, index) => {
    const record = captureOf(`zoom-${index}`)
    const solid = zoomSolid(index)
    const frame = record.grainFrame!
    check(
      solid.pixelCount > 20 &&
        solid.luminanceStdDevBytes > 2 &&
        solid.transitionSpacingPxX !== null &&
        solid.transitionSpacingPxX > 0,
      `zoom-${index} (depth ${depth.toFixed(2)}): solid panel shows readable adaptive grain (mean=${solid.meanLuminanceBytes} std=${solid.luminanceStdDevBytes} spacing=${solid.transitionSpacingPxX} px; nominal blended=${frame.blendedCellPx} px, weight=${frame.weight})`,
    )
    // Exact pitch bracket from the pitch record: the blended octave pair
    // always brackets the 2 px target at matched depth.
    check(
      frame.fineCellPx >= 1 && frame.fineCellPx <= 2.000001 &&
        frame.coarseCellPx >= 2 && frame.coarseCellPx <= 4.000001,
      `zoom-${index}: octave pair brackets the 2 px target (fine=${frame.fineCellPx}px coarse=${frame.coarseCellPx}px w=${frame.weight})`,
    )
    // The transition estimator sees ~4-cell Bayer periods of the dominant
    // level, hence the loose window against the level pitches.
    check(
      solid.transitionSpacingPxX! >= frame.fineCellPx * 2.5 &&
        solid.transitionSpacingPxX! <= frame.coarseCellPx * 5,
      `zoom-${index}: measured spacing ${solid.transitionSpacingPxX} px within Bayer-period window of level pitches (fine=${frame.fineCellPx} coarse=${frame.coarseCellPx} blended=${frame.blendedCellPx} w=${frame.weight})`,
    )
  })

  // Boundary continuity at the sample point: coarse-below == fine-above.
  for (const k of [0, 1]) {
    const boundaryTarget = Math.pow(2, k) / 64
    const below = grainOctaveForTarget(boundaryTarget * (1 - 1e-9))
    const above = grainOctaveForTarget(boundaryTarget * (1 + 1e-9))
    const xy = { x: -4.13, y: 0.53 }
    const footprint = boundaryTarget / 2
    const belowFactor = grainCellShadeFactor(0.47, xy, grainProfile, below, footprint)
    const aboveFactor = grainCellShadeFactor(0.47, xy, grainProfile, above, footprint)
    check(
      below.coarseSpacing === above.spacing &&
        Math.floor(xy.x / below.coarseSpacing) === Math.floor(xy.x / above.spacing) &&
        Math.abs(belowFactor - aboveFactor) < 1e-6,
      `D03 octave k=${k}: boundary continuous (coarse-below == fine-above lattice, factor delta=${Math.abs(belowFactor - aboveFactor)})`,
    )
  }

  panOrbitDepths.forEach((depth, index) => {
    const record = captureOf(`panorbit-${index}`)
    const solid = record.regions.find((r) => r.id === 'solid')!
    check(
      solid.pixelCount > 20 && solid.luminanceStdDevBytes > 2,
      `panorbit-${index} (nominal depth ${depth.toFixed(2)}): solid panel keeps readable grain under pan+orbit (mean=${solid.meanLuminanceBytes} std=${solid.luminanceStdDevBytes} spacing=${solid.transitionSpacingPxX} px; nominal blended=${record.grainFrame!.blendedCellPx} px at depth=${record.grainFrame!.viewDepth})`,
    )
  })

  // DPR: same logical height => same pitch; downsampled means/spacings agree.
  const dpr1Solid = find('solid', 'whole', 'grain')!
  const dpr2Solid = captureOf('whole-dpr2').regions.find((r) => r.id === 'solid')!
  check(
    Math.abs(dpr2Solid.meanLuminanceBytes - dpr1Solid.meanLuminanceBytes) <= 8 &&
      dpr2Solid.transitionSpacingPxX !== null &&
      dpr1Solid.transitionSpacingPxX !== null &&
      dpr2Solid.transitionSpacingPxX >= dpr1Solid.transitionSpacingPxX * 0.6 &&
      dpr2Solid.transitionSpacingPxX <= dpr1Solid.transitionSpacingPxX * 1.7,
    `whole-dpr2: DPR2 pitch matches DPR1 in logical pixels (mean ${dpr2Solid.meanLuminanceBytes} vs ${dpr1Solid.meanLuminanceBytes}, spacing ${dpr2Solid.transitionSpacingPxX} vs ${dpr1Solid.transitionSpacingPxX} px)`,
  )

  // Light move at fixed camera: pitch data bit-identical, shading changed.
  const movedFrame = captureOf('whole-light-moved').grainFrame!
  const wholeFrame = captureOf('whole').grainFrame!
  const movedSolid = captureOf('whole-light-moved').regions.find((r) => r.id === 'solid')!
  check(
    movedFrame.fineSpacing === wholeFrame.fineSpacing &&
      movedFrame.coarseSpacing === wholeFrame.coarseSpacing &&
      movedFrame.weight === wholeFrame.weight &&
      movedFrame.fineCellPx === wholeFrame.fineCellPx &&
      movedFrame.centreFineCell[0] === wholeFrame.centreFineCell[0] &&
      movedFrame.centreFineCell[1] === wholeFrame.centreFineCell[1],
    `whole-light-moved: pitch unchanged when the sun moves at fixed camera (spacing=${movedFrame.fineSpacing} w=${movedFrame.weight})`,
  )
  check(
    Math.abs(movedSolid.meanLuminanceBytes - dpr1Solid.meanLuminanceBytes) > 1,
    `whole-light-moved: moved sun actually changed shading (mean ${movedSolid.meanLuminanceBytes} vs ${dpr1Solid.meanLuminanceBytes})`,
  )

  // ---- D04 parity demo: one posed frame, five render paths ----
  // Editor, turntable, MCP (renderScenePng), frames sheet and GIF-input
  // (pre-palette) at identical camera/dimensions, AA off, glow off.
  // Opaque-interior metrics (2px-eroded alpha mask) must stay <=2 bytes.
  const parity = await captureParityDemo()

  documentScene.dispose()
  renderer.dispose()

  return {
    captures,
    parity,
    environment: {
      webgl: probe.detail,
      userAgent: navigator.userAgent.slice(0, 200),
    },
  }
}

run().then(
  (result) => {
    finish('pass', { checks, ...result })
  },
  (error: unknown) => {
    if (error instanceof Error && error.message === '__skip__') {
      // finish('skip', ...) already recorded.
    } else {
      finish('fail', {
        checks,
        error: error instanceof Error ? error.stack ?? error.message : String(error),
      })
    }
  },
)

// Reference the otherwise-unused FRONT_Z sanity anchor so layout constants
// stay visibly tied to the panel scale above.
void FRONT_Z
