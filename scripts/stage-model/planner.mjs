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
