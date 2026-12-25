/**
 * Validation for the I4 release evidence index and its companion evidence record.
 *
 * Verifies that every one of the 54 roadmap IDs in dependencies.md appears in
 * the ledger with an existing evidence file and an allowed scoped claim, that
 * all I0-I4 gates and named UNAVAILABLE items are present, and that no TESTED
 * host claim cites missing or non-host evidence.
 *
 * Usage: node scripts/evidence-check/check-release-index.mjs [--root <dir>] [--json]
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const CINEMATICS_REL = 'docs/planning/2026-12-24-cinematics'
export const RELEASE_INDEX_REL = `${CINEMATICS_REL}/release-evidence-index.md`
export const EVIDENCE_75_REL = `${CINEMATICS_REL}/evidence/7.5.md`
export const DEPENDENCIES_REL = `${CINEMATICS_REL}/dependencies.md`

export const ALLOWED_CLAIMS = [
  'TESTED headless',
  'TESTED Godot (headless SceneTree)',
  'library-only',
  'pure planner',
  'contract-only',
  'conditional',
  'UNAVAILABLE',
  'combined evidence record',
]

export const REQUIRED_GATES = ['I0', 'I1', 'I2', 'I3', 'I4']

export const REQUIRED_UNAVAILABLE = [
  'lowpoly-modler-5pss.7.7',
  '16.7 ms',
  'lowpoly-modler-5pss.1.3.1',
  'lowpoly-modler-5pss.3.23',
  'lowpoly-modler-5pss.3.26',
  'lowpoly-modler-5pss.3.29',
  'lowpoly-modler-5pss.3.30',
  'lowpoly-modler-5pss.4.6.1',
  'lowpoly-modler-5pss.6.6',
  'lowpoly-modler-5pss.6.7',
  'lowpoly-modler-5pss.4.11',
]

const EVIDENCE_REF_RE = /evidence\/[A-Za-z0-9._-]+\.md/g
const BEAD_ID_RE = /lowpoly-modler-5pss\.\d+\.\d+(?![A-Za-z0-9._-])/g

function isSeparatorRow(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)
}

export function splitRow(line) {
  const trimmed = line.trim()
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed
  const withoutTail = inner.endsWith('|') ? inner.slice(0, -1) : inner
  return withoutTail.split('|').map((cell) => cell.trim())
}

/** Parse GFM tables outside fenced code blocks. */
export function parseTables(markdown) {
  const lines = markdown.split(/\r?\n/)
  const tables = []
  let fenced = false
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (/^\s*```/.test(line)) {
      fenced = !fenced
      i += 1
      continue
    }
    if (fenced || !line.includes('|')) {
      i += 1
      continue
    }
    if (!isSeparatorRow(lines[i + 1] ?? '')) {
      i += 1
      continue
    }
    const header = splitRow(line)
    const rows = []
    i += 2
    while (i < lines.length && lines[i].includes('|') && !isSeparatorRow(lines[i])) {
      if (/^\s*```/.test(lines[i])) break
      rows.push({ line: lines[i], cells: splitRow(lines[i]) })
      i += 1
    }
    tables.push({ header, rows })
  }
  return tables
}

export function roadmapIds(dependenciesMarkdown) {
  const table = parseTables(dependenciesMarkdown).find((t) =>
    t.header.some((h) => h === 'Bead') && t.header.some((h) => h === 'Key'),
  )
  if (!table) return []
  const ids = []
  for (const { cells } of table.rows) {
    const beadIdx = table.header.indexOf('Bead')
    const cell = cells[beadIdx] ?? ''
    const m = cell.match(/`5pss\.([\d.]+)`/)
    if (m) ids.push(`lowpoly-modler-5pss.${m[1]}`)
  }
  return ids
}

function evidenceRefs(text) {
  return [...new Set(text.match(EVIDENCE_REF_RE) ?? [])]
}

function beadIds(text) {
  return [...new Set(text.match(BEAD_ID_RE) ?? [])]
}

