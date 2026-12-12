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

const VALUE_FLAGS = new Set(['--input', '--godot', '--out'])

export function parseArgs(argv) {
  const options = { help: false, input: null, godot: null, out: null, keep: false }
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

export function usageText() {
  return [
    'Usage: godot:roundtrip [--input <path.glb|.gltf>] [--godot <path>] [--out <path>] [--keep]',
    '',
    'Runs a headless Godot round-trip report for the model-only GLB export:',
    'synthetic chair by default, or --input <path> for a local glTF/GLB',
    '(read-only; companions are preflighted before Godot runs).',
    '',
    '  --input <path>   source .glb/.gltf to round-trip through Modler import',
    '  --godot <path>   Godot binary (else $GODOT_BIN, /Applications/Godot.app on',
    '                   macOS, then `godot` on PATH)',
    '  --out <path>     also write the JSON report to this file',
    '  --keep           keep the temporary Godot stage directory (path to stderr)',
    '  --help           show this text',
    '',
    'Exit codes: 0 pass, 1 compare mismatch, 2 usage/environment, 3 import failure.',
  ].join('\n')
}
