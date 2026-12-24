/**
 * Pure report comparison for the Godot round-trip diagnostic.
 * Source counts/swatches come from the Modler model-only export;
 * Godot counts/swatches come from the staged headless report script.
 * Swatches compare sorted-unique with a tolerance of 1 byte/channel.
 */

function parseHexColor(hex) {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex ?? '')
  if (match === null) return null
  return [1, 2, 3].map((i) => Number.parseInt(match[i], 16))
}

export function sortedUniqueSwatches(swatches) {
  return [...new Set((swatches ?? []).map((s) => s.toLowerCase()))].sort()
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Compare source vs Godot counts. `syntheticChair` additionally pins the
 * demo expectations (7 primitives/surfaces, 84 triangles on both sides).
 * Returns a list of human-readable failures (empty = pass).
 */
export function compareReports({ source, godot, syntheticChair = false }) {
  const failures = []

  if (syntheticChair) {
    if (source.primitives !== 7) {
      failures.push(`chair source primitives expected 7, got ${source.primitives}`)
    }
    if (godot.surfaces !== 7) {
      failures.push(`chair godot surfaces expected 7, got ${godot.surfaces}`)
    }
    if (source.triangles !== 84) {
      failures.push(`chair source triangles expected 84, got ${source.triangles}`)
    }
    if (godot.triangles !== 84) {
      failures.push(`chair godot triangles expected 84, got ${godot.triangles}`)
    }
  }

  if (godot.meshes !== source.meshes) {
    failures.push(`meshes mismatch: source ${source.meshes} vs godot ${godot.meshes}`)
  }
  if (godot.surfaces !== source.primitives) {
    failures.push(
      `primitives/surfaces mismatch: source ${source.primitives} vs godot ${godot.surfaces}`,
    )
  }
  if (godot.triangles !== source.triangles) {
    failures.push(
      `triangles mismatch: source ${source.triangles} vs godot ${godot.triangles}`,
    )
  }

  const aabb = godot.aabb ?? {}
  const coords = [...(aabb.min ?? []), ...(aabb.max ?? [])]
  if (coords.length !== 6 || !coords.every(isFiniteNumber)) {
    failures.push(`godot aabb not finite: ${JSON.stringify(godot.aabb ?? null)}`)
  }

  const sourceSwatches = sortedUniqueSwatches(source.swatches)
  const godotSwatches = sortedUniqueSwatches(godot.swatches)
  if (godotSwatches.length !== sourceSwatches.length) {
    failures.push(
      `swatch count mismatch: source ${sourceSwatches.length} ${JSON.stringify(sourceSwatches)} vs godot ${godotSwatches.length} ${JSON.stringify(godotSwatches)}`,
    )
  } else {
    for (let i = 0; i < sourceSwatches.length; i += 1) {
      const expected = parseHexColor(sourceSwatches[i])
      const actual = parseHexColor(godotSwatches[i])
      if (expected === null || actual === null) {
        failures.push(
          `swatch ${i} unparsable: source ${sourceSwatches[i]} godot ${godotSwatches[i]}`,
        )
        continue
      }
      for (let channel = 0; channel < 3; channel += 1) {
        if (Math.abs(actual[channel] - expected[channel]) > 1) {
          failures.push(
            `swatch drift >1 byte: ${sourceSwatches[i]} vs ${godotSwatches[i]} (channel ${channel})`,
          )
        }
      }
    }
  }

  return failures
}

// --- B4 expectation drift ---

export const EXPECTATION_POSITION_TOLERANCE = 1e-4

function firstExtrasDiff(expected, actual, path) {
  if (expected === actual) return null
  if (
    expected === null || actual === null ||
    typeof expected !== 'object' || typeof actual !== 'object'
  ) {
    return path
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) {
      return path
    }
    for (let i = 0; i < expected.length; i += 1) {
      const diff = firstExtrasDiff(expected[i], actual[i], `${path}[${i}]`)
      if (diff !== null) return diff
    }
    return null
  }
  for (const key of Object.keys(expected)) {
    if (!(key in actual)) return `${path}.${key}`
    const diff = firstExtrasDiff(expected[key], actual[key], `${path}.${key}`)
    if (diff !== null) return diff
  }
  for (const key of Object.keys(actual)) {
    if (!(key in expected)) return `${path}.${key}`
  }
  return null
}

/**
 * Evaluate an expectation against the observed Godot model.
 * observed: { nodes: [{name, path, position, extras}], surfaces: [{material}] }
 * Matching is by exact semantic name over the whole tree; Godot
 * uniquified `Name@2` duplicates also fail as duplicate-name drift.
 * Returns structured failures [{kind, path, message}].
 */