function claimLabel(cell) {
  const trimmed = cell.replace(/[*`]/g, '').trim()
  for (const claim of ALLOWED_CLAIMS) {
    if (trimmed === claim || trimmed.startsWith(`${claim} (`) || trimmed.startsWith(`${claim} —`)) {
      return claim
    }
  }
  return null
}

function resolveEvidencePath(ref, root) {
  // refs in the index are relative to docs/planning/2026-12-24-cinematics/
  return join(root, CINEMATICS_REL, ref)
}

export function checkReleaseIndexAt({ readFile }) {
  const get = (rel) => readFile(rel)
  const issues = []
  const counts = { roadmap: 0, ledger: 0, gates: 0, unavailable: 0, testedRows: 0, evidenceRefs: 0 }

  const deps = get(DEPENDENCIES_REL)
  const index = get(RELEASE_INDEX_REL)
  const evidence75 = get(EVIDENCE_75_REL)
  if (!deps || !index || !evidence75) {
    return {
      ok: false,
      issues: ['Missing dependencies.md, release-evidence-index.md or evidence/7.5.md'],
      counts,
    }
  }

  const ids = roadmapIds(deps)
  counts.roadmap = ids.length
  if (ids.length !== 54) issues.push(`dependencies.md has ${ids.length} roadmap IDs; expected 54`)

  const tables = parseTables(index)
  const ledgerTable = tables.find((t) =>
    t.header.includes('Bead') && t.header.some((h) => h.includes('Evidence')) &&
    t.header.some((h) => h.includes('Scoped claim')),
  )
  if (!ledgerTable) {
    issues.push('Release index is missing the 54-task ledger table')
  } else {
    const beadCol = ledgerTable.header.indexOf('Bead')
    const evCol = ledgerTable.header.findIndex((h) => h.includes('Evidence'))
    const claimCol = ledgerTable.header.findIndex((h) => h.includes('Scoped claim'))
    const seen = new Map()
    for (const row of ledgerTable.rows) {
      const id = (row.cells[beadCol] ?? '').match(BEAD_ID_RE)?.[0]
      if (!id) continue
      if (seen.has(id)) issues.push(`Duplicate ledger row for ${id}`)
      seen.set(id, row)
      const refs = evidenceRefs(row.cells[evCol] ?? '')
      if (refs.length === 0) issues.push(`${id}: ledger row cites no evidence/*.md file`)
      if (!claimLabel(row.cells[claimCol] ?? '')) {
        issues.push(`${id}: scoped claim not in allowed vocabulary: ${row.cells[claimCol] ?? ''}`)
      }
    }
    for (const id of ids) {
      if (!seen.has(id)) issues.push(`Missing ledger row for roadmap ID ${id}`)
    }
    counts.ledger = seen.size
  }

  const gateTable = tables.find((t) => t.header.includes('Gate') && t.header.includes('Verdict'))
  if (!gateTable) {
    issues.push('Release index is missing the I0-I4 gate table')
  } else {
    const gateCol = gateTable.header.indexOf('Gate')
    const verdictCol = gateTable.header.indexOf('Verdict')
    for (const gate of REQUIRED_GATES) {
      const row = gateTable.rows.find((r) => r.cells[gateCol] === `**${gate}**` || r.cells[gateCol] === gate)
      if (!row) {
        issues.push(`Missing gate row ${gate}`)
        continue
      }
      counts.gates += 1
      const refs = evidenceRefs(row.line)
      if (refs.length === 0) issues.push(`Gate ${gate} cites no evidence/*.md file`)
      if (!claimLabel(row.cells[verdictCol] ?? '')) {
        issues.push(`Gate ${gate} verdict not in allowed vocabulary: ${row.cells[verdictCol] ?? ''}`)
      }
    }
  }

  const unavailableTable = tables.find((t) => t.header.some((h) => h.includes('Pending item')))
  if (!unavailableTable) {
    issues.push('Release index is missing the explicit UNAVAILABLE / pending index')
  } else {
    counts.unavailable = unavailableTable.rows.length
    const pendingText = unavailableTable.rows.map((r) => r.line).join('\n')
    for (const token of REQUIRED_UNAVAILABLE) {
      if (!pendingText.includes(token)) issues.push(`UNAVAILABLE index missing ${token}`)
    }
    const statusCol = unavailableTable.header.findIndex((h) => /status/i.test(h))
    for (const row of unavailableTable.rows) {
      const status = statusCol >= 0 ? (row.cells[statusCol] ?? '') : ''
      if (/\bTESTED\b/.test(status)) {
        issues.push(`UNAVAILABLE index row asserts TESTED: ${row.line.slice(0, 120)}`)
      }
      if (evidenceRefs(row.line).length === 0) {
        issues.push(`UNAVAILABLE index row cites no evidence file: ${row.line.slice(0, 120)}`)
      }
    }
  }

  // No TESTED host claim without a real host report behind the cited evidence.
  // Check the verdict/claim cell so that an UNAVAILABLE mention of Unity/Unreal
  // elsewhere in the same row is not mistaken for a host PASS claim.
  const godotPin = '4.7.2.stable.official.ed1daf0bf'
  for (const table of tables) {
    const claimCol = table.header.findIndex((h) => /verdict/i.test(h))
      !== -1
      ? table.header.findIndex((h) => /verdict/i.test(h))
      : table.header.findIndex((h) => /scoped claim/i.test(h)) !== -1
        ? table.header.findIndex((h) => /scoped claim/i.test(h))
        : table.header.findIndex((h) => /status/i.test(h))
    for (const row of table.rows) {
      const claimText = claimCol >= 0 ? (row.cells[claimCol] ?? '') : ''
      if (!/\bTESTED\b/.test(claimText)) continue
      counts.testedRows += 1
      const refs = evidenceRefs(row.line)
      const bodies = refs.map((ref) => ({ ref, text: get(`docs/planning/2026-12-24-cinematics/${ref}`) ?? '' }))
      for (const { ref, text } of bodies) {
        if (!text) issues.push(`TESTED claim cites missing evidence file ${ref}`)
      }
      const bodiesText = bodies.map((b) => b.text).join('\n')
      const mentionsGodot = /\bGodot\b/.test(claimText)
      const mentionsUnity = /\bUnity\b/.test(claimText)
      const mentionsUnreal = /\bUnreal\b/.test(claimText)
      if (mentionsGodot) {
        const godotEvidence = bodies.filter((b) => b.text.includes(godotPin) && /\bTESTED\b/.test(b.text))
        if (godotEvidence.length === 0) {
          issues.push('Godot TESTED claim lacks cited evidence with measured host version pin')
        }
      }
      if (mentionsUnity || mentionsUnreal) {
        // No licensed host import has ever run; no evidence file may assert a host PASS.
        if (!/ranImport:\s*true|hostVerified:\s*true/.test(bodiesText)) {
          issues.push(`TESTED claim for ${mentionsUnity ? 'Unity' : 'Unreal'} lacks measured host import evidence`)
        }
      }
      if (!mentionsGodot && !mentionsUnity && !mentionsUnreal && refs.length > 0) {
        if (!/\b(vitest|passed|cargo test)\b/.test(bodiesText)) {
          issues.push('TESTED headless claim cites evidence without recorded test execution')
        }
      }
    }
  }

  if (!evidence75.includes('lowpoly-modler-5pss.7.5') || !evidence75.includes('release-evidence-index.md')) {
    issues.push('evidence/7.5.md must identify bead lowpoly-modler-5pss.7.5 and the release index')
  }

  // Verify every distinct evidence reference in the index exists on disk.
  const allRefs = evidenceRefs(index)
  counts.evidenceRefs = allRefs.length
  for (const ref of allRefs) {
    if (!get(`docs/planning/2026-12-24-cinematics/${ref}`)) {
      issues.push(`Evidence link does not exist: ${ref}`)
    }
  }

  return { ok: issues.length === 0, issues, counts }
}

export function checkReleaseIndex(root = process.cwd()) {
  const readFile = (rel) => {
    const full = resolve(root, rel)
    return existsSync(full) ? readFileSync(full, 'utf8') : null
  }
  return checkReleaseIndexAt({ readFile })
}

function main() {
  const args = process.argv.slice(2)
  const flagIdx = args.indexOf('--root')
  const root = flagIdx >= 0 && args[flagIdx + 1] ? resolve(args[flagIdx + 1]) : process.cwd()
  const result = checkReleaseIndex(root)
  if (args.includes('--json')) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    if (result.ok) {
      console.log('release evidence index: PASS')
      console.log(
        `counts: ${result.counts.roadmap} roadmap, ${result.counts.ledger} ledger, ` +
        `${result.counts.gates} gates, ${result.counts.unavailable} unavailable items, ` +
        `${result.counts.testedRows} TESTED rows, ${result.counts.evidenceRefs} evidence refs`,
      )
    } else {
      console.log(`release evidence index: FAIL (${result.issues.length} issues)`)
      for (const issue of result.issues) console.log(`  - ${issue}`)
    }
  }
  process.exitCode = result.ok ? 0 : 1
}

const entry = process.argv[1]
if (entry && resolve(entry) === resolve(new URL(import.meta.url).pathname)) main()
