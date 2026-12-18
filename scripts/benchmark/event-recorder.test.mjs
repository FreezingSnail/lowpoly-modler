import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  EVENT_PHASES,
  KNOWN_TOOLS,
  SIDE_CHANNELS,
  buildReport,
  createEventRecorder,
  formatReport,
  sanitizeEvent,
  summarizeEvents,
} from './event-recorder.mjs'

const RECORDER = fileURLToPath(new URL('./event-recorder.mjs', import.meta.url))
const readJson = (name) =>
  JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'))

const EXAMPLE_EVENTS = readJson('./example-events.json')
const HISTORICAL = {
  parts: 435,
  groups: 29,
  faces: 4992,
  clipFrames: 2880,
  clipFps: 24,
  latencyMs: null,
  totalCalls: null,
}

function fakeClock(start = 1_000) {
  let current = start
  return {
    now: () => current,
    advance: (ms) => {
      current += ms
    },
  }
}

describe('Meridian benchmark assets', () => {
  it('run spec carries the full original prompt and no scoring or private paths', () => {
    const spec = readJson('./meridian-run-spec.json')
    expect(spec.schemaVersion).toBe(1)
    expect(spec.id).toBe('meridian-benchmark-run')
    expect(spec.prompt).toContain(
      "using the lowpoly modler mcp create scene: Build a low-poly space battle scene",
    )
    expect(spec.prompt).toContain("THE STATION — O'Neill cylinder, hero of the scene:")
    expect(spec.prompt).toContain('roughly four times longer than its diameter')
    expect(spec.prompt).toContain('three large mirror panels hinged along a ring at ONE end')
    expect(spec.prompt).toContain('Three frigates, each roughly one-sixth')
    expect(spec.prompt).toContain('Eight small fighters, each roughly a fifteenth')
    expect(spec.prompt).toContain('about sixteen irregular rocks')
    expect(spec.prompt).toContain('One explosion left-of-center')
    expect(spec.prompt).toContain(
      'any background scenery.',
    )
    expect(spec.prompt.trimEnd().endsWith('any background scenery.')).toBe(true)
    expect(spec.boundary.scene).toContain('disposable clean scene')
    expect(spec.boundary.client).toContain('Public')

    const specText = JSON.stringify(spec)
    expect(specText).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    expect(specText).not.toContain('example/meridian/Meridian.lowpoly')
    // Scoring lives in its own sheet, never inside the run spec.
    expect(specText.toLowerCase()).not.toContain('pass, partial')
    expect(spec.scoring).toBeUndefined()
    expect(spec.criteria).toBeUndefined()
  })

  it('scoring sheet is separate and records unknown historical latency/calls as null', () => {
    const sheet = readJson('./meridian-scoring-sheet.json')
    expect(sheet.schemaVersion).toBe(1)
    expect(sheet.runSpec).toBe('meridian-run-spec.json')
    expect(sheet.verdicts).toEqual(['pass', 'partial', 'fail'])
    expect(sheet.criteria.map((c) => c.id)).toEqual([
      'station-dominance',
      'open-reflectors',
      'legible-factions',
      'legible-singles',
      'paint-quality',
      'background',
      'effects',
    ])
    for (const criterion of sheet.criteria) {
      expect(criterion.evidenceRequired.length).toBeGreaterThan(0)
    }
    expect(sheet.requiredReviews).toEqual([
      'front',
      'three-quarter',
      'end',
      'isolated-craft',
      'registered-quarter-cycle',
    ])
    expect(sheet.checks.map((c) => c.id)).toContain('three-frigates')
    expect(sheet.checks.map((c) => c.id)).toContain('eight-fighters')
    expect(sheet.checks.map((c) => c.id)).toContain('station-only-motion')
    expect(sheet.historicalBaseline).toMatchObject({
      parts: 435,
      groups: 29,
      faces: 4992,
      clipFrames: 2880,
      clipFps: 24,
      latencyMs: null,
      totalCalls: null,
    })
    expect(JSON.stringify(sheet)).not.toMatch(/\/(Users|home|private|tmp|var)\//)
  })
})

describe('event recorder validation', () => {
  it('records only tool, revisions, byte counts, error code and times', () => {
    const clock = fakeClock()
    const recorder = createEventRecorder({ now: clock.now })
    recorder.record({
      tool: 'apply_edits',
      baseRevision: 0,
      revision: 1,
      requestBytes: 2048,
      responseBytes: 311,
      elapsedMs: 96,
    })
    clock.advance(50)
    recorder.record({ tool: 'render_scene', baseRevision: 1, revision: 1 })

    expect(recorder.events()).toEqual([
      {
        seq: 0,
        tool: 'apply_edits',
        baseRevision: 0,
        revision: 1,
        requestBytes: 2048,
        responseBytes: 311,
        elapsedMs: 96,
        offsetMs: 0,
        errorCode: null,
      },
      {
        seq: 1,
        tool: 'render_scene',
        baseRevision: 1,
        revision: 1,
        requestBytes: null,
        responseBytes: null,
        elapsedMs: null,
        offsetMs: 50,
        errorCode: null,
      },
    ])
    expect(KNOWN_TOOLS).toContain('inspect_scene')
  })

  it('returns defensive copies that cannot rewrite recorded history', () => {
    const recorder = createEventRecorder({ now: () => 0 })
    recorder.record({ tool: 'inspect_scene', revision: 0 })
    const copy = recorder.events()
    copy[0].tool = 'export_scene'
    copy.push({ seq: 99 })
    expect(recorder.events()).toHaveLength(1)
    expect(recorder.events()[0].tool).toBe('inspect_scene')
  })

  it.each([
    ['payload', { payload: 'SECRET-PAYLOAD' }],
    ['path', { path: '/Users/someone/secret/Meridian.lowpoly' }],
    ['prompt', { prompt: 'SECRET-PROMPT' }],
    ['message', { message: 'raw exception text' }],
    ['token', { token: 'pairing-secret' }],
    ['url', { url: 'ws://127.0.0.1:8787/cli' }],
  ])('rejects forbidden field %s without echoing its value', (_label, extra) => {
    const secret = Object.values(extra)[0]
    const recorder = createEventRecorder({ now: () => 0 })
    let caught
    try {
      recorder.record({ tool: 'inspect_scene', ...extra })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TypeError)
    expect(caught.message).toBe('unknown event field')
    expect(caught.message).not.toContain(secret)
    expect(recorder.events()).toHaveLength(0)
  })

  it.each([
    ['path-like key', '/Users/example-user/secret-token-xyz'],
    ['token-like key', 'secret-token-xyz'],
  ])('rejects secret-as-key (%s) without echoing the key', (_label, secretKey) => {
    let caught
    try {
      sanitizeEvent({ tool: 'inspect_scene', [secretKey]: 'value' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TypeError)
    expect(caught.message).toBe('unknown event field')
    expect(caught.message).not.toContain(secretKey)
    expect(caught.message).not.toContain('secret-token-xyz')
  })

  it('rejects secret-as-key in recordTimed meta without echoing the key', async () => {
    const recorder = createEventRecorder({ now: () => 0 })
    const secretKey = '/Users/example-user/secret-token-xyz'
    await expect(
      recorder.recordTimed('inspect_scene', async () => 'ok', {
        [secretKey]: 'value',
      }),
    ).rejects.toThrowError('unknown event field')
    await expect(
      recorder.recordTimed(
        'inspect_scene',
        async () => {
          throw new Error(secretKey)
        },
        { [secretKey]: 'value' },
      ),
    ).rejects.toThrowError('unknown event field')
    expect(recorder.events()).toHaveLength(0)
    expect(JSON.stringify(recorder.events())).not.toContain('secret-token-xyz')
  })

  it.each([
    ['unknown tool', { tool: 'delete_everything' }],
    ['path as tool', { tool: '/Users/someone/project.lowpoly' }],
    ['negative bytes', { tool: 'inspect_scene', requestBytes: -1 }],
    ['fractional bytes', { tool: 'inspect_scene', responseBytes: 1.5 }],
    ['negative revision', { tool: 'inspect_scene', revision: -2 }],
    ['negative elapsed', { tool: 'inspect_scene', elapsedMs: -1 }],
    ['non-finite elapsed', { tool: 'inspect_scene', elapsedMs: Infinity }],
    ['raw error text', { tool: 'inspect_scene', errorCode: 'boom at /Users/x/y' }],
    ['missing tool', { revision: 3 }],
  ])('rejects %s', (_label, input) => {
    expect(() => sanitizeEvent(input)).toThrowError(TypeError)
  })

  it('times a call and records only a sanitized error code on failure', async () => {
    const clock = fakeClock()
    const recorder = createEventRecorder({ now: clock.now })
    await recorder.recordTimed('inspect_scene', async () => {
      clock.advance(7)
      return 'ok'
    })
    const coded = new Error('raw failure at /Users/someone/secret')
    coded.code = 'stale-revision'
    await expect(
      recorder.recordTimed('apply_edits', async () => {
        clock.advance(3)
        throw coded
      }),
    ).rejects.toThrowError('raw failure')
    await expect(
      recorder.recordTimed('render_scene', async () => {
        throw new Error('/Users/someone/secret.png exploded')
      }),
    ).rejects.toThrowError()

    const events = recorder.events()
    expect(events[0]).toMatchObject({ tool: 'inspect_scene', elapsedMs: 7, errorCode: null })
    expect(events[1]).toMatchObject({
      tool: 'apply_edits',
      elapsedMs: 3,
      errorCode: 'stale-revision',
    })
    expect(events[2].errorCode).toBe('error')
    expect(JSON.stringify(events)).not.toContain('/Users/someone')
    expect(JSON.stringify(events)).not.toContain('exploded')
  })
})

describe('benchmark metrics', () => {
  it('summarizes calls, failures, first render and delivery from a recorded run', () => {
    const summary = summarizeEvents(EXAMPLE_EVENTS)
    expect(summary.calls).toBe(8)
    expect(summary.failures).toBe(1)
    expect(summary.successes).toBe(7)
    expect(summary.callsByTool).toEqual({
      apply_edits: 3,
      export_scene: 1,
      inspect_scene: 2,
      render_scene: 2,
    })
    expect(summary.failuresByErrorCode).toEqual({ 'stale-revision': 1 })
    expect(summary.firstRenderMs).toBe(1050)
    expect(summary.deliveryMs).toBe(2600)
    expect(summary.durationMs).toBe(2750)
    expect(summary.requestBytes).toBe(EXAMPLE_EVENTS.reduce((n, e) => n + e.requestBytes, 0))
    expect(summary.responseBytes).toBe(
      EXAMPLE_EVENTS.reduce((n, e) => n + e.responseBytes, 0),
    )
  })

  it('prints unavailable instead of inferring missing values', () => {
    const summary = summarizeEvents([
      { tool: 'inspect_scene', revision: 0, offsetMs: 10 },
      { tool: 'apply_edits', baseRevision: 0, offsetMs: 20 },
    ])
    expect(summary.firstRenderMs).toBeNull()
    expect(summary.deliveryMs).toBeNull()
    expect(summary.requestBytes).toBeNull()
    expect(summary.responseBytes).toBeNull()

    const report = buildReport(
      [
        { tool: 'inspect_scene', revision: 0, offsetMs: 10 },
        { tool: 'apply_edits', baseRevision: 0, offsetMs: 20 },
      ],
      HISTORICAL,
    )
    const text = formatReport(report)
    expect(text).toContain('calls: 2')
    expect(text).toContain('failures: 0')
    expect(text).toContain('first-render-ms: unavailable')
    expect(text).toContain('delivery-ms: unavailable')
    expect(text).toContain('historical-parts: 435')
    expect(text).toContain('historical-latency-ms: unavailable')
    expect(text).toContain('historical-total-calls: unavailable')
  })

  it('empty run yields zero calls and unavailable timings, never invented numbers', () => {
    const summary = summarizeEvents([])
    expect(summary).toMatchObject({
      calls: 0,
      failures: 0,
      successes: 0,
      firstRenderMs: null,
      deliveryMs: null,
      durationMs: null,
      requestBytes: null,
      responseBytes: null,
    })
    expect(formatReport(buildReport([], HISTORICAL))).toContain('calls: 0')
  })
})

describe('event recorder CLI', () => {
  it('prints comparable metrics for the recorded example run', () => {
    const result = spawnSync(process.execPath, [RECORDER, '--example'], {
      encoding: 'utf8',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('calls: 8')
    expect(result.stdout).toContain('failures: 1')
    expect(result.stdout).toContain('first-render-ms: 1050')
    expect(result.stdout).toContain('delivery-ms: 2600')
    expect(result.stdout).toContain('historical-latency-ms: unavailable')
    expect(result.stdout).toContain('historical-total-calls: unavailable')
    expect(result.stdout).not.toMatch(/\/(Users|home|private|tmp|var)\//)
    expect(result.stderr).toBe('')
  })

  it('rejects a missing scoring sheet without echoing its path', () => {
    const missing = fileURLToPath(new URL('./does-not-exist.json', import.meta.url))
    const result = spawnSync(
      process.execPath,
      [
        RECORDER,
        '--events',
        fileURLToPath(new URL('./example-events.json', import.meta.url)),
        '--scoring',
        missing,
      ],
      { encoding: 'utf8' },
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('error: could not read scoring sheet')
    expect(result.stderr).not.toContain(missing)
    expect(result.stderr).not.toContain('/Users/')
  })

  it('rejects an events file carrying a payload field and secret-as-key without echoing either', () => {
    const reportPath = fileURLToPath(
      new URL('./example-secret-key-report.json', import.meta.url),
    )
    const result = spawnSync(
      process.execPath,
      [
        RECORDER,
        '--events',
        fileURLToPath(new URL('./example-secret-key-events.json', import.meta.url)),
        '--out',
        reportPath,
      ],
      { encoding: 'utf8' },
    )
    expect(result.status).toBe(1)
    expect(result.stderr).toBe('error: unknown event field\n')
    expect(result.stderr).not.toContain('secret-token-xyz')
    expect(result.stderr).not.toContain('SECRET-VALUE-xyz')
    expect(result.stderr).not.toContain('SECRET-PAYLOAD-xyz')
    expect(result.stdout).not.toContain('secret-token-xyz')
    expect(result.stdout).not.toContain('SECRET-PAYLOAD-xyz')
    expect(existsSync(reportPath)).toBe(false)
  })

  it('rejects an unknown CLI argument without echoing it', () => {
    const secretArg = '--secret-token-xyz'
    const result = spawnSync(process.execPath, [RECORDER, '--example', secretArg], {
      encoding: 'utf8',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toBe('error: unknown argument\n')
    expect(result.stderr).not.toContain('secret-token-xyz')
    expect(result.stdout).not.toContain('secret-token-xyz')
    expect(result.stdout).toBe('')
  })
})

describe('review-loop metadata extension', () => {
  it('records optional coverage, checks, missing data, output bytes and interventions without changing legacy events', () => {
    const legacy = sanitizeEvent({ tool: 'inspect_scene', revision: 0 })
    expect(legacy).toEqual({
      seq: null,
      tool: 'inspect_scene',
      baseRevision: null,
      revision: 0,
      requestBytes: null,
      responseBytes: null,
      elapsedMs: null,
      offsetMs: null,
      errorCode: null,
    })
    const enriched = sanitizeEvent({
      tool: 'review_model',
      baseRevision: 7,
      revision: 7,
      coverage: 'partial',
      checks: [
        { name: 'geometry', status: 'pass' },
        { name: 'comparison', status: 'not-measured' },
      ],
      missingChecks: ['preview'],
      missingImages: ['front'],
      outputBytes: 3200,
      intervention: 'user-correction',
    })
    expect(enriched).toMatchObject({
      tool: 'review_model',
      coverage: 'partial',
      checks: [
        { name: 'geometry', status: 'pass' },
        { name: 'comparison', status: 'not-measured' },
      ],
      missingChecks: ['preview'],
      missingImages: ['front'],
      outputBytes: 3200,
      intervention: 'user-correction',
    })
    expect(Object.keys(legacy)).not.toContain('coverage')
    expect(Object.keys(legacy)).not.toContain('outputBytes')

    const summary = summarizeEvents([
      {
        tool: 'review_model',
        coverage: 'complete',
        checks: [{ name: 'geometry', status: 'pass' }],
        missingChecks: [],
        missingImages: [],
        outputBytes: 100,
      },
      enriched,
    ])
    expect(summary.coverage).toEqual({
      complete: 1,
      partial: 1,
      unavailable: 0,
    })
    expect(summary.checks).toEqual({
      pass: 2,
      partial: 0,
      fail: 0,
      unavailable: 0,
      notMeasured: 1,
    })
    expect(summary.missingChecks).toEqual({
      count: 2,
      names: ['comparison', 'preview'],
    })
    expect(summary.missingImages).toEqual({ count: 1, names: ['front'] })
    expect(summary.outputBytes).toBe(3300)
    expect(summary.interventions).toEqual({ 'user-correction': 1 })
  })

  it('keeps outputBytes unknown when any event omits it and prints optional fields only when recorded', () => {
    const partial = summarizeEvents([
      { tool: 'review_model', outputBytes: 100 },
      { tool: 'inspect_scene' },
    ])
    expect(partial.outputBytes).toBeNull()
    const legacy = summarizeEvents([{ tool: 'inspect_scene', revision: 0 }])
    expect(legacy).not.toHaveProperty('outputBytes')
    expect(legacy).not.toHaveProperty('coverage')
    expect(legacy).not.toHaveProperty('missingChecks')
    expect(legacy).not.toHaveProperty('interventions')
    const text = formatReport(buildReport([{ tool: 'inspect_scene', revision: 0 }], HISTORICAL))
    expect(text).not.toContain('output-bytes:')
    expect(text).not.toContain('missing-checks:')

    const enrichedText = formatReport(
      buildReport(
        [
          {
            tool: 'review_model',
            coverage: 'partial',
            checks: [{ name: 'geometry', status: 'pass' }],
            missingChecks: ['comparison'],
            missingImages: ['front'],
            outputBytes: 120,
            intervention: 'user-correction',
          },
        ],
        HISTORICAL,
      ),
    )
    expect(enrichedText).toContain('output-bytes: 120')
    expect(enrichedText).toContain('coverage: complete=0, partial=1, unavailable=0')
    expect(enrichedText).toContain('missing-checks: 1 (comparison)')
    expect(enrichedText).toContain('missing-images: 1 (front)')
    expect(enrichedText).toContain('interventions: user-correction=1')
  })

  it.each([
    ['invalid coverage', { tool: 'review_model', coverage: 'mostly' }],
    ['empty check name', { tool: 'review_model', checks: [{ name: '', status: 'pass' }] }],
    ['invalid check status', { tool: 'review_model', checks: [{ name: 'geometry', status: 'ok' }] }],
    ['unknown check field', { tool: 'review_model', checks: [{ name: 'geometry', status: 'pass', extra: true }] }],
    ['duplicate missing check', { tool: 'review_model', missingChecks: ['preview', 'preview'] }],
    ['bad missing image', { tool: 'review_model', missingImages: ['/Users/x/front'] }],
    ['negative output bytes', { tool: 'review_model', outputBytes: -1 }],
    ['invalid intervention', { tool: 'review_model', intervention: 'auto-fix' }],
  ])('rejects %s', (_label, input) => {
    expect(() => sanitizeEvent(input)).toThrowError(TypeError)
  })
})


describe('phased events, side channels and manual interventions', () => {
  it('records optional phase, role, stage, side-channel and manual intervention fields without changing legacy events', () => {
    expect(EVENT_PHASES).toEqual(['harness-setup', 'agent', 'evaluator', 'manual'])
    expect(SIDE_CHANNELS).toContain('archive-unpack')
    expect(SIDE_CHANNELS).toContain('external-script')
    expect(sanitizeEvent({ tool: 'inspect_scene', revision: 0 })).not.toHaveProperty(
      'phase',
    )
    const enriched = sanitizeEvent({
      tool: 'inspect_scene',
      phase: 'harness-setup',
      role: 'director',
      stageId: 'director',
      errorCode: null,
      elapsedMs: 12,
      offsetMs: 34,
      manualIntervention: true,
    })
    expect(enriched).toMatchObject({
      tool: 'inspect_scene',
      phase: 'harness-setup',
      role: 'director',
      stageId: 'director',
      elapsedMs: 12,
      offsetMs: 34,
      manualIntervention: true,
    })
    const side = sanitizeEvent({
      sideChannel: 'archive-unpack',
      phase: 'agent',
      role: 'geometry',
      stageId: 'geometry',
      elapsedMs: 8,
      offsetMs: 9,
    })
    expect(side).toMatchObject({
      tool: 'side-channel',
      sideChannel: 'archive-unpack',
      phase: 'agent',
      role: 'geometry',
      stageId: 'geometry',
    })
    expect(KNOWN_TOOLS).toContain('side-channel')
  })

  it.each([
    ['invalid phase', { tool: 'inspect_scene', phase: 'setup' }],
    ['invalid side channel', { sideChannel: 'carrier-pigeon' }],
    ['side-channel tool without kind', { tool: 'side-channel' }],
    ['invalid role slug', { tool: 'inspect_scene', role: 'Director User' }],
    ['invalid stage slug', { tool: 'inspect_scene', stageId: '/Users/x' }],
    ['non-boolean manual intervention', { tool: 'inspect_scene', manualIntervention: 'yes' }],
  ])('rejects %s', (_label, input) => {
    expect(() => sanitizeEvent(input)).toThrowError(TypeError)
  })

  it('summarizes phases, side channels and manual interventions only when recorded', () => {
    const legacy = summarizeEvents([{ tool: 'inspect_scene', revision: 0 }])
    expect(legacy).not.toHaveProperty('phases')
    expect(legacy).not.toHaveProperty('sideChannels')
    expect(legacy).not.toHaveProperty('manualInterventions')

    const summary = summarizeEvents([
      {
        tool: 'new_project',
        phase: 'harness-setup',
        elapsedMs: 10,
        offsetMs: 10,
      },
      {
        tool: 'inspect_scene',
        phase: 'agent',
        intervention: 'user-correction',
        manualIntervention: true,
        elapsedMs: 20,
        offsetMs: 30,
      },
      {
        sideChannel: 'archive-unpack',
        phase: 'agent',
        elapsedMs: 5,
        offsetMs: 35,
      },
      { tool: 'apply_edits' },
    ])
    expect(summary.phases).toEqual({
      'harness-setup': 1,
      agent: 2,
      evaluator: 0,
      manual: 0,
      unrecorded: 1,
    })
    expect(summary.sideChannels).toEqual({ 'archive-unpack': 1 })
    expect(summary.manualInterventions).toBe(1)
    expect(summary.interventions).toEqual({ 'user-correction': 1 })
    expect(summary.manualInterventions).not.toBe(summary.interventions)

    const text = formatReport(
      buildReport([
        { tool: 'new_project', phase: 'harness-setup', elapsedMs: 10, offsetMs: 10 },
        { sideChannel: 'external-script', phase: 'agent', elapsedMs: 5, offsetMs: 15 },
        {
          tool: 'apply_edits',
          phase: 'agent',
          manualIntervention: true,
          elapsedMs: 1,
          offsetMs: 16,
        },
      ]),
    )
    expect(text).toContain(
      'phases: harness-setup=1, agent=2, evaluator=0, manual=0, unrecorded=0',
    )
    expect(text).toContain('side-channels: external-script=1')
    expect(text).toContain('manual-interventions: 1')
  })

  it('preserves phase and side-channel metadata through recordTimed', async () => {
    const clock = fakeClock()
    const recorder = createEventRecorder({ now: clock.now })
    await recorder.recordTimed(
      'inspect_scene',
      async () => {
        clock.advance(4)
        return 'ok'
      },
      { phase: 'agent', role: 'reviewer', stageId: 'reviewer' },
    )
    const event = recorder.events()[0]
    expect(event).toMatchObject({
      tool: 'inspect_scene',
      phase: 'agent',
      role: 'reviewer',
      stageId: 'reviewer',
      elapsedMs: 4,
    })
    expect(recorder.summary().phases).toMatchObject({ agent: 1 })
    await recorder.recordTimed(
      'inspect_scene',
      async () => 'ok',
      { sideChannel: 'python' },
    )
    const side = recorder.events()[1]
    expect(side).toMatchObject({
      tool: 'inspect_scene',
      sideChannel: 'python',
    })
    expect(recorder.summary().sideChannels).toEqual({ python: 1 })
    await expect(
      recorder.recordTimed(
        'inspect_scene',
        async () => 'ok',
        { secretPath: '/Users/example' },
      ),
    ).rejects.toThrowError('unknown event field')
  })
})
