import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vitest'

import {
  createToonMetricsAccumulator,
  demoToonProjection,
  evaluateToonInspectionPage,
  finalizeToonMetrics,
  loadCoreModule,
  mergeToonMetrics,
  recordToonPageMetrics,
} from './context-replay.mjs'
import { loadTokenizer } from './o200k-tokenizer.mjs'
import {
  TOON_KEEP_REASONS,
  decodeProjectedInspection,
  projectInspection,
  structuralEqual,
} from './toon-adapter.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const SYNTHETIC_VOCAB_PATH = fileURLToPath(
  new URL('./fixtures/synthetic-o200k-vocab.tiktoken', import.meta.url),
)
const SYNTHETIC_VOCAB_SHA256 = createHash('sha256')
  .update(readFileSync(SYNTHETIC_VOCAB_PATH))
  .digest('hex')
const HELD_OUT_PATH = resolve(
  REPO_ROOT,
  'example/hadal-garden/Hadal-Garden-Titanium.lowpoly',
)
const CONTROL_PATH = resolve(
  REPO_ROOT,
  'test/desktop/fixtures/example-project.lowpoly',
)

let core
let syntheticTokenizer

beforeAll(async () => {
  core = await loadCoreModule()
  syntheticTokenizer = loadTokenizer({
    vocabPath: SYNTHETIC_VOCAB_PATH,
    expectedSha256: SYNTHETIC_VOCAB_SHA256,
  })
}, 120000)

