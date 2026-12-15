/**
 * Synthetic normal-map lighting fixture (7t3.9): asymmetric + mirrored
 * ridges, neutral/plain/zero controls, fractional strength, unshaded.
 * Pure data + GLB builder; `generate-normal-fixture.mjs` writes the
 * shipped .glb + spec JSON consumed by the lit analyzer.
 * Layout: 3x3 grid of 2x2 patches (gap 0.5) facing +Z, extent 7x7.
 * Encoding: tangent (1,0,0,-1) so B=-Y matches +v (top->bottom);
 * image top row = world top. g = -ny (component along B).
 */
import { encode as encodePng } from 'fast-png'

export const PATCH_SIZE = 2
export const PATCH_GAP = 0.5
export const WORLD_SIZE = 7
export const IMAGE_SIZE = 64
const SLOPE_K = 0.5

export const PATCHES = [
  { id: 'RidgeV', row: 0, col: 0, image: 'ridgeV', normalScale: 1 },
  { id: 'RidgeVMirrored', row: 0, col: 1, image: 'ridgeVMirrored', normalScale: 1 },
  { id: 'RidgeH', row: 0, col: 2, image: 'ridgeH', normalScale: 1 },
  { id: 'RidgeHMirrored', row: 1, col: 0, image: 'ridgeHMirrored', normalScale: 1 },
  { id: 'NeutralControl', row: 1, col: 1, image: 'neutral', normalScale: 1 },
  { id: 'FractionalRidge', row: 1, col: 2, image: 'ridgeV', normalScale: 0.5 },
  { id: 'UnshadedRidge', row: 2, col: 0, image: 'ridgeV', normalScale: 1, unshaded: true },
  { id: 'PlainControl', row: 2, col: 1, image: null, normalScale: null },
  { id: 'ZeroStrengthRidge', row: 2, col: 2, image: 'ridgeV', normalScale: 0 },
]

const V_WEST = { u: [0.47, 0.63], v: [0.15, 0.85] }
const V_EAST = { u: [0.795, 0.865], v: [0.15, 0.85] }
const V_FLAT = { u: [0.9, 0.98], v: [0.15, 0.85] }
const ZONE_SETS = {
  vertical: { westSlope: V_WEST, eastSlope: V_EAST, flatLow: V_FLAT },
  verticalMirrored: {
    westSlope: { u: [0.135, 0.205], v: [0.15, 0.85] },
    eastSlope: { u: [0.37, 0.53], v: [0.15, 0.85] },
    flatLow: { u: [0.02, 0.1], v: [0.15, 0.85] },
  },
  horizontal: {
    northSlope: { u: [0.15, 0.85], v: [0.47, 0.63] },
    southSlope: { u: [0.15, 0.85], v: [0.795, 0.865] },
    flatLow: { u: [0.15, 0.85], v: [0.9, 0.98] },
  },
  horizontalMirrored: {
    // Mirrored height: steep slope above the peak faces up (top zone),
    // gentle slope below the peak faces down. Pixel flip + G negation.
    facingUpSlope: { u: [0.15, 0.85], v: [0.135, 0.205] },
    facingDownSlope: { u: [0.15, 0.85], v: [0.37, 0.53] },
    flatLow: { u: [0.15, 0.85], v: [0.02, 0.1] },
  },
}
const PATCH_ZONES = {
  RidgeV: 'vertical', RidgeVMirrored: 'verticalMirrored', RidgeH: 'horizontal',
  RidgeHMirrored: 'horizontalMirrored', NeutralControl: 'vertical',
  FractionalRidge: 'vertical', UnshadedRidge: 'vertical', PlainControl: 'vertical',
  ZeroStrengthRidge: 'vertical',
}

