/**
 * Argument parsing and exit codes for the stage-model CLI (W2).
 *
 * Pure planner (unit-tested); the TS pipeline does the file work.
 * Exit codes: 0 ok, 1 io (unreadable input / write failure),
 * 2 usage, 3 malformed archive, 4 destination exists/non-empty,
 * 5 export failure.
 */

export const EXIT_CODES = Object.freeze({
  OK: 0,
  IO: 1,
  USAGE: 2,
  MALFORMED: 3,
  DESTINATION: 4,
  EXPORT_FAIL: 5,
})

/** Family-mode additions (model-only codes above are unchanged). */
export const FAMILY_EXIT_CODES = Object.freeze({
  VALIDATION_FAIL: 6,
  ENGINE_PAIR_FAIL: 7,
})

export const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Relative artifact path: no absolute, traversal, backslash or empty segments. */
export function isSafeRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0) return false
  if (p.startsWith('/') || p.startsWith('\\') || p.includes('\\')) return false
  if (/^[A-Za-z]:/.test(p)) return false
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

export function isSafeStableId(id) {
  return (
    typeof id === 'string' &&
    SAFE_ID_PATTERN.test(id) &&
    !id.includes('..') &&
    !id.startsWith('.')
  )
}

export function usageText() {
  return [
    'usage: stage-model <input.lowpoly> --out <dir>',
    '',
    'Stage a native .lowpoly source with a deterministic model-only',
    'glTF export and a receipt v1 (source.lowpoly, model.glb,',
    'receipt.json) under a fresh output directory.',
    '',
    '  <input.lowpoly>   saved native project archive (read-only)',
    '  --out <dir>       output directory (must not exist, or exist empty)',
    '  --help            show this text',
    '',
    'exit codes: 0 ok, 1 io, 2 usage, 3 malformed archive,',
    '            4 destination exists/non-empty, 5 export failure',
  ].join('\n')
}

/**
 * Parse CLI args. Exactly one positional input and one --out value are
 * required; --help short-circuits. Unknown flags are usage errors.
 */
export function parseArgs(args) {
  const options = { input: null, out: null, help: false }
  const positionals = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--out') {
      const value = args[i + 1]
      if (value === undefined || value.startsWith('--')) {
        return { ok: false, error: '--out requires a directory value' }
      }
      options.out = value
      i += 1
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length)
      if (options.out.length === 0) {
        return { ok: false, error: '--out requires a directory value' }
      }
    } else if (arg.startsWith('-')) {
      return { ok: false, error: `unknown option: ${arg}` }
    } else {
      positionals.push(arg)
    }
  }
  if (options.help) {
    return { ok: true, options }
  }
  if (positionals.length === 0) {
    return { ok: false, error: 'missing <input.lowpoly> argument' }
  }
  if (positionals.length > 1) {
    return { ok: false, error: `unexpected extra argument: ${positionals[1]}` }
  }
  if (options.out === null || options.out.length === 0) {
    return { ok: false, error: 'missing required --out <dir>' }
  }
  options.input = positionals[0]
  return { ok: true, options }
}

export function familyUsageText() {
  return [
    'usage: stage-model <base.lowpoly> --out <dir> --family',
    '       [--variant <input.lowpoly>]... [--module <input.lowpoly>[@<rootGroupId>]]...',
    '       [--family-id <id>] [--godot <bin>] [--require-engine]',
    '',
    'Stage a reusable rigid asset family: native sources, one model-only',
    'GLB per variant, one shared animation-library GLB, one standalone',
    'module projection per --module, plus manifest.json, validation.json',
    'and receipt v2. Default (no --family) behavior is unchanged.',
    '',
    'exit codes: 0 ok, 1 io, 2 usage, 3 malformed archive,',
    '            4 destination exists/non-empty, 5 export failure,',
    '            6 family validation failure, 7 engine pair failure',
  ].join('\n')
}

