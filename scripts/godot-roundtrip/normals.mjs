/**
 * Normal-state accounting + lit-capture analysis for the Godot
 * diagnostic (7t3.9). Pure functions over plain data (decoded GLB JSON,
 * Godot report surfaces, RGBA pixel buffers) so vitest covers them
 * without a Godot binary. PNG decoding uses fast-png (already a repo
 * dependency, used by pipeline.ts for encoding).
 */
import { decode as decodePng } from 'fast-png'

function linearToSrgbByte(c) {
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055
  return Math.round(Math.min(1, Math.max(0, s)) * 255)
}

/**
 * Counts + bindings from a parsed glTF JSON object (GLB JSON chunk or
 * .gltf). Triangles from index accessor counts (or position counts).
 * Swatches: sRGB hex of materials without a baseColorTexture.
 */
export function gltfSourceCounts(json, imageSizes = null) {
  const accessors = json?.accessors ?? []
  let meshes = 0
  let primitives = 0
  let triangles = 0
  let tangentPrimitives = 0
  const tangentByMaterial = new Map()
  for (const mesh of json?.meshes ?? []) {
    meshes += 1
    for (const prim of mesh.primitives ?? []) {
      primitives += 1
      if (prim.attributes?.TANGENT !== undefined) {
        tangentPrimitives += 1
        if (prim.material !== undefined) tangentByMaterial.set(prim.material, true)
      }
      const indexAcc = prim.indices !== undefined ? accessors[prim.indices] : undefined
      const posAcc = prim.attributes?.POSITION !== undefined ? accessors[prim.attributes.POSITION] : undefined
      const verts = indexAcc?.count ?? posAcc?.count ?? 0
      triangles += Math.floor(verts / 3)
    }
  }
  const materials = json?.materials ?? []
  const normalBindings = []
  const swatches = new Set()
  materials.forEach((material, index) => {
    const pbr = material.pbrMetallicRoughness ?? {}
    if (material.normalTexture !== undefined) {
      const textureIndex = material.normalTexture.index ?? null
      const sourceIndex = textureIndex !== null ? json?.textures?.[textureIndex]?.source : undefined
      normalBindings.push({
        material: material.name ?? `material-${index}`,
        materialIndex: index,
        texture: textureIndex,
        texCoord: material.normalTexture.texCoord ?? 0,
        scale: material.normalTexture.scale ?? 1,
        hasTangent: tangentByMaterial.get(index) ?? false,
        unshaded: material.extensions?.KHR_materials_unlit !== undefined,
        textureSize: sourceIndex !== undefined ? (imageSizes?.[sourceIndex] ?? null) : null,
      })
    }
    if (pbr.baseColorTexture === undefined) {
      const factor = pbr.baseColorFactor ?? [1, 1, 1, 1]
      const hex = (byte) => byte.toString(16).padStart(2, '0')
      swatches.add(`#${hex(linearToSrgbByte(factor[0] ?? 1))}${hex(linearToSrgbByte(factor[1] ?? 1))}${hex(linearToSrgbByte(factor[2] ?? 1))}`)
    }
  })
  return {
    meshes,
    primitives,
    triangles,
    materials: materials.length,
    tangentPrimitives,
    images: (json?.images ?? []).length,
    textures: (json?.textures ?? []).length,
    normalBindings,
    swatches: [...swatches].sort(),
  }
}

/** Parse a GLB byte array; returns null when the header/JSON is bad. */
export function parseGlbJson(bytes) {
  if (bytes === null || bytes === undefined || bytes.byteLength < 20) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0, true) !== 0x46546c67) return null
  const jsonLength = view.getUint32(12, true)
  if (view.getUint32(16, true) !== 0x4e4f534a) return null
  if (20 + jsonLength > bytes.byteLength) return null
  try {
    const text = new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength))
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** PNG IHDR [width,height] from bytes, or null. */
export function pngSize(bytes) {
  if (!bytes || bytes.byteLength < 24) return null
  const signature = [137, 80, 78, 71, 13, 10, 26, 10]
  for (let i = 0; i < 8; i += 1) if (bytes[i] !== signature[i]) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return [view.getUint32(16, false), view.getUint32(20, false)]
}

/** Embedded-image PNG sizes for a GLB, indexed by image index (nulls allowed). */
export function embeddedPngSizes(bytes) {
  const json = parseGlbJson(bytes)
  if (json === null || !Array.isArray(json.images)) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const jsonLength = view.getUint32(12, true)
  const binOffset = 20 + jsonLength + 8
  return json.images.map((image) => {
    const bufferView = json.bufferViews?.[image.bufferView]
    if (!bufferView) return null
    const start = binOffset + (bufferView.byteOffset ?? 0)
    return pngSize(bytes.subarray(start, start + (bufferView.byteLength ?? 0)))
  })
}

