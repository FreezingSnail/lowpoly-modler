/**
 * Validation for the D8 engine support matrix and delivery guide.
 *
 * Checks that every engine/feature/portable row cites existing evidence files
 * and version pins found in those files, that feature results use the D1
 * vocabulary, that every advertised target is pinned, and that no TESTED row
 * lacks a real host report while UNAVAILABLE rows keep honest host evidence.
 *
 * Usage: node scripts/delivery-check/check-support-matrix.mjs [--root <dir>] [--json]
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SUPPORT_MATRIX_REL =
  'docs/planning/2026-12-24-cinematics/delivery-support-matrix.md'
export const EVIDENCE_68_REL =
  'docs/planning/2026-12-24-cinematics/evidence/6.8.md'
export const ALLOWED_RESULTS = new Set(['exact', 'baked', 'sidecar', 'omitted', 'error'])
export const ALLOWED_STATUSES = new Set(['TESTED', 'UNAVAILABLE'])
export const ADAPTER_REL = 'scripts/godot-roundtrip/cinematic-adapter.mjs'
export const LANDED_DESTINATIONS = [
  'cinematic-manifest.json',
  'cinematic/runtime-bake.json',
  'cinematic/camera-cuts.json',
  'cinematic/lighting.json',
  'cinematic/atmosphere.json',
  'prefabs/prefab-families.json',
  'prefabs/<familyId>.json',
  'models/model.glb',
]
export const ADAPTER_STAGE_FILES = [
  'cinematic/manifest.json',
  'cinematic/runtime-bake.json',
  'cinematic/shot-camera-light.json',
  'cinematic/prefab-family.json',
  'fixture.glb',
]

const EVIDENCE_REF_RE = /evidence\/[A-Za-z0-9._-]+\.md/g
const SOURCE_REF_RE = /(?:src|scripts)\/[A-Za-z0-9._/-]*[A-Za-z0-9._-]|package(?:-lock)?\.json/g
const BACKTICK_RE = /`([^`]+)`/g

/** Split a GFM table row into cells, trimming outer pipes. */
export function splitRow(line) {
  const trimmed = line.trim()
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed
  const withoutTail = inner.endsWith('|') ? inner.slice(0, -1) : inner
  return withoutTail.split('|').map((cell) => cell.trim())
}

function isSeparatorRow(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)
}