const STRONG = 10
const NEUTRAL = 10
const FRAC = 3
function pairChecks(prefix, patch, a, b, atLeft, atRight) {
  return [
    { id: `${prefix}.left.${a}>${b}`, patch, light: atLeft, type: 'greater', a, b, margin: STRONG },
    { id: `${prefix}.right.${b}>${a}`, patch, light: atRight, type: 'greater', a: b, b: a, margin: STRONG },
  ]
}
const CHECKS = [
  ...pairChecks('ridgeV', 'RidgeV', 'westSlope', 'eastSlope', 'left', 'right'),
  { id: 'ridgeV.left.west>flat', patch: 'RidgeV', light: 'left', type: 'greater', a: 'westSlope', b: 'flatLow', margin: STRONG },
  { id: 'ridgeV.right.east>flat', patch: 'RidgeV', light: 'right', type: 'greater', a: 'eastSlope', b: 'flatLow', margin: STRONG },
  // Vertical lights must not flip the west/east order (nz differs between
  // slopes, so magnitudes may differ; only the sign must be axis-stable).
  { id: 'ridgeV.verticalLights.west-eastSameOrder', patch: 'RidgeV', type: 'same-order', a: 'westSlope', b: 'eastSlope', lights: ['up', 'down'] },
  ...pairChecks('ridgeVMirrored', 'RidgeVMirrored', 'westSlope', 'eastSlope', 'left', 'right'),
  { id: 'ridgeVMirrored.left.west>flat', patch: 'RidgeVMirrored', light: 'left', type: 'greater', a: 'westSlope', b: 'flatLow', margin: STRONG },
  { id: 'ridgeVMirrored.right.east>flat', patch: 'RidgeVMirrored', light: 'right', type: 'greater', a: 'eastSlope', b: 'flatLow', margin: STRONG },
  // Mirrored bright-edge position: under left light the bright slope sits
  // at u~0.17 (RidgeVMirrored westSlope) vs u~0.55 on RidgeV — encoded by
  // the patch-specific zone rects above; both must win on their own side.
  { id: 'ridgeH.up.north>south', patch: 'RidgeH', light: 'up', type: 'greater', a: 'northSlope', b: 'southSlope', margin: STRONG },
  { id: 'ridgeH.down.south>north', patch: 'RidgeH', light: 'down', type: 'greater', a: 'southSlope', b: 'northSlope', margin: STRONG },
  { id: 'ridgeH.up.north>flat', patch: 'RidgeH', light: 'up', type: 'greater', a: 'northSlope', b: 'flatLow', margin: STRONG },
  { id: 'ridgeH.down.south>flat', patch: 'RidgeH', light: 'down', type: 'greater', a: 'southSlope', b: 'flatLow', margin: STRONG },
  { id: 'ridgeH.horizontalLights.north-southSameOrder', patch: 'RidgeH', type: 'same-order', a: 'northSlope', b: 'southSlope', lights: ['left', 'right'] },
  { id: 'ridgeHMirrored.up.up>down', patch: 'RidgeHMirrored', light: 'up', type: 'greater', a: 'facingUpSlope', b: 'facingDownSlope', margin: STRONG },
  { id: 'ridgeHMirrored.down.down>up', patch: 'RidgeHMirrored', light: 'down', type: 'greater', a: 'facingDownSlope', b: 'facingUpSlope', margin: STRONG },
  { id: 'ridgeHMirrored.up.up>flat', patch: 'RidgeHMirrored', light: 'up', type: 'greater', a: 'facingUpSlope', b: 'flatLow', margin: STRONG },
  { id: 'ridgeHMirrored.down.down>flat', patch: 'RidgeHMirrored', light: 'down', type: 'greater', a: 'facingDownSlope', b: 'flatLow', margin: STRONG },
  { id: 'neutral.left.west~east', patch: 'NeutralControl', light: 'left', type: 'within', a: 'westSlope', b: 'eastSlope', margin: NEUTRAL },
  { id: 'neutral.right.west~east', patch: 'NeutralControl', light: 'right', type: 'within', a: 'westSlope', b: 'eastSlope', margin: NEUTRAL },
  { id: 'neutral.up.west~flat', patch: 'NeutralControl', light: 'up', type: 'within', a: 'westSlope', b: 'flatLow', margin: NEUTRAL },
  { id: 'neutral.down.east~flat', patch: 'NeutralControl', light: 'down', type: 'within', a: 'eastSlope', b: 'flatLow', margin: NEUTRAL },
  { id: 'fractional.left.west>east', patch: 'FractionalRidge', light: 'left', type: 'greater', a: 'westSlope', b: 'eastSlope', margin: FRAC },
  { id: 'fractional.right.east>west', patch: 'FractionalRidge', light: 'right', type: 'greater', a: 'eastSlope', b: 'westSlope', margin: FRAC },
  { id: 'fractional.left.west>flat', patch: 'FractionalRidge', light: 'left', type: 'greater', a: 'westSlope', b: 'flatLow', margin: FRAC },
  { id: 'fractional.contrast<ridgeV', patch: 'FractionalRidge', light: 'left', type: 'contrast-less-than', a: 'westSlope', base: 'flatLow', otherPatch: 'RidgeV', margin: 0 },
  { id: 'unshaded.left.west~east', patch: 'UnshadedRidge', light: 'left', type: 'within', a: 'westSlope', b: 'eastSlope', margin: NEUTRAL },
  { id: 'unshaded.right.west~east', patch: 'UnshadedRidge', light: 'right', type: 'within', a: 'westSlope', b: 'eastSlope', margin: NEUTRAL },
  { id: 'unshaded.meanAcrossLights', patch: 'UnshadedRidge', type: 'patch-mean-within', lights: ['left', 'right', 'up', 'down'], margin: NEUTRAL },
  { id: 'plain.left.west~east', patch: 'PlainControl', light: 'left', type: 'within', a: 'westSlope', b: 'eastSlope', margin: NEUTRAL },
  { id: 'plain.right.west~east', patch: 'PlainControl', light: 'right', type: 'within', a: 'westSlope', b: 'eastSlope', margin: NEUTRAL },
  { id: 'zero.left.west~east', patch: 'ZeroStrengthRidge', light: 'left', type: 'within', a: 'westSlope', b: 'eastSlope', margin: NEUTRAL },
  { id: 'zero.right.west~east', patch: 'ZeroStrengthRidge', light: 'right', type: 'within', a: 'westSlope', b: 'eastSlope', margin: NEUTRAL },
]