export function summarizeSurfaceNormals(surfaces) {
  const list = surfaces ?? []
  return {
    surfaces: list.length,
    normalEnabled: list.filter((s) => s.normalEnabled === true).length,
    textureless: list.filter((s) => s.normalTextureSize == null).length,
    withTangents: list.filter((s) => s.hasTangent === true).length,
  }
}

/**
 * Compare expected normal bindings (from decoded GLB materials) with
 * observed Godot surface state. Matching is by material name; scale
 * tolerance 1e-4, texture size exact when expected. Returns structured
 * failures [{kind, path, message}].
 */
export function compareNormalState(expected, observedSurfaces) {
  const failures = []
  const observed = observedSurfaces ?? []
  for (const exp of expected ?? []) {
    const matches = observed.filter((s) => s.material === exp.material)
    if (matches.length === 0) {
      failures.push({ kind: 'normal-missing-material', path: exp.material, message: `no Godot surface for material "${exp.material}" (expected normal binding)` })
      continue
    }
    for (const surface of matches) {
      if (exp.unshaded) {
        // Godot's glTF importer drops normal mapping on unshaded
        // materials (verified 4.7.2): expect disabled, nothing else.
        if (surface.normalEnabled === true) {
          failures.push({ kind: 'normal-unexpected', path: exp.material, message: `material "${exp.material}" is unshaded in source but Godot enabled normal mapping` })
        }
        continue
      }
      if (surface.normalEnabled !== true) {
        failures.push({ kind: 'normal-disabled', path: exp.material, message: `material "${exp.material}" normal mapping disabled in Godot (expected enabled, scale ${exp.scale})` })
      }
      if (typeof surface.normalScale === 'number' && Math.abs(surface.normalScale - exp.scale) > 1e-4) {
        failures.push({ kind: 'normal-scale-mismatch', path: exp.material, message: `material "${exp.material}" normalScale expected ${exp.scale}, got ${surface.normalScale}` })
      }
      if (exp.textureSize && surface.normalTextureSize) {
        const [w, h] = surface.normalTextureSize
        if (w !== exp.textureSize[0] || h !== exp.textureSize[1]) {
          failures.push({ kind: 'normal-texture-size-mismatch', path: exp.material, message: `material "${exp.material}" normal texture expected ${exp.textureSize.join('x')}, got ${w}x${h}` })
        }
      }
      if (exp.hasTangent && !surface.hasTangent) {
        failures.push({ kind: 'normal-missing-tangents', path: exp.material, message: `material "${exp.material}" surface has no tangent array in Godot` })
      }
    }
  }
  const expectedNames = new Set((expected ?? []).map((e) => e.material))
  for (const surface of observed) {
    if (surface.normalEnabled === true && !expectedNames.has(surface.material)) {
      failures.push({ kind: 'normal-unexpected', path: surface.material ?? 'surface', message: `material "${surface.material}" has normal mapping enabled in Godot but no binding in source GLB` })
    }
  }
  return failures
}

/** Decode PNG bytes to {width,height,data(RGBA)} or null. */
export function decodePngPixels(bytes) {
  try {
    const decoded = decodePng(bytes)
    return { width: decoded.width, height: decoded.height, data: decoded.data }
  } catch {
    return null
  }
}

function luminanceAt(capture, x, y) {
  const i = (y * capture.width + x) * 4
  return (capture.data[i] + capture.data[i + 1] + capture.data[i + 2]) / 3
}

/** Mean luminance of a patch zone fraction rect, shrunk 15% inward. */
export function zoneMeanLuminance(capture, spec, patch, zone) {
  const [cx, cy] = patch.center
  const half = spec.patchSize / 2
  const toPx = (wx, wy) => [
    Math.round((wx / spec.worldSize + 0.5) * capture.width),
    Math.round((0.5 - wy / spec.worldSize) * capture.height),
  ]
  const [u0, u1] = zone.u
  const [v0, v1] = zone.v
  const shrink = (a, b) => [a + (b - a) * 0.15, b - (b - a) * 0.15]
  const [su0, su1] = shrink(u0, u1)
  const [sv0, sv1] = shrink(v0, v1)
  const [x0, y0] = toPx(cx - half + su0 * spec.patchSize, cy + half - sv0 * spec.patchSize)
  const [x1, y1] = toPx(cx - half + su1 * spec.patchSize, cy + half - sv1 * spec.patchSize)
  const xa = Math.max(0, Math.min(capture.width - 1, x0))
  const xb = Math.max(0, Math.min(capture.width - 1, x1))
  const ya = Math.max(0, Math.min(capture.height - 1, y0))
  const yb = Math.max(0, Math.min(capture.height - 1, y1))
  if (xb <= xa || yb <= ya) return Number.NaN
  let sum = 0
  let count = 0
  for (let y = ya; y < yb; y += 1) {
    for (let x = xa; x < xb; x += 1) {
      sum += luminanceAt(capture, x, y)
      count += 1
    }
  }
  return count === 0 ? Number.NaN : sum / count
}

