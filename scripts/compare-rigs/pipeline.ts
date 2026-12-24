/**
 * Compare-rigs pipeline (R3): decode two saved native projects with the
 * production archive path, project each onto its Shared Rig family contract
 * (`rigFamilySourceFromDocument`), and compare with the pure editor comparer.
 * Inputs are only read, never modified. Output is bounded: diagnostics are
 * capped by the comparer (64 by default) and text mode prints at most that
 * many lines.
 */
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { decodeProjectArchive } from '../../src/storage/projectArchive'
import {
  compareRigFamilies,
  rigFamilySourceFromDocument,
  type RigFamilyComparison,
} from '../../src/editor/sharedRigCompare'
// @ts-expect-error plain-JS planner has no declarations
import { EXIT_CODES, parseArgs, usageText } from './planner.mjs'

export interface CompareOutcome {
  exitCode: number
  report?: RigFamilyComparison
  error?: string
}

function readSource(
  path: string,
): { source: NonNullable<ReturnType<typeof rigFamilySourceFromDocument>> } | { error: string; exitCode: number } {
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(readFileSync(resolve(path)))
  } catch {
    return { error: `input not readable: ${basename(path)}`, exitCode: EXIT_CODES.IO }
  }
  let document: ReturnType<typeof decodeProjectArchive>
  try {
    document = decodeProjectArchive(bytes)
  } catch {
    return {
      error: `input is not a valid native project archive: ${basename(path)}`,
      exitCode: EXIT_CODES.MALFORMED,
    }
  }
  const source = rigFamilySourceFromDocument(document)
  if (source === null) {
    return {
      error: `input declares no Shared Rig: ${basename(path)}`,
      exitCode: EXIT_CODES.MALFORMED,
    }
  }
  return { source }
}

export function runCompare(expectedPath: string, actualPath: string): CompareOutcome {
  const expected = readSource(expectedPath)
  if ('error' in expected) return { exitCode: expected.exitCode, error: expected.error }
  const actual = readSource(actualPath)
  if ('error' in actual) return { exitCode: actual.exitCode, error: actual.error }
  const report = compareRigFamilies(expected.source, actual.source)
  return {
    exitCode: report.compatible ? EXIT_CODES.OK : EXIT_CODES.INCOMPATIBLE,
    report,
  }
}

export function formatTextReport(report: RigFamilyComparison): string {
  const lines: string[] = [
    `status: ${report.status}`,
    `namespace: ${report.namespace.expected} -> ${report.namespace.actual}`,
    `layoutDigest: expected ${report.layoutDigest.expected ?? 'n/a'} actual ${report.layoutDigest.actual ?? 'n/a'} match=${report.layoutDigest.match}`,
    `requiredSlotsDigest: expected ${report.requiredSlotsDigest.expected ?? 'n/a'} actual ${report.requiredSlotsDigest.actual ?? 'n/a'} match=${report.requiredSlotsDigest.match}`,
    `counts: controls ${report.counts.controlsExpected}->${report.counts.controlsActual}, requiredSlots ${report.counts.requiredSlotsExpected}->${report.counts.requiredSlotsActual}, optionalSlots ${report.counts.optionalSlotsExpected}->${report.counts.optionalSlotsActual}, diagnostics ${report.counts.diagnostics} (${report.counts.errorDiagnostics} errors, ${report.counts.infoDiagnostics} info)`,
  ]
  if (report.firstDivergentPath !== null) {
    lines.push(`firstDivergentPath: ${report.firstDivergentPath}`)
  }
  for (const d of report.diagnostics) {
    const exp = d.expected === undefined ? '' : ` expected=${JSON.stringify(d.expected)}`
    const act = d.actual === undefined ? '' : ` actual=${JSON.stringify(d.actual)}`
    lines.push(`[${d.severity}] ${d.path} (${d.kind}): ${d.message}${exp}${act}`)
  }
  if (report.diagnosticsTruncated) {
    lines.push('diagnostics truncated: further differences omitted')
  }
  return lines.join('\n')
}

// --- CLI entry (main.mjs bootstraps this file under tsx) ---

function main(): void {
  const parsed = parseArgs(process.argv.slice(2))
  if (!parsed.ok) {
    console.error(`error: ${parsed.error}\n\n${usageText()}`)
    process.exitCode = EXIT_CODES.USAGE
    return
  }
  if (parsed.options.help) {
    console.log(usageText())
    return
  }
  const outcome = runCompare(parsed.options.inputs[0], parsed.options.inputs[1])
  if (outcome.error !== undefined) {
    console.error(`error: ${outcome.error}`)
    process.exitCode = outcome.exitCode
    return
  }
  if (outcome.report !== undefined) {
    if (parsed.options.json) {
      console.log(JSON.stringify(outcome.report, null, 2))
    } else {
      console.log(formatTextReport(outcome.report))
    }
  }
  process.exitCode = outcome.exitCode
}

const entryPoint = process.argv[1]
if (entryPoint !== undefined && resolve(entryPoint) === new URL(import.meta.url).pathname) {
  main()
}