export function evaluateExpectations(expectation, observed) {
  const failures = []
  const nodes = observed?.nodes ?? []
  const surfaces = observed?.surfaces ?? []

  for (const expected of expectation?.nodes ?? []) {
    const matches = nodes.filter((node) => node.name === expected.name)
    const variants = nodes.filter(
      (node) => typeof node.name === 'string' && node.name.startsWith(`${expected.name}@`),
    )
    if (matches.length === 0) {
      failures.push({
        kind: 'missing-node',
        path: expected.name,
        message: `expected node "${expected.name}" not found in Godot scene`,
      })
      continue
    }
    if (matches.length > 1) {
      failures.push({
        kind: 'ambiguous-name',
        path: expected.name,
        message: `expected node "${expected.name}" matched ${matches.length} observed nodes`,
      })
      continue
    }
    if (variants.length > 0) {
      failures.push({
        kind: 'duplicate-name',
        path: expected.name,
        message: `expected node "${expected.name}" has ${variants.length} uniquified duplicate(s): ${variants.map((v) => v.name).join(', ')}`,
      })
    }
    const node = matches[0]
    if (expected.extras !== undefined) {
      const diff = firstExtrasDiff(expected.extras, node.extras ?? null, `${expected.name}.extras`)
      if (diff !== null) {
        failures.push({
          kind: 'extras-mismatch',
          path: diff,
          message: `node "${expected.name}" extras drift at ${diff}: expected ${JSON.stringify(expected.extras)} got ${JSON.stringify(node.extras ?? null)}`,
        })
      }
    }
    if (expected.position !== undefined) {
      const actual = node.position
      const deltas = expected.position.map((value, axis) => {
        const actualValue = Array.isArray(actual) ? actual[axis] : Number.NaN
        return typeof actualValue === 'number' ? actualValue - value : Number.NaN
      })
      if (deltas.some((d) => !Number.isFinite(d) || Math.abs(d) > EXPECTATION_POSITION_TOLERANCE)) {
        failures.push({
          kind: 'position-mismatch',
          path: expected.name,
          message: `node "${expected.name}" world position mismatch: expected ${JSON.stringify(expected.position)} got ${JSON.stringify(actual ?? null)} delta ${JSON.stringify(deltas)}`,
        })
      }
    }
  }

  for (const expected of expectation?.materials ?? []) {
    const count = surfaces.filter((surface) => surface.material === expected.name).length
    if (count !== expected.surfaces) {
      failures.push({
        kind: 'material-surfaces',
        path: `materials[${expected.name}]`,
        message: `material "${expected.name}" surfaces expected ${expected.surfaces}, got ${count}`,
      })
    }
  }

  return failures
}

// --- R2 model/library pair verification ---

/** Angle in degrees between quaternions [x,y,z,w]; q and -q equal; 0..180. */
export function quaternionAngleDegrees(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 4 || b.length !== 4) return Number.NaN
  const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3])
  if (!Number.isFinite(dot)) return Number.NaN
  return (2 * Math.acos(Math.min(1, dot)) * 180) / Math.PI
}

/** Signed angle in degrees of `q` about `axis` [x,y,z] (axis part projects). */
export function signedAngleDegrees(q, axis) {
  if (!Array.isArray(q) || q.length !== 4 || !q.every(Number.isFinite)) return Number.NaN
  const angle = 2 * Math.atan2(
    q[0] * axis[0] + q[1] * axis[1] + q[2] * axis[2],
    q[3],
  )
  return (angle * 180) / Math.PI
}

function vecDrift(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return Number.NaN
  return Math.max(...a.map((v, i) => Math.abs(v - b[i])))
}

/**
 * Evaluate one observed Godot pair report against an expected spec
 * (built by pipeline.ts from the production car fixture constants):
 * { clips, duration, times, tolerances:{metres,degrees,seconds,scale},
 *   rests:{path:{position,quaternion,scale}},
 *   tracks:{clip:[nodePath]}, samples:{clip:{timeKey:{path:{position,quaternion}}}} }
 * observed: { library:{clips:{name:{duration,tracks}}}, models:[...pair.gd] }
 * Returns structured failures [{kind, model, clip?, time?, path, field?, message}].
 * Unresolved targets yield kind 'missing-target' (samples for that target
 * are skipped so the failure stays localized to the binding).
 */