export function patchMeanLuminance(capture, spec, patch) {
  const zone = { u: [0.1, 0.9], v: [0.1, 0.9] }
  return zoneMeanLuminance(capture, spec, patch, zone)
}

function fmt(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(1) : String(v)
}

/**
 * Evaluate lit-spec checks against captures {lightName: capture}.
 * Returns {pass, failures:[string], checks:[{id,patch,light,type,pass,detail,values}]}.
 */
export function evaluateLitSpec(spec, captures) {
  const patches = new Map((spec?.patches ?? []).map((p) => [p.id, p]))
  const checks = []
  const failures = []
  const zoneValue = (patchId, light, zoneName) => {
    const patch = patches.get(patchId)
    const capture = captures?.[light]
    if (!patch || !capture || !patch.zones?.[zoneName]) return Number.NaN
    return zoneMeanLuminance(capture, spec, patch, patch.zones[zoneName])
  }
  for (const check of spec?.checks ?? []) {
    let pass = false
    let detail = ''
    if (check.type === 'patch-mean-within') {
      const values = {}
      const nums = []
      for (const light of check.lights) {
        const patch = patches.get(check.patch)
        const capture = captures?.[light]
        const value = patch && capture ? patchMeanLuminance(capture, spec, patch) : Number.NaN
        values[light] = value
        if (Number.isFinite(value)) nums.push(value)
      }
      const spread = nums.length === check.lights.length ? Math.max(...nums) - Math.min(...nums) : Number.NaN
      pass = Number.isFinite(spread) && spread <= check.margin
      detail = `patch-mean spread ${fmt(spread)} <= ${check.margin} [${Object.entries(values).map(([k, v]) => `${k}=${fmt(v)}`).join(' ')}]`
      checks.push({ id: check.id, patch: check.patch, type: check.type, pass, detail, values })
    } else if (check.type === 'same-order') {
      const diffs = {}
      let ok = true
      let prevSign = 0
      for (const light of check.lights) {
        const a = zoneValue(check.patch, light, check.a)
        const b = zoneValue(check.patch, light, check.b)
        const diff = a - b
        diffs[light] = diff
        const sign = Number.isFinite(diff) && diff !== 0 ? Math.sign(diff) : 0
        if (sign === 0 || (prevSign !== 0 && sign !== prevSign)) ok = false
        prevSign = sign
      }
      pass = ok
      detail = `${check.a}-${check.b} sign stable across ${check.lights.join('/')} [${Object.entries(diffs).map(([k, v]) => `${k}=${fmt(v)}`).join(' ')}]`
      checks.push({ id: check.id, patch: check.patch, type: check.type, pass, detail, values: diffs })
    } else if (check.type === 'contrast-less-than') {
      const a = zoneValue(check.patch, check.light, check.a)
      const base = zoneValue(check.patch, check.light, check.base)
      const oa = zoneValue(check.otherPatch, check.light, check.a)
      const obase = zoneValue(check.otherPatch, check.light, check.base)
      const contrast = a - base
      const other = oa - obase
      pass = Number.isFinite(contrast) && Number.isFinite(other) && contrast > 0 && contrast < other
      detail = `${check.patch} contrast ${fmt(contrast)} < ${check.otherPatch} contrast ${fmt(other)} (both >0 required for the fractional one)`
      checks.push({ id: check.id, patch: check.patch, light: check.light, type: check.type, pass, detail, values: { contrast, otherContrast: other } })
    } else {
      const a = zoneValue(check.patch, check.light, check.a)
      const b = zoneValue(check.patch, check.light, check.b)
      if (check.type === 'greater') {
        pass = Number.isFinite(a) && Number.isFinite(b) && a - b > check.margin
        detail = `${check.a} ${fmt(a)} > ${check.b} ${fmt(b)} + ${check.margin}`
      } else if (check.type === 'within') {
        pass = Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= check.margin
        detail = `|${check.a} ${fmt(a)} - ${check.b} ${fmt(b)}| <= ${check.margin}`
      } else {
        detail = `unknown check type "${check.type}"`
      }
      checks.push({ id: check.id, patch: check.patch, light: check.light, type: check.type, pass, detail, values: { a, b } })
    }
    if (!pass) failures.push(`lit check ${check.id} failed: ${detail}`)
  }
  return { pass: failures.length === 0, failures, checks }
}