export const SPEC = {
  bead: 'lowpoly-modler-7t3.9',
  patchSize: PATCH_SIZE,
  gap: PATCH_GAP,
  worldSize: WORLD_SIZE,
  imageSize: IMAGE_SIZE,
  patches: PATCHES.map((p) => ({
    ...p,
    center: [p.col - 1, 1], // placeholder replaced below
    zones: ZONE_SETS[PATCH_ZONES[p.id]],
  })),
  checks: CHECKS,
}
for (const p of SPEC.patches) {
  const step = PATCH_SIZE + PATCH_GAP
  p.center = [(p.col - 1) * step, (1 - p.row) * step]
}

/** Asymmetric ridge profile h(t), t in [0,1]: gentle rise, steep fall. */
export function ridgeProfile(t) {
  if (t < 0.4) return 0.2
  if (t < 0.7) return 0.2 + (0.8 * (t - 0.4)) / 0.3
  if (t < 0.78) return 1.0
  if (t < 0.88) return 1.0 - (0.8 * (t - 0.78)) / 0.1
  return 0.2
}

function encodeNormal(nx, ny, nz) {
  const len = Math.hypot(nx, ny, nz) || 1
  const x = nx / len, y = ny / len, z = nz / len
  // B = -Y (tangent w=-1): g encodes component along B = -ny.
  return [Math.round((x * 0.5 + 0.5) * 255), Math.round((-y * 0.5 + 0.5) * 255), Math.round((z * 0.5 + 0.5) * 255)]
}