/**
 * Parse `--family` mode args. Pure; file work lives in family.ts.
 * `--module <path>@<rootGroupId>` projects that group subtree;
 * a bare `--module <path>` projects the whole module document.
 */
export function parseFamilyArgs(args) {
  const options = {
    input: null,
    out: null,
    help: false,
    family: true,
    variants: [],
    modules: [],
    familyId: null,
    godot: null,
    requireEngine: false,
  }
  const positionals = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    const inlineValue = (flag) =>
      arg.startsWith(`${flag}=`) ? arg.slice(flag.length + 1) : undefined
    const nextValue = (flag) => {
      const value = args[i + 1]
      if (value === undefined || value.startsWith('--')) {
        return null
      }
      i += 1
      return value
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--family') {
      // mode flag; accepted anywhere
    } else if (arg === '--out' || inlineValue('--out') !== undefined) {
      const value = arg === '--out' ? nextValue('--out') : inlineValue('--out')
      if (value === null || value === '') {
        return { ok: false, error: '--out requires a directory value' }
      }
      if (options.out !== null) {
        return { ok: false, error: 'duplicate --out option' }
      }
      options.out = value
    } else if (arg === '--variant' || inlineValue('--variant') !== undefined) {
      const value =
        arg === '--variant' ? nextValue('--variant') : inlineValue('--variant')
      if (value === null || value === '') {
        return { ok: false, error: '--variant requires an input path value' }
      }
      options.variants.push(value)
    } else if (arg === '--module' || inlineValue('--module') !== undefined) {
      const value =
        arg === '--module' ? nextValue('--module') : inlineValue('--module')
      if (value === null || value === '') {
        return { ok: false, error: '--module requires an input path value' }
      }
      const at = value.lastIndexOf('@')
      const path = at > 0 ? value.slice(0, at) : value
      const rootGroupId = at > 0 ? value.slice(at + 1) : null
      if (path.length === 0 || (rootGroupId !== null && rootGroupId.length === 0)) {
        return { ok: false, error: `--module value is malformed: ${value}` }
      }
      if (rootGroupId !== null && !isSafeStableId(rootGroupId)) {
        return { ok: false, error: `--module root group id is not a stable id: ${rootGroupId}` }
      }
      options.modules.push({ input: path, rootGroupId })
    } else if (
      arg === '--family-id' ||
      inlineValue('--family-id') !== undefined
    ) {
      const value =
        arg === '--family-id'
          ? nextValue('--family-id')
          : inlineValue('--family-id')
      if (value === null || value === '') {
        return { ok: false, error: '--family-id requires a value' }
      }
      if (!isSafeStableId(value)) {
        return { ok: false, error: `--family-id is not a safe stable id: ${value}` }
      }
      if (options.familyId !== null) {
        return { ok: false, error: 'duplicate --family-id option' }
      }
      options.familyId = value
    } else if (arg === '--godot' || inlineValue('--godot') !== undefined) {
      const value =
        arg === '--godot' ? nextValue('--godot') : inlineValue('--godot')
      if (value === null || value === '') {
        return { ok: false, error: '--godot requires a binary path value' }
      }
      if (options.godot !== null) {
        return { ok: false, error: 'duplicate --godot option' }
      }
      options.godot = value
    } else if (arg === '--require-engine') {
      options.requireEngine = true
    } else if (arg.startsWith('-')) {
      return { ok: false, error: `unknown option: ${arg}` }
    } else {
      positionals.push(arg)
    }
  }
  if (options.help) {
    return { ok: true, options }
  }
  if (positionals.length === 0) {
    return { ok: false, error: 'missing <base.lowpoly> argument' }
  }
  if (positionals.length > 1) {
    return { ok: false, error: `unexpected extra argument: ${positionals[1]}` }
  }
  if (options.out === null || options.out.length === 0) {
    return { ok: false, error: 'missing required --out <dir>' }
  }
  options.input = positionals[0]
  return { ok: true, options }
}