export function evaluatePairReport(spec, observed) {
  const failures = []
  const tol = spec.tolerances
  const library = observed?.library ?? {}
  for (const clip of spec.clips) {
    const info = library.clips?.[clip]
    if (info === undefined) {
      failures.push({ kind: 'missing-clip', model: null, clip, path: clip, message: `library clip "${clip}" not found in Godot AnimationLibrary` })
      continue
    }
    if (!Number.isFinite(info.duration) || Math.abs(info.duration - spec.duration) > tol.seconds) {
      failures.push({ kind: 'duration-mismatch', model: null, clip, path: clip, field: 'duration', message: `clip "${clip}" duration expected ${spec.duration}s ±${tol.seconds}, got ${info.duration}` })
    }
    for (const nodePath of spec.tracks[clip] ?? []) {
      const needle = `${nodePath}:`
      if (!(info.tracks ?? []).some((t) => t === nodePath || String(t).startsWith(needle))) {
        failures.push({ kind: 'missing-track', model: null, clip, path: nodePath, message: `clip "${clip}" has no track for "${nodePath}" (tracks: ${(info.tracks ?? []).join(', ')})` })
      }
    }
  }

  for (const model of observed?.models ?? []) {
    const file = model.file
    const unresolved = new Set()
    for (const clip of spec.clips) {
      for (const nodePath of spec.tracks[clip] ?? []) {
        if (model.resolved?.[clip]?.[nodePath] !== true) {
          unresolved.add(`${clip}\0${nodePath}`)
          failures.push({ kind: 'missing-target', model: file, clip, path: nodePath, message: `model ${file}: clip "${clip}" track target "${nodePath}" does not resolve in the imported model (library references this binding; check the captured pivot name/rest)` })
        }
      }
    }
    for (const [nodePath, expected] of Object.entries(spec.rests)) {
      const actual = model.rests?.[nodePath]
      if (actual === undefined || actual === null || Object.keys(actual).length === 0) {
        if (![...unresolved].some((k) => k.endsWith(`\0${nodePath}`))) {
          failures.push({ kind: 'missing-target', model: file, path: nodePath, field: 'rest', message: `model ${file}: rest target "${nodePath}" missing in imported model` })
        }
        continue
      }
      const posDrift = vecDrift(actual.position, expected.position)
      if (!Number.isFinite(posDrift) || posDrift > tol.metres) {
        failures.push({ kind: 'rest-mismatch', model: file, path: nodePath, field: 'position', message: `model ${file}: rest position mismatch at "${nodePath}" field position: expected ${JSON.stringify(expected.position)} got ${JSON.stringify(actual.position)}` })
      }
      const rotDrift = quaternionAngleDegrees(actual.quaternion, expected.quaternion)
      if (!Number.isFinite(rotDrift) || rotDrift > tol.degrees) {
        failures.push({ kind: 'rest-mismatch', model: file, path: nodePath, field: 'rotation', message: `model ${file}: rest rotation mismatch at "${nodePath}" field rotation: ${rotDrift}° (expected ${JSON.stringify(expected.quaternion)} got ${JSON.stringify(actual.quaternion)})` })
      }
      const scaleDrift = vecDrift(actual.scale, expected.scale)
      if (!Number.isFinite(scaleDrift) || scaleDrift > tol.scale) {
        failures.push({ kind: 'rest-mismatch', model: file, path: nodePath, field: 'scale', message: `model ${file}: rest scale mismatch at "${nodePath}" field scale: expected ${JSON.stringify(expected.scale)} got ${JSON.stringify(actual.scale)}` })
      }
    }
    for (const clip of spec.clips) {
      for (const time of spec.times) {
        // Godot str(1.0) is "1.0"; JS String(1) is "1" — accept both.
        const keys = Number.isInteger(time) ? [String(time), `${time}.0`] : [String(time)]
        const sampleBucket = keys.map((k) => model.samples?.[clip]?.[k]).find((b) => b !== undefined)
        const key = keys[0]
        for (const nodePath of spec.tracks[clip] ?? []) {
          if (unresolved.has(`${clip}\0${nodePath}`)) continue
          const expected = spec.samples?.[clip]?.[key]?.[nodePath]
          const actual = sampleBucket?.[nodePath]
          if (expected === undefined) continue
          if (actual === undefined || actual === null || Object.keys(actual).length === 0) {
            failures.push({ kind: 'missing-sample', model: file, clip, time, path: nodePath, message: `model ${file}: clip "${clip}" at ${time}s: no sampled transform for "${nodePath}"` })
            continue
          }
          const posDrift = vecDrift(actual.position, expected.position)
          if (!Number.isFinite(posDrift) || posDrift > tol.metres) {
            failures.push({ kind: 'sample-position-mismatch', model: file, clip, time, path: nodePath, field: 'position', message: `model ${file}: clip "${clip}" at ${time}s: position mismatch at "${nodePath}" field position: expected ${JSON.stringify(expected.position)} got ${JSON.stringify(actual.position)}` })
          }
          const rotDrift = quaternionAngleDegrees(actual.quaternion, expected.quaternion)
          if (!Number.isFinite(rotDrift) || rotDrift > tol.degrees) {
            failures.push({ kind: 'sample-rotation-mismatch', model: file, clip, time, path: nodePath, field: 'rotation', message: `model ${file}: clip "${clip}" at ${time}s: rotation mismatch at "${nodePath}" field rotation: ${rotDrift}° off expected ${JSON.stringify(expected.quaternion)} got ${JSON.stringify(actual.quaternion)}` })
          }
        }
      }
    }
  }
  return failures
}
