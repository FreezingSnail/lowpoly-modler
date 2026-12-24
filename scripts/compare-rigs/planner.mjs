/**
 * Argument parsing and exit codes for the compare-rigs CLI (R3).
 * Pure planner (unit-tested); the TS pipeline does the file work.
 * Exit codes: 0 compatible, 1 io (unreadable input), 2 usage,
 * 3 malformed archive / no Shared Rig declared, 4 incompatible or invalid.
 */

export const EXIT_CODES = Object.freeze({
  OK: 0,
  IO: 1,
  USAGE: 2,
  MALFORMED: 3,
  INCOMPATIBLE: 4,
})

export function usageText() {
  return [
    'usage: compare-rigs <expected.lowpoly> <actual.lowpoly> [--json]',
    '',
    'Compare the Shared Rig family contract of two saved native projects',
    '(stable binding names, parents, rest fields, units, export profile,',
    'required slots) without modifying either input. Uses the same pure',
    'comparer as the editor (src/editor/sharedRigCompare.ts).',
    '',
    '  <expected.lowpoly>  reference/library project (read-only)',
    '  <actual.lowpoly>    candidate project (read-only)',
    '  --json              print the bounded comparison report as JSON',
    '  --help              show this text',
    '',
    'exit codes: 0 compatible, 1 io, 2 usage, 3 malformed/no shared rig,',
    '            4 incompatible or invalid rig definition',
  ].join('\n')
}

/** Parse CLI args. Exactly two positional inputs; --json optional. */
export function parseArgs(args) {
  const options = { inputs: [], json: false, help: false }
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--json') {
      options.json = true
    } else if (arg.startsWith('-')) {
      return { ok: false, error: `unknown option: ${arg}` }
    } else {
      options.inputs.push(arg)
    }
  }
  if (options.help) {
    return { ok: true, options }
  }
  if (options.inputs.length < 2) {
    return {
      ok: false,
      error: 'missing arguments: expected <expected.lowpoly> <actual.lowpoly>',
    }
  }
  if (options.inputs.length > 2) {
    return { ok: false, error: `unexpected extra argument: ${options.inputs[2]}` }
  }
  return { ok: true, options }
}
