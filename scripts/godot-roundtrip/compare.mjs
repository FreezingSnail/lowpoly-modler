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
