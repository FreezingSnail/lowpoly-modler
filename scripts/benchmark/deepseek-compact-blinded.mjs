#!/usr/bin/env node
/**
 * Blinded deterministic pixel scorer for the DeepSeek compact-build benchmark.
 *
 * The scorer consumes only an unlabeled directory of randomized render folders
 * (`<unit>/<view>.png`) and a rubric extracted without model, arm or build
 * identity. It computes fixed pixel criteria and returns opaque unit scores;
 * the capture script joins unit ids to runs after scoring. No fixture or
 * synthetic data is accepted as a model run here.
 *
 *   node scripts/benchmark/deepseek-compact-blinded.mjs \
 *     --blind-dir <dir> --rubric <rubric.json> [--out <scores.json>]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { decode } from 'fast-png'

export const BLINDED_KINDS = {
  rubric: 'deepseek-compact-blinded-rubric',
  report: 'deepseek-compact-blinded-evaluation',
}
export const BLINDED_VERDICTS = ['pass', 'partial', 'fail']
export const BLINDED_CATEGORIES = [
  'cyan',
  'amber',
  'bluegrey',
  'marking',
  'neutral',
]

const BACKGROUND = [245, 245, 245]
const STABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const HEX64 = /^[0-9a-f]{64}$/

function fail(message) {
  throw new TypeError(message)
}

function assertObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`invalid ${label}`)
  }
  return value
}

function safeText(value, label, { max = 160 } = {}) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    fail(`invalid ${label}`)
  }
  return value
}

function finiteNumber(value, label, { min = -Infinity, max = Infinity } = {}) {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  ) {
    fail(`invalid ${label}`)
  }
  return value
}

export function validateBlindedRubric(raw) {
  const input = assertObject(raw, 'blinded rubric')
  const rubric =
    input.blindedRubric !== undefined ? assertObject(input.blindedRubric, 'blinded rubric') : input
  if (rubric.schemaVersion !== undefined && rubric.schemaVersion !== 1) {
    fail('unsupported blinded rubric schema')
  }
  safeText(rubric.id, 'blinded rubric id', { max: 120 })
  safeText(rubric.note ?? 'fixed rubric', 'blinded rubric note', { max: 400 })
  const requiredViews = rubric.requiredViews
  if (
    !Array.isArray(requiredViews) ||
    requiredViews.length === 0 ||
    requiredViews.some((view) => typeof view !== 'string' || !STABLE_ID.test(view))
  ) {
    fail('invalid blinded rubric views')
  }
  const verdictScores = assertObject(rubric.verdictScores, 'blinded verdict scores')
  for (const verdict of BLINDED_VERDICTS) {
    finiteNumber(verdictScores[verdict], `blinded verdict score ${verdict}`, {
      min: 0,
      max: 1,
    })
  }
  if (!Array.isArray(rubric.criteria) || rubric.criteria.length === 0) {
    fail('invalid blinded rubric criteria')
  }
  const seen = new Set()
  const criteria = rubric.criteria.map((criterion) => {
    assertObject(criterion, 'blinded criterion')
    const id = safeText(criterion.id, 'blinded criterion id', { max: 80 })
    if (seen.has(id)) fail('duplicate blinded criterion')
    seen.add(id)
    safeText(criterion.label, 'blinded criterion label', { max: 120 })
    safeText(criterion.description, 'blinded criterion description', { max: 400 })
    const thresholds = assertObject(criterion.thresholds, 'blinded criterion thresholds')
    return {
      id,
      label: criterion.label,
      description: criterion.description,
      thresholds: { ...thresholds },
    }
  })
  return {
    schemaVersion: 1,
    id: rubric.id,
    note: rubric.note ?? 'fixed rubric',
    verdictScores: {
      pass: verdictScores.pass,
      partial: verdictScores.partial,
      fail: verdictScores.fail,
    },
    requiredViews: [...requiredViews],
    criteria,
  }
}

function isBackground(r, g, b) {
  return (
    Math.abs(r - BACKGROUND[0]) <= 18 &&
    Math.abs(g - BACKGROUND[1]) <= 18 &&
    Math.abs(b - BACKGROUND[2]) <= 18
  )
}

export function classifyRgb(r, g, b) {
  if (isBackground(r, g, b)) return 'background'
  if (
    b >= 65 &&
    r / b <= 0.34 &&
    g >= r + 28 &&
    b - r >= 50 &&
    g - r >= 35
  ) {
    return 'cyan'
  }
  if (r >= 95 && g >= 45 && r - b >= 45 && g - b >= 20 && r >= g + 8) {
    return 'amber'
  }
  if (
    b >= 60 &&
    r >= 80 &&
    b >= g - 6 &&
    g >= r - 4 &&
    b - r >= 8 &&
    b <= 250 &&
    r >= 85
  ) {
    return 'marking'
  }
  if (
    b >= 35 &&
    b - r >= 13 &&
    g - r >= 5 &&
    b - g >= 4 &&
    r <= 165
  ) {
    return 'bluegrey'
  }
  if (Math.abs(r - g) <= 30 && Math.abs(g - b) <= 30) return 'neutral'
  return 'neutral'
}

function analyzeImage(buffer, width, height) {
  const image = decode(new Uint8Array(buffer))
  const channels = image.channels ?? (image.data.length / (image.width * image.height))
  const w = image.width
  const h = image.height
  if (w <= 0 || h <= 0) fail('invalid render dimensions')
  if (channels !== 3 && channels !== 4) fail('unsupported render channels')
  const categories = Object.fromEntries(
    BLINDED_CATEGORIES.map((category) => [category, 0]),
  )
  let nonBackground = 0
  let edgeTouching = 0
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const offset = (y * w + x) * channels
      const r = image.data[offset]
      const g = image.data[offset + 1]
      const b = image.data[offset + 2]
      const category = classifyRgb(r, g, b)
      if (category === 'background') continue
      nonBackground += 1
      categories[category] += 1
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edgeTouching += 1
    }
  }
  return {
    width: w,
    height: h,
    expectedWidth: width,
    expectedHeight: height,
    nonBackgroundPixels: nonBackground,
    coverageFraction: Number((nonBackground / (w * h)).toFixed(6)),
    edgeTouchingPixels: edgeTouching,
    categories,
  }
}

function verdictFor(condition, partialCondition) {
  if (condition) return 'pass'
  if (partialCondition) return 'partial'
  return 'fail'
}

export function scoreViews(rubric, viewStats) {
  const requiredViews = rubric.requiredViews
  const viewEntries = requiredViews.map((view) => {
    const stats = viewStats[view]
    if (!stats || stats.status !== 'measured') {
      return { view, status: 'missing' }
    }
    return { view, status: 'measured', ...stats }
  })
  const measured = viewEntries.filter((entry) => entry.status === 'measured')
  const criteriaById = Object.fromEntries(
    rubric.criteria.map((criterion) => [criterion.id, criterion]),
  )
  const criteria = {}

  const framing = criteriaById['silhouette-framing']
  if (framing) {
    const t = framing.thresholds
    const okViews = measured.filter(
      (entry) =>
        entry.coverageFraction >= t.minCoverageFraction &&
        entry.coverageFraction <= t.maxCoverageFraction &&
        entry.edgeTouchingPixels === 0,
    )
    const presentViews = measured.filter(
      (entry) => entry.nonBackgroundPixels > 0,
    )
    const verdict =
      measured.length === requiredViews.length && okViews.length === requiredViews.length
        ? 'pass'
        : presentViews.length > 0
          ? 'partial'
          : 'fail'
    criteria[framing.id] = {
      verdict,
      observed: {
        measuredViews: measured.length,
        framedViews: okViews.length,
        coverage: Object.fromEntries(
          measured.map((entry) => [entry.view, entry.coverageFraction]),
        ),
        edgeTouchingPixels: Object.fromEntries(
          measured.map((entry) => [entry.view, entry.edgeTouchingPixels]),
        ),
      },
    }
  }

  const paint = criteriaById['paint-and-markings']
  if (paint) {
    const t = paint.thresholds
    const targetViews = ['front', 'three-quarter']
    const panelOk = targetViews.filter(
      (view) =>
        viewStats[view]?.status === 'measured' &&
        viewStats[view].categories.bluegrey >= t.minPanelPixelsPerView,
    )
    const markingOk = targetViews.filter(
      (view) =>
        viewStats[view]?.status === 'measured' &&
        viewStats[view].categories.marking >= t.minMarkingPixelsPerView,
    )
    const verdict =
      panelOk.length === targetViews.length && markingOk.length === targetViews.length
        ? 'pass'
        : panelOk.length > 0 || markingOk.length > 0
          ? 'partial'
          : 'fail'
    criteria[paint.id] = {
      verdict,
      observed: {
        panelViews: panelOk,
        markingViews: markingOk,
        bluegreyPixels: Object.fromEntries(
          targetViews.map((view) => [view, viewStats[view]?.categories?.bluegrey ?? null]),
        ),
        markingPixels: Object.fromEntries(
          targetViews.map((view) => [view, viewStats[view]?.categories?.marking ?? null]),
        ),
      },
    }
  }

  const windowCriterion = criteriaById['window-unoccluded']
  if (windowCriterion) {
    const t = windowCriterion.thresholds
    const targetViews = ['front', 'three-quarter']
    const cyanOk = targetViews.filter(
      (view) =>
        viewStats[view]?.status === 'measured' &&
        viewStats[view].categories.cyan >= t.minCyanPixelsPerView,
    )
    const verdict = verdictFor(
      cyanOk.length === targetViews.length,
      cyanOk.length > 0,
    )
    criteria[windowCriterion.id] = {
      verdict,
      observed: {
        cyanViews: cyanOk,
        cyanPixels: Object.fromEntries(
          targetViews.map((view) => [view, viewStats[view]?.categories?.cyan ?? null]),
        ),
      },
    }
  }

  const completeness = criteriaById['feature-completeness']
  if (completeness) {
    const t = completeness.thresholds
    const totals = Object.fromEntries(
      BLINDED_CATEGORIES.map((category) => [
        category,
        measured.reduce((sum, entry) => sum + entry.categories[category], 0),
      ]),
    )
    const families = BLINDED_CATEGORIES.filter((category) => totals[category] > 0)
    const verdict = verdictFor(
      families.length >= t.minFeatureFamilies,
      families.length >= t.minFeatureFamilies - 1,
    )
    criteria[completeness.id] = {
      verdict,
      observed: {
        featureFamilies: families,
        featureFamilyCount: families.length,
        totals,
      },
    }
  }

  for (const criterion of rubric.criteria) {
    if (!criteria[criterion.id]) {
      criteria[criterion.id] = { verdict: 'fail', observed: {} }
    }
  }
  let total = 0
  for (const criterion of rubric.criteria) {
    total += rubric.verdictScores[criteria[criterion.id].verdict]
  }
  const score = rubric.criteria.length > 0 ? total / rubric.criteria.length : null
  return {
    status:
      measured.length === requiredViews.length
        ? 'scored'
        : measured.length > 0
          ? 'partial'
          : 'unavailable',
    score: measured.length > 0 ? score : null,
    criteria,
    views: viewStats,
  }
}

export function scoreBlindDirectory({ blindDir, rubric }) {
  const validated = validateBlindedRubric(rubric)
  let entries
  try {
    entries = readdirSync(blindDir, { withFileTypes: true })
  } catch {
    throw new Error('could not read blind directory')
  }
  const units = {}
  const unitIds = entries
    .filter((entry) => entry.isDirectory() && STABLE_ID.test(entry.name))
    .map((entry) => entry.name)
    .sort()
  for (const unitId of unitIds) {
    const unitDir = path.join(blindDir, unitId)
    const viewStats = {}
    for (const view of validated.requiredViews) {
      const imagePath = path.join(unitDir, `${view}.png`)
      try {
        if (!statSync(imagePath).isFile()) fail('missing')
        const buffer = readFileSync(imagePath)
        viewStats[view] = analyzeImage(buffer, 512, 512)
        viewStats[view].status = 'measured'
      } catch {
        viewStats[view] = { status: 'missing' }
      }
    }
    units[unitId] = scoreViews(validated, viewStats)
  }
  return {
    schemaVersion: 1,
    kind: BLINDED_KINDS.report,
    blinded: true,
    sawRunIdentity: false,
    sawBuildIdentity: false,
    rubric: {
      id: validated.id,
      criteria: validated.criteria.map((criterion) => criterion.id),
      requiredViews: validated.requiredViews,
    },
    unitCount: unitIds.length,
    units,
  }
}

export function parseArgs(argv) {
  const options = { blindDir: null, rubric: null, out: null, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--blind-dir' || arg === '--rubric' || arg === '--out') {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--blind-dir') options.blindDir = value
      if (arg === '--rubric') options.rubric = value
      if (arg === '--out') options.out = value
      continue
    }
    throw new Error('unknown argument')
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/deepseek-compact-blinded.mjs ' +
  '--blind-dir <dir> --rubric <rubric.json> [--out <scores.json>]'

async function readJsonFile(pathName, failureMessage) {
  let text
  try {
    text = await readFile(pathName, 'utf8')
  } catch {
    throw new Error(failureMessage)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(failureMessage)
  }
}

export async function runMain(argv, io = { stdout: process.stdout }) {
  const options = parseArgs(argv)
  if (options.help) {
    io.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (options.blindDir === null || options.rubric === null) {
    throw new Error('--blind-dir and --rubric are required')
  }
  const rubric = await readJsonFile(options.rubric, 'could not read blinded rubric')
  const report = scoreBlindDirectory({ blindDir: options.blindDir, rubric })
  if (options.out !== null) {
    try {
      await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    } catch {
      throw new Error('could not write blinded scores')
    }
  }
  io.stdout.write(
    `blinded-units: ${report.unitCount}\n` +
      `saw-run-identity: ${report.sawRunIdentity}\n` +
      `saw-build-identity: ${report.sawBuildIdentity}\n`,
  )
  return 0
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) {
  try {
    process.exitCode = await runMain(process.argv.slice(2))
  } catch (error) {
    console.error(
      `error: ${error instanceof Error ? error.message : 'blinded scorer failed'}`,
    )
    process.exitCode = 1
  }
}