/** RGBA pixel rows for a height-field orientation ('v' | 'h'). */
export function ridgePixels(orientation) {
  const n = IMAGE_SIZE
  const heights = []
  for (let row = 0; row < n; row += 1) {
    heights.push([])
    for (let col = 0; col < n; col += 1) {
      const u = (col + 0.5) / n
      const v = (row + 0.5) / n
      heights[row].push(ridgeProfile(orientation === 'v' ? u : v))
    }
  }
  const data = new Uint8ClampedArray(n * n * 4)
  const at = (r, c) => heights[Math.min(n - 1, Math.max(0, r))][Math.min(n - 1, Math.max(0, c))]
  for (let row = 0; row < n; row += 1) {
    for (let col = 0; col < n; col += 1) {
      // Central differences in image coords; u->+X, v->-Y (world).
      const dhdu = (at(row, col + 1) - at(row, col - 1)) * (n / 2)
      const dhdv = (at(row + 1, col) - at(row - 1, col)) * (n / 2)
      const dhdx = dhdu * 0.5 // du/dx = 1/PATCH_SIZE
      const dhdy = dhdv * -0.5 // dv/dy = -1/PATCH_SIZE
      const [r, g, b] = encodeNormal(-dhdx * SLOPE_K, -dhdy * SLOPE_K, 1)
      const i = (row * n + col) * 4
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255
    }
  }
  return data
}

// Mirroring a height field mirrors pixel positions AND negates the
// across-mirror gradient component (R for columns, G for rows here,
// since B=-Y). Pixel flip alone would keep normals facing the old way.
function flipCols(data, n) {
  const out = new Uint8ClampedArray(data.length)
  for (let row = 0; row < n; row += 1) for (let col = 0; col < n; col += 1) {
    const src = (row * n + col) * 4
    const dst = (row * n + (n - 1 - col)) * 4
    out[dst] = 255 - data[src]
    out[dst + 1] = data[src + 1]
    out[dst + 2] = data[src + 2]
    out[dst + 3] = 255
  }
  return out
}
function flipRows(data, n) {
  const out = new Uint8ClampedArray(data.length)
  for (let row = 0; row < n; row += 1) for (let col = 0; col < n; col += 1) {
    const src = (row * n + col) * 4
    const dst = ((n - 1 - row) * n + col) * 4
    out[dst] = data[src]
    out[dst + 1] = 255 - data[src + 1]
    out[dst + 2] = data[src + 2]
    out[dst + 3] = 255
  }
  return out
}

export function fixtureImages() {
  const n = IMAGE_SIZE
  const ridgeV = ridgePixels('v')
  const ridgeH = ridgePixels('h')
  const neutral = new Uint8ClampedArray(n * n * 4)
  for (let i = 0; i < n * n; i += 1) neutral.set([128, 128, 255, 255], i * 4)
  const quad = (data) => encodePng({ width: n, height: n, data, channels: 4, depth: 8 })
  return {
    ridgeV: quad(ridgeV),
    ridgeVMirrored: quad(flipCols(ridgeV, n)),
    ridgeH: quad(ridgeH),
    ridgeHMirrored: quad(flipRows(ridgeH, n)),
    neutral: quad(neutral),
  }
}