function syntheticHeldOutCorpus() {
  const revision = 4
  const summaryRows = Array.from({ length: 5 }, (_, index) => ({
    groupId: `held-group-${index}`,
    parentGroupId: index === 0 ? null : `held-group-${index - 1}`,
    partCount: index + 1,
    groupCount: index,
    faceCount: index * 3,
    paintableFaceCount: index * 2,
  }))
  const partRows = Array.from({ length: 6 }, (_, index) => ({
    id: `held-part-${index}`,
    name: `Held out part ${index} — 日本語`,
    parentGroupId: index === 0 ? null : `held-group-${index % 2}`,
  }))
  const transformRows = Array.from({ length: 6 }, (_, index) => ({
    id: `held-part-${index}`,
    name: `Held out transform ${index}`,
    position: { x: index * 0.125, y: index, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
    pivot: { x: 0, y: 0, z: 0 },
  }))
  const faceRows = Array.from({ length: 6 }, (_, index) => ({
    id: `held-face-${index}`,
    partId: `held-part-${index % 3}`,
    baseColor: [index * 10, 255 - index, index, 255],
  }))
  const scope = { groupId: null, partId: null, includeDescendants: false }
  return {
    projectName: 'Synthetic held out',
    partCount: 6,
    groupCount: 5,
    faceCount: 6,
    largestPartFaceCount: 6,
    largestPartIndex: 0,
    recipes: [
      {
        id: 'summary',
        label: 'summary',
        kind: 'summary',
        queries: [
          {
            query: { kind: 'summary' },
            result: {
              kind: 'summary',
              revision,
              projectName: 'Synthetic held out',
              generation: 'held-gen',
              selection: { partCount: 0, groupCount: 5, faceCount: 0 },
              totals: {
                partCount: 6,
                groupCount: 5,
                faceCount: 6,
                paintableFaceCount: 4,
                clipCount: 1,
                materialCount: 2,
              },
              groups: summaryRows,
              nextCursor: null,
            },
          },
        ],
      },
      {
        id: 'parts',
        label: 'parts name/parentGroupId',
        kind: 'parts',
        queries: [
          {
            query: {
              kind: 'parts',
              fields: ['name', 'parentGroupId'],
            },
            result: {
              kind: 'parts',
              revision,
              scope,
              items: partRows,
              nextCursor: { revision, offset: 6 },
            },
          },
        ],
      },
      {
        id: 'transforms',
        label: 'parts transforms',
        kind: 'parts',
        queries: [
          {
            query: {
              kind: 'parts',
              fields: ['name', 'position', 'rotation', 'scale', 'pivot'],
            },
            result: {
              kind: 'parts',
              revision,
              scope,
              items: transformRows,
              nextCursor: null,
            },
          },
        ],
      },
      {
        id: 'colors',
        label: 'faces baseColor',
        kind: 'faces',
        queries: [
          {
            query: { kind: 'faces', fields: ['baseColor'] },
            result: {
              kind: 'faces',
              revision,
              scope,
              items: faceRows,
              nextCursor: { revision, offset: 6 },
            },
          },
        ],
      },
      {
        id: 'single',
        label: 'single part',
        kind: 'parts',
        queries: [
          {
            query: {
              kind: 'parts',
              partId: 'held-part-0',
              fields: ['name', 'parentGroupId'],
            },
            result: {
              kind: 'parts',
              revision,
              scope: {
                groupId: null,
                partId: 'held-part-0',
                includeDescendants: false,
              },
              items: [partRows[0]],
              nextCursor: null,
            },
          },
        ],
      },
    ],
  }
}

function heldOutCorpus() {
  if (existsSync(HELD_OUT_PATH)) {
    return {
      sourceId: 'heldout-titanium',
      fromArchive: true,
      corpus: core.buildProjectReplayCorpus(
        new Uint8Array(readFileSync(HELD_OUT_PATH)),
      ),
    }
  }
  return {
    sourceId: 'heldout-synthetic',
    fromArchive: false,
    corpus: syntheticHeldOutCorpus(),
  }
}

function fieldOptions(query) {
  return Array.isArray(query?.fields) ? { allowedColumns: query.fields } : {}
}

describe('held-out project exact projection', () => {
  it('decodes and inverts every replaced page exactly and leaves kept pages byte-identical', () => {
    const { corpus } = heldOutCorpus()
    let replacedPages = 0
    let keptPages = 0
    let cursorPagesChecked = 0
    let multiPageRecipes = 0
    let singletonChecked = false
    for (const recipe of corpus.recipes) {
      if (recipe.queries.length > 1) multiPageRecipes += 1
      for (let pageIndex = 0; pageIndex < recipe.queries.length; pageIndex += 1) {
        const page = recipe.queries[pageIndex]
        const canonical = page.result
        const originalText = JSON.stringify(canonical)
        const decision = projectInspection(
          recipe.kind,
          canonical,
          originalText,
          fieldOptions(page.query),
        )
        if (decision.action === 'keep') {
          keptPages += 1
          expect(TOON_KEEP_REASONS).toContain(decision.reason)
          const chosen =
            decision.action === 'replace' ? decision.text : originalText
          expect(chosen).toBe(originalText)
          if (recipe.id === 'single') {
            singletonChecked = true
            expect(decision.reason).toBe('too-few-rows')
            expect(canonical.items.length).toBeLessThan(4)
          }
          continue
        }
        replacedPages += 1
        const decoded = decodeProjectedInspection(recipe.kind, decision.text)
        expect(structuralEqual(decoded, canonical)).toBe(true)
        expect(Object.keys(decoded)).toEqual(Object.keys(canonical))
        expect(decoded.kind).toBe(canonical.kind)
        expect(decoded.revision).toBe(canonical.revision)
        expect(decoded.nextCursor).toEqual(canonical.nextCursor)
        if (canonical.nextCursor !== null) {
          expect(Object.keys(decoded.nextCursor)).toEqual(['revision', 'offset'])
          cursorPagesChecked += 1
        }
        if (recipe.kind === 'summary') {
          expect(decoded.projectName).toBe(canonical.projectName)
          expect(decoded.generation).toBe(canonical.generation)
          expect(structuralEqual(decoded.selection, canonical.selection)).toBe(
            true,
          )
          expect(structuralEqual(decoded.totals, canonical.totals)).toBe(true)
          expect(decoded.groups.map((row) => row.groupId)).toEqual(
            canonical.groups.map((row) => row.groupId),
          )
          for (let index = 0; index < canonical.groups.length; index += 1) {
            expect(Object.keys(decoded.groups[index])).toEqual(
              Object.keys(canonical.groups[index]),
            )
            expect(
              structuralEqual(decoded.groups[index], canonical.groups[index]),
            ).toBe(true)
          }
        } else {
          expect(structuralEqual(decoded.scope, canonical.scope)).toBe(true)
          expect(decoded.items.map((row) => row.id)).toEqual(
            canonical.items.map((row) => row.id),
          )
          for (let index = 0; index < canonical.items.length; index += 1) {
            expect(Object.keys(decoded.items[index])).toEqual(
              Object.keys(canonical.items[index]),
            )
            expect(
              structuralEqual(decoded.items[index], canonical.items[index]),
            ).toBe(true)
          }
        }
      }
    }
    expect(replacedPages).toBeGreaterThan(0)
    expect(keptPages).toBeGreaterThan(0)
    expect(singletonChecked).toBe(true)
    expect(cursorPagesChecked).toBeGreaterThan(0)
    if (existsSync(HELD_OUT_PATH)) {
      expect(multiPageRecipes).toBeGreaterThan(0)
    }
  })

  it('meets the guard only when a page has enough rows and savings including the label', () => {
    const corpus =
      existsSync(CONTROL_PATH) && core
        ? core.buildProjectReplayCorpus(
            new Uint8Array(readFileSync(CONTROL_PATH)),
          )
        : syntheticHeldOutCorpus()
    for (const recipe of corpus.recipes) {
      for (const page of recipe.queries) {
        const canonical = page.result
        const originalText = JSON.stringify(canonical)
        const decision = projectInspection(
          recipe.kind,
          canonical,
          originalText,
          fieldOptions(page.query),
        )
        if (decision.action === 'replace') {
          const rows = recipe.kind === 'summary' ? canonical.groups : canonical.items
          expect(rows.length).toBeGreaterThanOrEqual(4)
          expect(decision.inputBytes - decision.outputBytes).toBeGreaterThanOrEqual(64)
          expect(decision.inputBytes - decision.outputBytes).toBeGreaterThanOrEqual(
            0.1 * decision.inputBytes,
          )
          expect(decision.outputBytes).toBe(
            Buffer.byteLength(decision.text, 'utf8'),
          )
        }
      }
    }
  })
})

describe('C1 replay integration metrics', () => {
  function evaluateCorpusMetrics(corpus, tokenizerEngine, tokenizerReason = null) {
    const projectAccumulator = createToonMetricsAccumulator(
      tokenizerEngine,
      tokenizerReason,
    )
    const recipes = {}
    for (const recipe of corpus.recipes) {
      const accumulator = createToonMetricsAccumulator(
        tokenizerEngine,
        tokenizerReason,
      )
      for (let pageIndex = 0; pageIndex < recipe.queries.length; pageIndex += 1) {
        const page = recipe.queries[pageIndex]
        const originalText = JSON.stringify(page.result)
        const projection = evaluateToonInspectionPage({
          kind: recipe.kind,
          canonical: page.result,
          originalText,
          allowedColumns: Array.isArray(page.query?.fields)
            ? page.query.fields
            : undefined,
          tokenizerEngine,
          tokenizerReason,
          sourceId: 'control',
          recipeId: recipe.id,
          pageIndex,
        })
        recordToonPageMetrics(accumulator, projection.record)
        recordToonPageMetrics(projectAccumulator, projection.record)
      }
      recipes[recipe.id] = finalizeToonMetrics(accumulator)
    }
    return {
      recipes,
      project: finalizeToonMetrics(projectAccumulator),
    }
  }

  it('reports per-family bytes, tokens, keep reasons, conversion time and memory', () => {
    const controlBytes = new Uint8Array(readFileSync(CONTROL_PATH))
    const corpus = core.buildProjectReplayCorpus(controlBytes)
    const { recipes, project } = evaluateCorpusMetrics(
      corpus,
      syntheticTokenizer,
    )
    expect(Object.keys(recipes)).toEqual(corpus.recipes.map((recipe) => recipe.id))
    let sumPages = 0
    let sumReplaced = 0
    let sumKept = 0
    let sumJsonTokens = 0
    let sumGuardedTokens = 0
    for (const recipe of corpus.recipes) {
      const metrics = recipes[recipe.id]
      sumPages += metrics.pages
      sumReplaced += metrics.replacedPages
      sumKept += metrics.keptPages
      expect(metrics.pages).toBe(recipe.queries.length)
      expect(metrics.replacedPages + metrics.keptPages).toBe(metrics.pages)
      expect(metrics.rows).toBeGreaterThan(0)
      expect(metrics.bytes.json).toBeGreaterThan(0)
      expect(metrics.bytes.guarded).toBeLessThanOrEqual(metrics.bytes.json)
      expect(metrics.bytes.saved).toBe(
        metrics.bytes.json - metrics.bytes.guarded,
      )
      expect(metrics.bytes.savedFraction).toBeGreaterThanOrEqual(0)
      expect(metrics.tokens.json.status).toBe('measured')
      expect(metrics.tokens.guarded.status).toBe('measured')
      expect(metrics.tokens.json.count).toBeGreaterThan(0)
      expect(metrics.tokens.guarded.count).toBeGreaterThan(0)
      expect(metrics.tokens.saved.count).toBe(
        metrics.tokens.json.count - metrics.tokens.guarded.count,
      )
      sumJsonTokens += metrics.tokens.json.count
      sumGuardedTokens += metrics.tokens.guarded.count
      expect(metrics.conversion.pagesMeasured).toBe(metrics.pages)
      expect(metrics.conversion.totalMs).toBeGreaterThanOrEqual(0)
      expect(metrics.conversion.maxPageMs).toBeGreaterThanOrEqual(0)
      expect(metrics.conversion.meanMs).toBeGreaterThanOrEqual(0)
      expect(metrics.conversion.memory.heapStartBytes).toBeGreaterThan(0)
      expect(metrics.conversion.memory.heapEndBytes).toBeGreaterThan(0)
      expect(metrics.conversion.memory.rssStartBytes).toBeGreaterThan(0)
      expect(metrics.conversion.memory.rssEndBytes).toBeGreaterThan(0)
      expect(metrics.conversion.memory.peakRssBytes).toBeGreaterThan(0)
      expect(metrics.conversion.memory.peakHeapUsedBytes).toBeGreaterThan(0)
      expect(metrics.worstRegressions.status).toBe('measured')
      expect(metrics.worstRegressions.pagesWithIncrease).toBeGreaterThanOrEqual(0)
      for (const reason of Object.keys(metrics.keepReasons)) {
        expect(TOON_KEEP_REASONS).toContain(reason)
      }
    }
    expect(recipes.summary.keepReasons).toEqual({ 'too-few-rows': 1 })
    expect(recipes.single.keepReasons).toEqual({ 'too-few-rows': 1 })
    expect(recipes.transforms.replacedPages).toBeGreaterThan(0)
    expect(recipes.colors.replacedPages).toBeGreaterThan(0)
    expect(project.pages).toBe(sumPages)
    expect(project.replacedPages).toBe(sumReplaced)
    expect(project.keptPages).toBe(sumKept)
    expect(project.tokens.json.count).toBe(sumJsonTokens)
    expect(project.tokens.guarded.count).toBe(sumGuardedTokens)
    expect(project.bytes.saved).toBe(project.bytes.json - project.bytes.guarded)
    expect(project.conversion.pagesMeasured).toBe(sumPages)
    const serialized = JSON.stringify({ recipes, project })
    expect(serialized).not.toContain('HingeBase')
    expect(serialized).not.toContain('part-box-b3d25cde')
    expect(serialized).not.toContain('"text":')
  })

  it('reports worst token regressions per family even when bytes shrink', () => {
    const canonical = core.buildProjectReplayCorpus(
      new Uint8Array(readFileSync(CONTROL_PATH)),
    ).recipes.find((recipe) => recipe.id === 'transforms').queries[0].result
    const originalText = JSON.stringify(canonical)
    const regressionTokenizer = {
      count(text) {
        return text.startsWith('TOON 4.4') ? 40 : 31
      },
    }
    const projection = evaluateToonInspectionPage({
      kind: 'parts',
      canonical,
      originalText,
      allowedColumns: ['name', 'position', 'rotation', 'scale', 'pivot'],
      tokenizerEngine: regressionTokenizer,
      sourceId: 'control',
      recipeId: 'transforms',
      pageIndex: 0,
    })
    expect(projection.decision.action).toBe('replace')
    expect(projection.record.tokenDelta).toBe(9)
    const accumulator = createToonMetricsAccumulator(
      regressionTokenizer,
      null,
    )
    recordToonPageMetrics(accumulator, projection.record)
    const metrics = finalizeToonMetrics(accumulator)
    expect(metrics.bytes.saved).toBeGreaterThan(0)
    expect(metrics.tokens).toEqual({
      json: { status: 'measured', count: 31, reason: null },
      guarded: { status: 'measured', count: 40, reason: null },
      saved: { status: 'measured', count: -9, reason: null },
    })
    expect(metrics.worstRegressions).toEqual({
      status: 'measured',
      reason: null,
      pagesWithIncrease: 1,
      maxIncrease: 9,
      top: [
        {
          sourceId: 'control',
          recipeId: 'transforms',
          kind: 'parts',
          pageIndex: 0,
          jsonTokens: 31,
          guardedTokens: 40,
          delta: 9,
        },
      ],
    })
    const merged = mergeToonMetrics([metrics, { ...metrics }])
    expect(merged.worstRegressions.pagesWithIncrease).toBe(2)
    expect(merged.worstRegressions.maxIncrease).toBe(9)
    expect(merged.worstRegressions.top).toHaveLength(2)
    expect(merged.tokens.saved.count).toBe(-18)
  })

  it('reports token fields as unavailable when no pinned tokenizer is supplied', () => {
    const corpus = core.buildProjectReplayCorpus(
      new Uint8Array(readFileSync(CONTROL_PATH)),
    )
    const { recipes, project } = evaluateCorpusMetrics(
      corpus,
      null,
      'missing-prereq',
    )
    expect(recipes.transforms.tokens.json).toEqual({
      status: 'unavailable',
      count: null,
      reason: 'missing-prereq',
    })
    expect(recipes.transforms.worstRegressions).toEqual({
      status: 'unavailable',
      reason: 'missing-prereq',
      pagesWithIncrease: null,
      maxIncrease: null,
      top: [],
    })
    expect(project.tokens.guarded).toEqual({
      status: 'unavailable',
      count: null,
      reason: 'missing-prereq',
    })
    expect(recipes.transforms.conversion.totalMs).toBeGreaterThanOrEqual(0)
  })
})

describe('C5 demo and CLI support', () => {
  it('replays summary, transforms, colors and a singleton with exact reconstruction and decode fallback', async () => {
    const demo = await demoToonProjection({
      core,
      tokenizer: syntheticTokenizer,
    })
    expect(demo).toMatchObject({
      schemaVersion: 1,
      demo: 'toon-projection',
      codec: {
        package: '@toon-format/toon',
        version: '4.4.0',
        specVersion: '4.4',
      },
      labels: {
        plain: 'TOON 4.4',
        color: 'TOON 4.4 (baseColor fields r,g,b,a in RGBA order)',
      },
    })
    expect(Object.keys(demo.recipes)).toEqual([
      'summary',
      'transforms',
      'colors',
      'single',
    ])
    expect(demo.recipes.summary.replacedPages).toBeGreaterThan(0)
    expect(demo.recipes.transforms.replacedPages).toBeGreaterThan(0)
    expect(demo.recipes.colors.replacedPages).toBeGreaterThan(0)
    expect(demo.recipes.single.keptPages).toBe(1)
    expect(demo.recipes.single.keepReasons).toEqual({ 'too-few-rows': 1 })
    for (const recipe of Object.values(demo.recipes)) {
      expect(recipe.reconstructionMismatches).toBe(0)
      expect(recipe.exactReplacements).toBe(recipe.replacedPages)
      expect(recipe.tokens.json.status).toBe('measured')
      expect(recipe.conversion.pagesMeasured).toBe(recipe.pages)
      expect(recipe.conversion.memory.peakRssBytes).toBeGreaterThan(0)
    }
    expect(demo.totals.replacedPages).toBeGreaterThan(0)
    expect(demo.totals.exactReplacements).toBe(demo.totals.replacedPages)
    expect(demo.totals.reconstructionMismatches).toBe(0)
    expect(demo.totals.inputBytes).toBeGreaterThan(demo.totals.outputBytes)
    expect(demo.decodeFailure).toMatchObject({
      simulatedFailure: 'decode-failed',
      corruptLabeledTextRejected: true,
      decisionAction: 'keep',
      keepReason: 'decode-failed',
      unchangedJsonByteIdentical: true,
    })
    expect(demo.decodeFailure.originalJsonBytes).toBe(
      demo.decodeFailure.outputBytes,
    )
    const serialized = JSON.stringify(demo)
    expect(serialized).not.toContain('pressure-hull')
    expect(serialized).not.toContain('HingeBase')
    expect(serialized).not.toContain('Untitled project')
    expect(serialized).not.toContain('example/')
    expect(serialized).not.toContain('/Users/')
    expect(serialized).not.toContain('"baseColor":[')
  })

  it('advertises the offline TOON demo in CLI help', async () => {
    const { runCli } = await import('./context-replay.mjs')
    const help = await runCli(['--help'])
    expect(help.usage.join('\n')).toContain('--toon-demo')
  })
})
