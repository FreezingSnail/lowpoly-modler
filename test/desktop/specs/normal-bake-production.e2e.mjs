/**
 * Packaged desktop ordinary Bake action + fallback check
 * (lowpoly-modler-a8h.13).
 *
 * Runs inside the default packaged test app (no comparison mode or executor
 * switch): opens the built production harness that drives the shared
 * `NormalBakeJobRegistry` start/status/commit action behind the Bake panel and
 * MCP tool. Expects the native Rust executor by default, or the tested
 * TypeScript fallback with the native command unavailable when built with
 * `LOWPOLY_NORMAL_BAKE_NATIVE=0`.
 *
 *   LOWPOLY_NORMAL_BAKE_PRODUCTION_E2E=1 npm run desktop:test:normal-bake-production:packaged
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const RUN = process.env.LOWPOLY_NORMAL_BAKE_PRODUCTION_E2E === '1'
const EXPECT = process.env.NORMAL_BAKE_EXPECT_EXECUTOR ?? 'native'
const EVIDENCE_FILE =
  process.env.NORMAL_BAKE_PRODUCTION_EVIDENCE ??
  'evidence/lowpoly-modler-a8h.13/packaged-production.json'
const EVIDENCE = path.resolve(ROOT, EVIDENCE_FILE)
const describeOrSkip = RUN ? describe : describe.skip

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 120000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(150)
  }
  throw new Error(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`)
}

describeOrSkip('packaged desktop ordinary normal bake action', () => {
  it(`uses the ${EXPECT} host executor without a comparison switch`, async () => {
    const startedAt = Date.now()
    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root',
    })
    await browser.execute((expect) => {
      location.assign(
        `/test/desktop/dom/normal-bake-production.html?expect=${encodeURIComponent(expect)}`,
      )
    }, EXPECT)
    await waitFor(
      async () =>
        browser.execute(
          () =>
            window.__BAKE_PRODUCTION_DONE__ === true &&
            document.body?.dataset?.result !== undefined,
        ),
      { timeout: 150000, label: 'production bake harness result' },
    )
    const report = await browser.execute(() => window.__BAKE_PRODUCTION_REPORT__)
    const outcome = report?.detail ?? null
    const record = {
      schema: 'normal-bake-production-packaged/v1',
      bead: 'lowpoly-modler-a8h.13',
      generatedAt: new Date().toISOString(),
      expect: EXPECT,
      elapsedMs: Date.now() - startedAt,
      status: report?.status ?? 'fail',
      outcome,
    }
    mkdirSync(path.dirname(EVIDENCE), { recursive: true })
    writeFileSync(EVIDENCE, `${JSON.stringify(record, null, 2)}\n`)
    expect(report?.status).toBe('pass')
    expect(outcome?.executor).toBe(EXPECT)
    expect(Array.isArray(outcome?.checks) && outcome.checks.length > 0).toBe(true)
  })
})
