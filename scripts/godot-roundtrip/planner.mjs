/**
 * Pure planning for the Godot round-trip diagnostic CLI: argument
 * parsing, Godot binary discovery, and .gltf companion enumeration.
 * No fs/process access happens here — callers inject probes — so unit
 * tests cover every branch without a Godot install.
 */

export const EXIT_CODES = Object.freeze({
  OK: 0,
  COMPARE_FAIL: 1,
  USAGE_ENV: 2,
  IMPORT_FAIL: 3,
})

const VALUE_FLAGS = new Set(['--input', '--godot', '--out', '--expect'])

export function parseArgs(argv) {
  const options = { help: false, input: null, godot: null, out: null, keep: false, expect: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--keep') {
      options.keep = true
    } else if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        return { ok: false, error: `${arg} requires a value` }
      }
      i += 1
      if (arg === '--input') options.input = value
      else if (arg === '--godot') options.godot = value
      else if (arg === '--expect') options.expect = value
      else options.out = value
    } else {
      return { ok: false, error: `unknown argument "${arg}"` }
    }
  }
  return { ok: true, options }
}

/**
 * Discovery order: flag > $GODOT_BIN > macOS app bundle > PATH `godot`.
 * `pathExists` and `commandExists` are injected probes. Returns the
 * first usable binary path, or null when nothing is found.
 */
export function discoverGodot({ flag = null, envBin = null, platform = 'darwin', pathExists, commandExists }) {
  if (flag !== null && flag !== '') {
    return flag
  }
  if (envBin !== null && envBin !== '') {
    return envBin
  }
  if (platform === 'darwin') {
    const bundled = '/Applications/Godot.app/Contents/MacOS/Godot'
    if (pathExists(bundled)) {
      return bundled
    }
  }
  if (commandExists('godot')) {
    return 'godot'
  }
  return null
}

/**
 * Companion URIs referenced by a .gltf JSON text (buffers/images),
 * excluding inline data: URIs, in first-reference order, de-duplicated.
 * URIs are returned as written (relative to the .gltf file).
 */
export function gltfCompanionNames(gltfJsonText) {
  let json
  try {
    json = JSON.parse(gltfJsonText)
  } catch {
    return null
  }
  const names = []
  const seen = new Set()
  const add = (uri) => {
    if (typeof uri !== 'string' || uri === '' || uri.startsWith('data:')) return
    if (seen.has(uri)) return
    seen.add(uri)
    names.push(uri)
  }
  for (const buffer of json.buffers ?? []) add(buffer?.uri)
  for (const image of json.images ?? []) add(image?.uri)
  return names
}

export const MAX_EXPECTATION_NODES = 512
export const MAX_EXPECTATION_MATERIALS = 256

const UNSAFE_EXTRA_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function checkExpectationExtras(value, path, depth, issues) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) issues.push(`${path}: expected a finite number`)
    return
  }
  if (depth > 8) {
    issues.push(`${path}: extras depth exceeds 8`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => checkExpectationExtras(entry, `${path}[${index}]`, depth + 1, issues))
    return
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (UNSAFE_EXTRA_KEYS.has(key)) {
        issues.push(`${path}.${key}: unsafe extras key "${key}"`)
      }
      checkExpectationExtras(value[key], `${path}.${key}`, depth + 1, issues)
    }
    return
  }
  issues.push(`${path}: expected a JSON value`)
}

/**
 * Validate an expectation document (B4 schema): bounded plain JSON with
 * `nodes: [{name, position?, extras?}]` and
 * `materials: [{name, surfaces}]`. Returns issue strings (empty = valid);
 * messages never echo file paths.
 */
export function validateExpectation(value) {
  const issues = []
  if (!isPlainObject(value)) {
    return ['expectation: expected an object']
  }
  for (const key of Object.keys(value)) {
    if (!['nodes', 'materials'].includes(key)) {
      issues.push(`expectation.${key}: unknown field "${key}"`)
    }
  }
  const nodes = value.nodes ?? []
  if (!Array.isArray(nodes)) {
    issues.push('nodes: expected an array')
  } else {
    if (nodes.length > MAX_EXPECTATION_NODES) {
      issues.push(`nodes: exceeds ${MAX_EXPECTATION_NODES} entries`)
    }
    nodes.forEach((node, index) => {
      const path = `nodes[${index}]`
      if (!isPlainObject(node)) {
        issues.push(`${path}: expected an object`)
        return
      }
      for (const key of Object.keys(node)) {
        if (!['name', 'position', 'extras'].includes(key)) {
          issues.push(`${path}.${key}: unknown field "${key}"`)
        }
      }
      if (typeof node.name !== 'string' || node.name.trim() === '') {
        issues.push(`${path}.name: expected a non-empty string`)
      }
      if (node.position !== undefined) {
        if (
          !Array.isArray(node.position) ||
          node.position.length !== 3 ||
          !node.position.every((n) => typeof n === 'number' && Number.isFinite(n))
        ) {
          issues.push(`${path}.position: expected [x, y, z] finite numbers`)
        }
      }
      if (node.extras !== undefined) {
        if (!isPlainObject(node.extras)) {
          issues.push(`${path}.extras: expected an object`)
        } else {
          checkExpectationExtras(node.extras, `${path}.extras`, 1, issues)
        }
      }
    })
  }
  const materials = value.materials ?? []
  if (!Array.isArray(materials)) {
    issues.push('materials: expected an array')
  } else {
    if (materials.length > MAX_EXPECTATION_MATERIALS) {
      issues.push(`materials: exceeds ${MAX_EXPECTATION_MATERIALS} entries`)
    }
    materials.forEach((material, index) => {
      const path = `materials[${index}]`
      if (!isPlainObject(material)) {
        issues.push(`${path}: expected an object`)
        return
      }
      for (const key of Object.keys(material)) {
        if (!['name', 'surfaces'].includes(key)) {
          issues.push(`${path}.${key}: unknown field "${key}"`)
        }
      }
      if (typeof material.name !== 'string' || material.name.trim() === '') {
        issues.push(`${path}.name: expected a non-empty string`)
      }
      if (!Number.isSafeInteger(material.surfaces) || material.surfaces < 0) {
        issues.push(`${path}.surfaces: expected a nonnegative integer`)
      }
    })
  }
  return issues
}

export function usageText() {
  return [
    'Usage: godot:roundtrip [--input <path.glb|.gltf>] [--expect <path>] [--godot <path>] [--out <path>] [--keep]',
    '',
    'Runs a headless Godot round-trip report for the model-only GLB export:',
    'synthetic chair by default, or --input <path> for a local glTF/GLB',
    '(read-only; companions are preflighted before Godot runs).',
    '',
    '  --input <path>   source .glb/.gltf to round-trip through Modler import',
    '  --godot <path>   Godot binary (else $GODOT_BIN, /Applications/Godot.app on',
    '                   macOS, then `godot` on PATH)',
    '  --expect <path>  expectation JSON (required nodes/materials/extras/positions)',
    '  --out <path>     also write the JSON report to this file',
    '  --keep           keep the temporary Godot stage directory (path to stderr)',
    '  --help           show this text',
    '',
    'Exit codes: 0 pass, 1 compare mismatch, 2 usage/environment, 3 import failure.',
  ].join('\n')
}