/** Parse GFM tables outside fenced code blocks. */
export function parseMatrixTables(markdown) {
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
    const next = lines[i + 1] ?? ''
    if (!isSeparatorRow(next)) {
      i += 1
      continue
    }
    const header = splitRow(line)
    i += 2
    const rows = []
    while (i < lines.length && lines[i].includes('|') && !/^\s*```/.test(lines[i])) {
      rows.push({ line: i + 1, cells: splitRow(lines[i]) })
      i += 1
    }
    tables.push({ line: i - rows.length - 1, header, rows })
  }
  return tables
}

function cellOf(row, table, name) {
  const index = table.header.indexOf(name)
  if (index < 0) return ''
  return row.cells[index] ?? ''
}

function refsIn(cell) {
  const refs = new Set()
  for (const match of cell.matchAll(EVIDENCE_REF_RE)) refs.add(match[0])
  for (const match of cell.matchAll(SOURCE_REF_RE)) {
    const candidate = match[0].replace(/[.,;:)]+$/, '')
    if (candidate === 'package.json' || /\.(?:ts|mjs|py|md)$/.test(candidate)) refs.add(candidate)
  }
  if (cell.includes('package.json') && !refs.has('package.json')) refs.add('package.json')
  if (cell.includes('package-lock.json') && !refs.has('package-lock.json')) refs.add('package-lock.json')
  return [...refs].sort()
}

function pathsIn(cell) {
  return [...cell.matchAll(BACKTICK_RE)]
    .map((m) => m[1].trim())
    .filter((token) => /^(?:cinematic\/|cinematic-manifest\.json$|prefabs\/|models\/|fixture\.glb$)/.test(token))
}

function pinsIn(cell) {
  const pins = []
  for (const match of cell.matchAll(BACKTICK_RE)) {
    const token = match[1].trim()
    if (!token || token === 'null' || token === 'none') continue
    if (/^(?:evidence|src|scripts)\//.test(token) || token === 'package.json') continue
    if (!pins.includes(token)) pins.push(token)
  }
  return pins
}

const REQUIRED_FEATURE_TOPICS = [
  ['named clips', /named clips/i],
  ['rigid TRS animation', /rigid trs animation/i],
  ['camera cuts', /camera cuts/i],
  ['camera lens', /camera lens/i],
  ['punctual lights', /punctual lights/i],
  ['area lights', /area lights/i],
  ['emissive / opacity', /emissive \/ opacity/i],
  ['fog / dither / glow', /fog \/ dither \/ glow/i],
  ['prefab LOD', /prefab lod/i],
  ['events / markers', /events \/ markers/i],
]

/**
 * Verify the documented translation from landed D1–D4 package destinations to
 * the exact stage file list loaded by `godot-cinematic-adapter@1`, cross-checked
 * against the adapter source so a stale mapping fails closed.
 */
export function checkStageMapping(markdown, options = {}) {
  const readFile = options.readFile
  const errors = []
  const tables = parseMatrixTables(markdown)
  const table = tables.find((t) =>
    ['Landed destination', 'Adapter stage file', 'Translation']
      .every((h) => t.header.includes(h)))
  if (!table) {
    return { ok: false, errors: ['missing landed-package → adapter stage mapping table'], rows: 0, landed: [], stage: [] }
  }
  const landed = new Set()
  const stage = new Set()
  for (const row of table.rows) {
    for (const path of pathsIn(cellOf(row, table, 'Landed destination'))) landed.add(path)
    for (const path of pathsIn(cellOf(row, table, 'Adapter stage file'))) stage.add(path)
    if (!cellOf(row, table, 'Translation').trim()) {
      errors.push(`stage mapping row "${cellOf(row, table, 'Adapter stage file')}" lacks translation detail`)
    }
  }
  for (const path of LANDED_DESTINATIONS) {
    if (!landed.has(path)) errors.push(`stage mapping missing landed destination ${path}`)
  }
  for (const path of landed) {
    if (!LANDED_DESTINATIONS.includes(path)) errors.push(`stage mapping has stale landed destination ${path}`)
  }
  for (const path of ADAPTER_STAGE_FILES) {
    if (!stage.has(path)) errors.push(`stage mapping missing adapter stage file ${path}`)
  }
  for (const path of stage) {
    if (!ADAPTER_STAGE_FILES.includes(path)) errors.push(`stage mapping has stale adapter stage file ${path}`)
  }

  const adapter = typeof readFile === 'function' ? readFile(ADAPTER_REL) : null
  if (adapter === null) {
    errors.push(`missing adapter source ${ADAPTER_REL}`)
    return { ok: false, errors, rows: table.rows.length, landed: [...landed], stage: [...stage] }
  }
  const start = adapter.indexOf('static func load_sidecars')
  const end = adapter.indexOf('static func output_fps', start)
  const loadBody = adapter.slice(start, end > start ? end : undefined)
  const loadedSidecars = [...loadBody.matchAll(/"res:\/\/(cinematic\/[A-Za-z0-9._-]+\.json)"/g)]
    .map((m) => m[1])
    .sort()
  const documentedSidecars = ADAPTER_STAGE_FILES.filter((p) => p.endsWith('.json')).sort()
  if (JSON.stringify(loadedSidecars) !== JSON.stringify(documentedSidecars)) {
    errors.push(`adapter load_sidecars expects [${loadedSidecars.join(', ')}], guide documents [${documentedSidecars.join(', ')}]`)
  }
  if (!adapter.includes("join(stage, 'fixture.glb')") || !adapter.includes('"res://fixture.glb"')) {
    errors.push('adapter fixture.glb stage/load contract changed; update stage mapping')
  }
  const cliBody = adapter.slice(adapter.indexOf('const entry = process.argv[1]'))
  if (!cliBody.includes("'--godot'") || !cliBody.includes("'--out'") ||
      !cliBody.includes("'--keep'") || !cliBody.includes("'--help'")) {
    errors.push('adapter CLI flags changed; update documented invocation')
  }
  if (cliBody.includes('--fixture')) {
    errors.push('adapter CLI gained --fixture; update the no---fixture boundary statement')
  }
  if (!/no `--fixture` option/.test(markdown)) {
    errors.push('guide must state explicitly that the adapter CLI has no --fixture option')
  }
  if (!/buildSyntheticFixture/.test(markdown) || !/runCinematicAdapter/.test(markdown)) {
    errors.push('guide must state synthetic-fixture CLI reproduction and programmatic stage injection')
  }
  return { ok: errors.length === 0, errors, rows: table.rows.length, landed: [...landed], stage: [...stage] }
}

/**
 * Pure matrix checker. `readFile(rel)` returns file text or null when absent.
 * Returns `{ ok, errors, warnings, counts, claims }`.
 */
export function checkSupportMatrix(markdown, options = {}) {
  const readFile = options.readFile
  if (typeof readFile !== 'function') {
    throw new TypeError('checkSupportMatrix requires options.readFile')
  }
  const cache = new Map()
  const contentOf = (rel) => {
    if (!cache.has(rel)) cache.set(rel, readFile(rel))
    return cache.get(rel)
  }

  const errors = []
  const warnings = []
  const stage = checkStageMapping(markdown, { readFile })
  errors.push(...stage.errors)
  const tables = parseMatrixTables(markdown)
  const engineTable = tables.find((t) =>
    ['Target', 'Status', 'Version pins', 'Evidence'].every((h) => t.header.includes(h)))
  const portableTable = tables.find((t) =>
    ['Evidence kind', 'Version pins', 'Evidence'].every((h) => t.header.includes(h)))
  const featureTable = tables.find((t) =>
    ['Feature', 'Profile', 'Result', 'Loss / reconstruction', 'Evidence', 'Version pins']
      .every((h) => t.header.includes(h)))

  if (!engineTable) errors.push('missing per-target engine support table')
  if (!portableTable) errors.push('missing portable / contract-only evidence table')
  if (!featureTable) errors.push('missing feature matrix table')

  const claims = { engine: [], portable: [], feature: [], stageMapping: { landed: stage.landed, stage: stage.stage } }
  const counts = { engineRows: 0, portableRows: 0, featureRows: 0, stageMappingRows: stage.rows, evidenceRefs: 0, versionPins: 0 }

  // Every evidence/*.md path mentioned outside example code blocks must exist.
  const prose = markdown.replace(/```[\s\S]*?```/g, '')
  const allEvidenceRefs = new Set(prose.match(EVIDENCE_REF_RE) ?? [])
  for (const ref of [...allEvidenceRefs].sort()) {
    if (contentOf(ref) === null) errors.push(`missing evidence file referenced in guide: ${ref}`)
    counts.evidenceRefs += 1
  }
  if (contentOf(EVIDENCE_68_REL) === null) {
    errors.push(`missing consolidated D8 evidence report: ${EVIDENCE_68_REL}`)
  }

  const validateRow = (table, row, kind, label) => {
    const refs = refsIn(cellOf(row, table, 'Evidence'))
    const pins = pinsIn(cellOf(row, table, 'Version pins'))
    if (refs.length === 0) errors.push(`${kind} row "${label}" cites no evidence file`)
    const contents = []
    for (const ref of refs) {
      const text = contentOf(ref)
      if (text === null) {
        errors.push(`${kind} row "${label}" cites missing file ${ref}`)
      } else {
        contents.push(text)
      }
    }
    if (pins.length === 0) errors.push(`${kind} row "${label}" cites no version pin`)
    const corpus = contents.join('\n')
    for (const pin of pins) {
      if (!corpus.includes(pin)) {
        errors.push(`${kind} row "${label}" version pin "${pin}" not found in cited files [${refs.join(', ')}]`)
      }
      counts.versionPins += 1
    }
    return { refs, pins, corpus }
  }

  if (engineTable) {
    for (const row of engineTable.rows) {
      const target = cellOf(row, engineTable, 'Target')
      const status = cellOf(row, engineTable, 'Status').replace(/`/g, '').trim()
      counts.engineRows += 1
      claims.engine.push({ target, status })
      const { refs, pins, corpus } = validateRow(engineTable, row, 'engine', target)
      if (!ALLOWED_STATUSES.has(status)) {
        errors.push(`engine row "${target}" has invalid status "${status}"`)
      }
      if (status === 'TESTED') {
        if (!refs.includes('evidence/6.5.md')) {
          errors.push(`TESTED row "${target}" lacks Godot host report evidence/6.5.md`)
        }
        if (corpus && !corpus.includes('TESTED')) {
          errors.push(`TESTED row "${target}" host report does not record TESTED`)
        }
        if (!pins.includes('godot-cinematic-adapter@1')) {
          errors.push(`TESTED row "${target}" lacks adapter version pin godot-cinematic-adapter@1`)
        }
      } else if (status === 'UNAVAILABLE') {
        const hostReports = refs.filter((r) => r === 'evidence/6.6.md' || r === 'evidence/6.7.md')
        if (hostReports.length === 0) {
          errors.push(`UNAVAILABLE row "${target}" lacks a target probe report (evidence/6.6.md or evidence/6.7.md)`)
        }
        for (const report of hostReports) {
          const text = contentOf(report)
          if (text !== null && !text.includes('UNAVAILABLE')) {
            errors.push(`UNAVAILABLE row "${target}" cites ${report} without an UNAVAILABLE verdict`)
          }
        }
      }
    }
    const testedTargets = claims.engine.filter((c) => c.status === 'TESTED').map((c) => c.target)
    if (testedTargets.length !== 1 || !/Godot/i.test(testedTargets[0])) {
      errors.push(`expected exactly one TESTED target (Godot 4.7.2), found ${JSON.stringify(testedTargets)}`)
    }
  }

  if (portableTable) {
    for (const row of portableTable.rows) {
      const kind = cellOf(row, portableTable, 'Evidence kind')
      counts.portableRows += 1
      claims.portable.push({ kind })
      validateRow(portableTable, row, 'portable', kind)
    }
  }

  if (featureTable) {
    const featureText = featureTable.rows
      .map((row) => cellOf(row, featureTable, 'Feature'))
      .join('\n')
    for (const [topic, pattern] of REQUIRED_FEATURE_TOPICS) {
      if (!pattern.test(featureText)) errors.push(`feature matrix missing required topic: ${topic}`)
    }
    for (const row of featureTable.rows) {
      const feature = cellOf(row, featureTable, 'Feature')
      const profile = cellOf(row, featureTable, 'Profile')
      const result = cellOf(row, featureTable, 'Result').replace(/`/g, '').trim().toLowerCase()
      const label = `${feature} / ${profile}`
      counts.featureRows += 1
      claims.feature.push({ feature, profile, result })
      validateRow(featureTable, row, 'feature', label)
      if (!ALLOWED_RESULTS.has(result)) {
        errors.push(`feature row "${label}" has invalid result "${result}"`)
      }
    }
  }

  if (!/explicitly unavailable tests/i.test(markdown)) {
    warnings.push('guide lacks an explicit unavailable-tests section')
  }
  if (!/probe protocol|four-second retime|\+4 s/i.test(markdown)) {
    warnings.push('guide does not reference the delivery.md probe protocol / 4s retime')
  }

  return { ok: errors.length === 0, errors, warnings, counts, claims }
}

export function checkSupportMatrixAt(root = process.cwd()) {
  const absRoot = resolve(root)
  const docDir = dirname(join(absRoot, SUPPORT_MATRIX_REL))
  const load = (rel) => {
    for (const path of [join(absRoot, rel), join(docDir, rel)]) {
      if (existsSync(path)) {
        try {
          return readFileSync(path, 'utf8')
        } catch {
          return null
        }
      }
    }
    return null
  }
  const markdown = load(SUPPORT_MATRIX_REL)
  const readFile = load
  if (markdown === null) {
    return {
      ok: false,
      errors: [`missing support matrix document: ${SUPPORT_MATRIX_REL}`],
      warnings: [],
      counts: { engineRows: 0, portableRows: 0, featureRows: 0, stageMappingRows: 0, evidenceRefs: 0, versionPins: 0 },
      claims: { engine: [], portable: [], feature: [], stageMapping: { landed: [], stage: [] } },
    }
  }
  return checkSupportMatrix(markdown, { readFile })
}

const entry = process.argv[1] ? resolve(process.argv[1]) : null
if (entry && entry === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  let root = process.cwd()
  let asJson = false
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') root = argv[++i] ?? root
    else if (argv[i] === '--json') asJson = true
    else {
      console.error(`error: unknown argument "${argv[i]}"`)
      process.exit(2)
    }
  }
  const report = checkSupportMatrixAt(root)
  if (asJson) {
    console.log(JSON.stringify(report, null, 2) + '\n')
  } else {
    console.log(`support matrix: ${report.ok ? 'PASS' : 'FAIL'}`)
    console.log(`claims: ${report.counts.engineRows} engine, ${report.counts.portableRows} portable, ${report.counts.featureRows} feature, ${report.counts.stageMappingRows} stage-mapping rows; ${report.counts.evidenceRefs} evidence refs, ${report.counts.versionPins} version pins`)
    for (const error of report.errors) console.log(`  ERROR: ${error}`)
    for (const warning of report.warnings) console.log(`  WARN: ${warning}`)
  }
  process.exit(report.ok ? 0 : 1)
}
