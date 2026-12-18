import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vitest'

import {
  ReplayError,
  RUNNER_VERSION,
  buildFaceProjectionDrill,
  canonicalJson,
  demoFixtureHashRejection,
  diffJsonValues,
  loadBaseline,
  loadCoreModule,
  runReplayCorpus,
  sha256Hex,
  validateInitializeResponse,
  validateToolListResponse,
  verifyHelperBinaryBytes,
  verifySourceArchiveBytes,
  verifyTransportFixtureDigest,
} from './context-replay.mjs'
import {
  O200K_VOCAB_ENV,
  TokenizerUnavailableError,
  loadTokenizer,
  loadTokenizerFromEnv,
  unavailableTokenizerReport,
} from './o200k-tokenizer.mjs'

const SYNTHETIC_VOCAB_PATH = fileURLToPath(
  new URL('./fixtures/synthetic-o200k-vocab.tiktoken', import.meta.url),
)
const SYNTHETIC_VOCAB_BYTES = readFileSync(SYNTHETIC_VOCAB_PATH)
const SYNTHETIC_VOCAB_SHA256 = createHash('sha256')
  .update(SYNTHETIC_VOCAB_BYTES)
  .digest('hex')

const baseline = loadBaseline()

function loadSyntheticTokenizer() {
  return loadTokenizer({
    vocabPath: SYNTHETIC_VOCAB_PATH,
    expectedSha256: SYNTHETIC_VOCAB_SHA256,
  })
}

describe('offline o200k tokenizer', () => {
  it('loads a verified tiktoken-format vocabulary and applies segmentation/BPE rules deterministically', () => {
    const tokenizer = loadSyntheticTokenizer()
    expect(tokenizer.report()).toMatchObject({
      name: 'o200k_base',
      version: 'o200k-bpe-v1',
      status: 'measured',
      reason: null,
      vocabFormat: 'tiktoken-text',
      vocabSha256: SYNTHETIC_VOCAB_SHA256,
      vocabTokenCount: 259,
    })
    expect(tokenizer.encode('hell')).toEqual([256, 257])
    expect(tokenizer.decode([256, 257])).toBe('hell')
    expect(tokenizer.count('hello')).toBe(3)
    expect(tokenizer.decode(tokenizer.encode('hello'))).toBe('hello')
    expect(tokenizer.encode(' world')).toEqual([258])
    expect(tokenizer.count('12345')).toBe(5)
    expect(tokenizer.decode(tokenizer.encode('12345'))).toBe('12345')
    expect(tokenizer.decode(tokenizer.encode(''))).toBe('')
    expect(tokenizer.count('')).toBe(0)
    // Deterministic repeated encode.
    expect(tokenizer.encode('hello world')).toEqual(
      tokenizer.encode('hello world'),
    )
  })

  it('verifies the vocabulary SHA-256 and reports explicit unavailable prerequisites', () => {
    expect(() =>
      loadTokenizer({
        vocabPath: SYNTHETIC_VOCAB_PATH,
        expectedSha256: '0'.repeat(64),
      }),
    ).toThrowError(TokenizerUnavailableError)
    try {
      loadTokenizer({
        vocabPath: SYNTHETIC_VOCAB_PATH,
        expectedSha256: '0'.repeat(64),
      })
    } catch (error) {
      expect(error.code).toBe('vocab-sha256-mismatch')
      const report = unavailableTokenizerReport(error)
      expect(report).toMatchObject({
        name: 'o200k_base',
        version: 'o200k-bpe-v1',
        status: 'unavailable',
        reason: 'vocab-sha256-mismatch',
        vocabSha256: SYNTHETIC_VOCAB_SHA256,
      })
    }
    expect(() => loadTokenizerFromEnv({})).toThrowError(
      TokenizerUnavailableError,
    )
    try {
      loadTokenizerFromEnv({})
    } catch (error) {
      expect(error.code).toBe('missing-prereq')
      const report = unavailableTokenizerReport(error)
      expect(report.status).toBe('unavailable')
      expect(report.reason).toBe('missing-prereq')
      expect(report.vocabSha256).toBeNull()
      expect(report.name).toBe('o200k_base')
    }
    expect(() =>
      loadTokenizerFromEnv({ [O200K_VOCAB_ENV]: '/no/such/vocab.file' }),
    ).toThrowError(TokenizerUnavailableError)
  })
})

