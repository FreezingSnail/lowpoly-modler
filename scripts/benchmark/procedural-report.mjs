import { readFile } from 'node:fs/promises'

const requiredMetrics = [
  'inputTokens', 'outputTokens', 'sourceTokens', 'repairTokens', 'bytes', 'calls',
  'timeToPreviewMs', 'latencyMs', 'uiStallMs', 'peakMemoryBytes', 'undoEntries',
]
const phases = ['first-build', 'revision']
const temperatures = ['cold', 'warm']
const arms = ['compact-tools', 'native-batches', 'local-generation', 'live-handoff']

export function auditReport(report, manifest) {
  const issues = []
  if (report?.schemaVersion !== 1 || report?.kind !== 'procedural-authoring-report') {
    issues.push('expected schemaVersion 1 procedural-authoring-report')
  }
  const rows = Array.isArray(report?.runs) ? report.runs : []
  if (!rows.length) issues.push('no run records supplied; no comparative evidence')
  for (const c of manifest.cases) for (const arm of arms) for (const phase of phases) {
    const matches = rows.filter(r => r.caseId === c.id && r.arm === arm && r.phase === phase)
    for (const temperature of temperatures) {
      const selected = matches.filter(r => r.temperature === temperature)
      const target = temperature === 'warm' ? manifest.warmRunsRequired : 1
      const present = selected.filter(r => r.status === 'observed')
      if (present.length < target) {
        const unavailable = selected.filter(r => r.status === 'unavailable').map(r => r.reason).filter(Boolean)
        issues.push(`${c.id}/${arm}/${phase}/${temperature}: ${present.length}/${target} observed${unavailable.length ? `; unavailable: ${[...new Set(unavailable)].join('; ')}` : ''}`)
      }
      for (const r of selected) if (r.status === 'observed') {
        for (const metric of requiredMetrics) {
          if (!Number.isFinite(r.metrics?.[metric]) || r.metrics[metric] < 0) issues.push(`${r.runId ?? 'run'}: missing/invalid metric ${metric}`)
        }
        if (!r.provenance || !r.geometryDigest || !r.reviewDigest) issues.push(`${r.runId ?? 'run'}: observed row needs provenance, geometryDigest and reviewDigest`)
      }
    }
  }
  return { passed: issues.length === 0, issues, observedRuns: rows.filter(r => r.status === 'observed').length }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [path] = process.argv.slice(2)
  if (!path) throw new Error('Usage: node scripts/benchmark/procedural-report.mjs <report.json>')
  const [report, manifest] = await Promise.all([
    readFile(path, 'utf8').then(JSON.parse),
    readFile(new URL('./procedural-cases.json', import.meta.url), 'utf8').then(JSON.parse),
  ])
  const result = auditReport(report, manifest)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  if (!result.passed) process.exitCode = 1
}