/** Build the fixture GLB: 9 meshes/primitives, explicit tangents (w=-1). */
export function buildFixtureGlb() {
  const images = fixtureImages()
  const imageNames = Object.keys(images)
  const accessors = []
  const binParts = []
  const views = []
  const pushBytes = (bytes, target) => {
    while (binParts.reduce((s, b) => s + b.length, 0) % 4 !== 0) binParts.push(new Uint8Array([0]))
    const offset = binParts.reduce((s, b) => s + b.length, 0)
    binParts.push(bytes)
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, ...(target ? { target } : {}) })
    return views.length - 1
  }
  const f32 = (arr) => new Uint8Array(new Float32Array(arr).buffer)
  const u16 = (arr) => new Uint8Array(new Uint16Array(arr).buffer)
  const accessor = (view, count, type, compType, extra = {}) => {
    accessors.push({ bufferView: view, byteOffset: 0, componentType: compType, count, type, ...extra })
    return accessors.length - 1
  }

  const meshes = []
  const nodes = []
  const materials = []
  PATCHES.forEach((patch, index) => {
    const pos = f32([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0])
    const norm = f32([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])
    const uv = f32([0, 1, 1, 1, 1, 0, 0, 0])
    const tan = f32([1, 0, 0, -1, 1, 0, 0, -1, 1, 0, 0, -1, 1, 0, 0, -1])
    const idx = u16([0, 1, 2, 0, 2, 3])
    const aPos = accessor(pushBytes(pos, 34962), 4, 'VEC3', 5126, { min: [-1, -1, 0], max: [1, 1, 0] })
    const aNorm = accessor(pushBytes(norm, 34962), 4, 'VEC3', 5126)
    const aUv = accessor(pushBytes(uv, 34962), 4, 'VEC2', 5126)
    const aTan = accessor(pushBytes(tan, 34962), 4, 'VEC4', 5126)
    const aIdx = accessor(pushBytes(idx, 34963), 6, 'SCALAR', 5123)
    const material = { name: patch.id, pbrMetallicRoughness: { baseColorFactor: [0.55, 0.55, 0.55, 1], metallicFactor: 0, roughnessFactor: 1 } }
    if (patch.image !== null) {
      material.normalTexture = { index: imageNames.indexOf(patch.image), texCoord: 0, scale: patch.normalScale }
    }
    if (patch.unshaded) material.extensions = { KHR_materials_unlit: {} }
    materials.push(material)
    meshes.push({ name: patch.id, primitives: [{ attributes: { POSITION: aPos, NORMAL: aNorm, TEXCOORD_0: aUv, TANGENT: aTan }, indices: aIdx, material: index }] })
    const [cx, cy] = SPEC.patches[index].center
    nodes.push({ name: patch.id, mesh: index, translation: [cx, cy, 0] })
  })

  const imageViews = imageNames.map((name) => pushBytes(images[name]))
  const totalBin = binParts.reduce((s, b) => s + b.length, 0)
  const bin = new Uint8Array(totalBin)
  let off = 0
  for (const part of binParts) { bin.set(part, off); off += part.length }

  const json = {
    asset: { version: '2.0', generator: 'lowpoly-modler-7t3.9 fixture' },
    extensionsUsed: ['KHR_materials_unlit'],
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    materials,
    textures: imageNames.map((name, i) => ({ source: i, sampler: 0 })),
    samplers: [{ magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 }],
    images: imageNames.map((name, i) => ({ name, mimeType: 'image/png', bufferView: imageViews[i] })),
    accessors,
    bufferViews: views,
    buffers: [{ byteLength: bin.byteLength }],
  }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const padJson = (4 - (jsonBytes.byteLength % 4)) % 4
  const paddedJson = new Uint8Array(jsonBytes.byteLength + padJson)
  paddedJson.set(jsonBytes)
  paddedJson.fill(0x20, jsonBytes.byteLength)
  const padBin = (4 - (bin.byteLength % 4)) % 4
  const paddedBin = new Uint8Array(bin.byteLength + padBin)
  paddedBin.set(bin)
  const out = new Uint8Array(12 + 8 + paddedJson.length + 8 + paddedBin.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, 0x46546c67, true)
  dv.setUint32(4, 2, true)
  dv.setUint32(8, out.length, true)
  dv.setUint32(12, paddedJson.length, true)
  dv.setUint32(16, 0x4e4f534a, true)
  out.set(paddedJson, 20)
  const binHead = 20 + paddedJson.length
  dv.setUint32(binHead, paddedBin.length, true)
  dv.setUint32(binHead + 4, 0x004e4942, true)
  out.set(paddedBin, binHead + 8)
  return out
}