describe('context replay corpus', () => {
  let report

  beforeAll(async () => {
    // Exercise the explicit unavailable tokenizer path with no host env, so
    // tests never depend on any private vocabulary path.
    report = await runReplayCorpus({ env: {} })
  }, 120000)

  it('regenerates the 60-page, 2,445-row baseline through real modler-mcp stdio fixtures', () => {
    expect(report.schemaVersion).toBe(1)
    expect(report.runnerVersion).toBe(RUNNER_VERSION)
    expect(report.protocol).toEqual({
      version: '2025-11-25',
      catalogProfile: 'compact',
      fixtureTransportEnv: 'MODLER_MCP_FIXTURE_TRANSPORT',
    })
    expect(report.observations.corpus.projectIds).toEqual([
      'garden',
      'colony',
      'abyss',
    ])
    expect(report.observations.corpus.pages).toBe(60)
    expect(report.observations.corpus.rows).toBe(2445)
    expect(report.comparison.pagesMatch).toBe(true)
    expect(report.comparison.rowsMatch).toBe(true)
    expect(report.observations.corpus.textBytes).toBeGreaterThan(0)
    expect(report.observations.corpus.structuredBytes).toBe(
      report.observations.corpus.textBytes,
    )
    expect(report.observations.corpus.envelopeBytes).toBeGreaterThan(
      report.observations.corpus.textBytes,
    )
    for (const [recipeId, reference] of Object.entries(
      baseline.historical.byQuery,
    )) {
      const observed = report.observations.corpus.byQuery[recipeId]
      expect(observed.pages).toBe(reference.pages)
      expect(observed.rows).toBe(reference.rows)
      expect(report.comparison.byQuery[recipeId].pagesMatch).toBe(true)
      expect(report.comparison.byQuery[recipeId].rowsMatch).toBe(true)
    }
    for (const [sourceId, reference] of Object.entries(
      baseline.historical.byProject,
    )) {
      const observed = report.observations.corpus.byProject[sourceId]
      expect(observed.pages).toBe(reference.pages)
      expect(observed.rows).toBe(reference.rows)
      expect(report.comparison.byProject[sourceId].pagesMatch).toBe(true)
      expect(report.comparison.byProject[sourceId].rowsMatch).toBe(true)
    }
  })

  it('proves source, binary, initialize and catalog identities independently', () => {
    for (const sourceId of ['garden', 'colony', 'abyss', 'control']) {
      expect(report.sources[sourceId].sourceSha256).toBe(
        baseline.sources[sourceId].sha256,
      )
      expect(report.sources[sourceId].sourceBytes).toBe(
        baseline.sources[sourceId].bytes,
      )
    }
    expect(report.helper.binarySha256).toBe(baseline.helper.sha256)
    expect(report.helper.binaryBytes).toBe(baseline.helper.bytes)
    expect(report.helper.verifiedRuns).toBe(4)
    expect(report.helper.initialize).toMatchObject({
      protocolVersion: baseline.protocolVersion,
      serverInfo: baseline.helper.server,
      buildIdentity: baseline.helper.identity,
    })
    expect(report.helper.initialize.instructionsBytes).toBeGreaterThan(0)
    expect(report.helper.initialize.responseBytes).toBeGreaterThan(0)
    expect(report.helper.toolList).toMatchObject({
      toolCount: baseline.helper.toolList.toolCount,
      toolsBytes: baseline.helper.toolList.canonicalToolsBytes,
      toolsSha256: baseline.helper.toolList.canonicalToolsSha256,
      inspectSceneSchemaSha256:
        baseline.helper.toolList.inspectSceneSchemaSha256,
    })
    expect(report.helper.toolList.responseBytes).toBeGreaterThan(
      report.helper.toolList.toolsBytes,
    )
  })

  it('covers the small control project and both JSON channels without mismatch', () => {
    expect(report.observations.control).toMatchObject({
      projectId: 'control',
      pages: 8,
      rows: 36,
    })
    expect(report.observations.projects.control.pages).toBe(8)
    expect(report.observations.projects.control.rows).toBe(36)
    expect(
      report.observations.projects.control.helperRun.initializeIdentity.buildIdentity,
    ).toMatchObject(baseline.helper.identity)
    expect(report.observations.projects.control.helperRun.toolList.toolsSha256).toBe(
      baseline.helper.toolList.canonicalToolsSha256,
    )
    expect(report.observations.drift.channelTextVsStructured.mismatches).toBe(0)
    expect(report.observations.drift.channelTextVsStructured.pagesCompared).toBe(
      68,
    )
    expect(report.observations.drift.editorVsText.pagesWithDrift).toBe(1)
    expect(report.observations.drift.editorVsText.occurrences).toBe(1)
    expect(report.observations.drift.editorVsText.byKind).toEqual({
      'last-digit-float': 1,
    })
    expect(report.observations.drift.editorVsText.byRecipe.transforms).toEqual({
      pagesWithDrift: 1,
      occurrences: 1,
      byKind: { 'last-digit-float': 1 },
    })
    expect(
      report.observations.drift.editorVsText.samplePaths[0].path,
    ).toMatch(/rotation\.x$/)
    expect(report.observations.drift.editorVsStructured.pagesWithDrift).toBe(1)
    expect(report.observations.projects.colony.queries.transforms.drift.editorVsText)
      .toMatchObject({ pagesWithDrift: 1, occurrences: 1 })
  })

  it('emits explicit unavailable token fields without zero or inferred totals', () => {
    expect(report.tokenizer).toMatchObject({
      name: 'o200k_base',
      version: 'o200k-bpe-v1',
      status: 'unavailable',
      reason: 'missing-prereq',
      vocabSha256: null,
      vocabBytes: null,
      vocabTokenCount: null,
    })
    expect(report.observations.corpus.tokens).toEqual({
      status: 'unavailable',
      count: null,
      reason: 'missing-prereq',
    })
    expect(report.observations.corpus.byQuery.summary.tokens).toEqual({
      status: 'unavailable',
      count: null,
      reason: 'missing-prereq',
    })
    expect(report.comparison.tokenDelta).toBeNull()
    expect(report.comparison.explanations.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([
        'summary-repair-j0q',
        'tokenizer-unavailable',
        'pre-helper-float-drift',
      ]),
    )
    const summaryRepair = report.comparison.explanations.find(
      (entry) => entry.id === 'summary-repair-j0q',
    )
    expect(summaryRepair.issue).toBe('lowpoly-modler-j0q')
    expect(summaryRepair.summaryTokenDelta).toBeNull()
    expect(report.observations.corpus.pages).toBe(60)
    expect(report.observations.corpus.rows).toBe(2445)
  })

  it('reports aggregate observations only: no raw rows, scene names or private paths', () => {
    const serialized = JSON.stringify(report)
    expect(serialized).not.toMatch(/\/(Users|Applications|private|var|tmp)\//)
    expect(serialized).not.toContain('.app')
    expect(serialized).not.toContain('LOWPOLY_O200K_VOCAB')
    expect(serialized).not.toContain('Split shale')
    expect(serialized).not.toContain('Expanded Main Ring Pressure Hull')
    expect(serialized).not.toContain('Honeycomb')
    expect(serialized).not.toContain('baseColor":[')
    expect(serialized).not.toContain('"position":')
    expect(serialized).not.toContain('"structuredContent":')
    expect(serialized).not.toContain('"content":')
    expect(serialized).not.toContain('transport-fixture')
  })

  it('supports a measured tokenizer path and face projection drill aggregates', async () => {
    const tokenizer = loadSyntheticTokenizer()
    const measured = await runReplayCorpus({
      tokenizer,
      corpusProjectIds: ['control'],
      includeControl: false,
    })
    expect(measured.tokenizer).toMatchObject({
      status: 'measured',
      vocabSha256: SYNTHETIC_VOCAB_SHA256,
    })
    expect(measured.observations.corpus.pages).toBe(8)
    expect(measured.observations.corpus.rows).toBe(36)
    expect(measured.observations.corpus.tokens.status).toBe('measured')
    expect(measured.observations.corpus.tokens.count).toBeGreaterThan(0)
    const queryTokenSum = Object.values(
      measured.observations.corpus.byQuery,
    ).reduce((denominator, query) => {
      expect(query.tokens.status).toBe('measured')
      expect(Number.isSafeInteger(query.tokens.count)).toBe(true)
      return denominator + query.tokens.count
    }, 0)
    expect(measured.observations.corpus.tokens.count).toBe(queryTokenSum)
    expect(measured.observations.control).toBeNull()

    const drill = buildFaceProjectionDrill(report, 'faces')
    expect(drill.drill).toBe('faces')
    expect(drill.projectionFields).toEqual([
      'paintable',
      'textureId',
      'materialId',
    ])
    expect(drill.pages).toBe(9)
    expect(drill.rows).toBe(366)
    expect(drill.textBytes).toBeGreaterThan(0)
    expect(drill.tokens).toEqual({
      status: 'unavailable',
      count: null,
      reason: 'missing-prereq',
    })
    expect(Object.keys(drill.projects)).toEqual([
      'garden',
      'colony',
      'abyss',
    ])
    expect(() => buildFaceProjectionDrill(report, 'unknown')).toThrowError(
      ReplayError,
    )
  })

  it('rejects stale cursors through EditorSession/createLiveEditorApi', async () => {
    const core = await loadCoreModule()
    const gardenBytes = new Uint8Array(
      readFileSync(new URL(`../../${baseline.sources.garden.path}`, import.meta.url)),
    )
    const probe = core.probeStaleCursorRejection(gardenBytes)
    expect(probe).toMatchObject({
      rejected: true,
      code: 'stale-revision',
    })
    expect(probe.revisionAfter).toBe(probe.revisionBefore + 1)
  })
})

describe('replay integrity rejection', () => {
  it('rejects a changed transport fixture hash and reports only digests', async () => {
    const result = await demoFixtureHashRejection()
    expect(result).toMatchObject({
      schemaVersion: 1,
      runnerVersion: RUNNER_VERSION,
      demo: 'fixture-hash-rejection',
      sourceId: 'control',
      rejected: true,
      code: 'fixture-hash-mismatch',
    })
    expect(result.expectedFixtureSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(result.observedFixtureSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(result.expectedFixtureSha256).not.toBe(result.observedFixtureSha256)
    const serialized = JSON.stringify(result)
    expect(serialized).not.toMatch(/\/(Users|Applications|private|var|tmp)\//)
    expect(serialized).not.toContain('transport-fixture')
    expect(serialized).not.toContain('Split shale')
  })

  it('rejects mismatched source, helper binary, initialize and catalog expectations independently', () => {
    const controlBytes = readFileSync(
      new URL(`../../${baseline.sources.control.path}`, import.meta.url),
    )
    expect(() =>
      verifySourceArchiveBytes('control', controlBytes, baseline),
    ).not.toThrowError()
    const mutatedSource = JSON.parse(JSON.stringify(baseline))
    mutatedSource.sources.control.sha256 = 'f'.repeat(64)
    try {
      verifySourceArchiveBytes('control', controlBytes, mutatedSource)
      throw new Error('expected source hash rejection')
    } catch (error) {
      expect(error).toBeInstanceOf(ReplayError)
      expect(error.code).toBe('source-hash-mismatch')
      expect(error.details).toMatchObject({ sourceId: 'control' })
    }
    try {
      verifyHelperBinaryBytes(Buffer.from('not the helper'), baseline)
      throw new Error('expected helper hash rejection')
    } catch (error) {
      expect(error).toBeInstanceOf(ReplayError)
      expect(error.code).toBe('helper-binary-hash-mismatch')
    }

    const validInit = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: baseline.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: baseline.helper.server,
        instructions: 'aggregate',
        _meta: { 'modler/buildIdentity': baseline.helper.identity },
      },
    }
    expect(validateInitializeResponse(validInit, baseline)).toMatchObject({
      protocolVersion: baseline.protocolVersion,
      serverInfo: baseline.helper.server,
      buildIdentity: baseline.helper.identity,
    })
    const badInit = JSON.parse(JSON.stringify(validInit))
    badInit.result._meta['modler/buildIdentity'].buildId = '0'.repeat(16)
    try {
      validateInitializeResponse(badInit, baseline)
      throw new Error('expected initialize identity rejection')
    } catch (error) {
      expect(error).toBeInstanceOf(ReplayError)
      expect(error.code).toBe('helper-identity-mismatch')
      expect(error.details.field).toBe('buildId')
    }
    try {
      validateToolListResponse(
        { jsonrpc: '2.0', id: 2, result: { tools: [] } },
        baseline,
        0,
      )
      throw new Error('expected catalog rejection')
    } catch (error) {
      expect(error).toBeInstanceOf(ReplayError)
      expect(error.code).toBe('catalog-identity-mismatch')
      expect(error.details.field).toBe('toolCount')
    }
  })

  it('verifies fixture digests and canonical/diff helpers without payload echo', () => {
    expect(sha256Hex(Buffer.from('x'))).toBe(
      '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',
    )
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe(
      '{"a":[2,{"c":4,"d":3}],"b":1}',
    )
    const diff = diffJsonValues(
      { items: [{ rotation: { x: 0.1234567890123457 } }] },
      { items: [{ rotation: { x: 0.1234567890123456 } }] },
    )
    expect(diff).toMatchObject({
      count: 1,
      firstPath: '$.items[0].rotation.x',
      firstKind: 'last-digit-float',
    })
    const digest = sha256Hex(SYNTHETIC_VOCAB_BYTES)
    expect(verifyTransportFixtureDigest(SYNTHETIC_VOCAB_PATH, digest)).toEqual({
      sha256: digest,
      bytes: SYNTHETIC_VOCAB_BYTES.length,
    })
    expect(() =>
      verifyTransportFixtureDigest(SYNTHETIC_VOCAB_PATH, '0'.repeat(64)),
    ).toThrowError(ReplayError)
  })
})
