/**
 * Packaged Tauri native Rust normal-bake comparison and lifecycle check for
 * lowpoly-modler-a8h.13.
 *
 * Gated by LOWPOLY_NORMAL_BAKE_NATIVE_E2E=1 because it launches the packaged
 * Tauri app with the native normal-bake command (default Cargo feature) and
 * test-only comparison entry. Build it first (with web-target Wasm assets for
 * the same-job web comparison):
 *
 *   LOWPOLY_NORMAL_BAKE_TARGET=web VITE_NORMAL_BAKE_NATIVE=1 npm run desktop:test:build
 *   npm run desktop:test:normal-bake-native:packaged
 *
 * Inside the packaged WKWebView the desktop comparison mode runs the same
 * packed real multi-page, ridge-512 and ridge-1024 jobs through the
 * TypeScript worker, A11 Wasm worker and native raw-IPC executor, asserts
 * exact digests, exercises cancel/timeout/teardown/generation changes, and
 * records timings plus the Node-side sampled app working set. No network is
 * involved.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const EVIDENCE = path.resolve(
  ROOT,
  process.env.NORMAL_BAKE_NATIVE_EVIDENCE ?? 'evidence/lowpoly-modler-a8h.13/desktop-measure',
)
const FIXTURE = path.join(ROOT, 'imports/Manta Frigate - armor and tower refit.lowpoly')
const PACKAGED_BINARY = path.join(
  ROOT,
  'src-tauri',
  'target',
  'wdio',
  'release',
  'lowpoly-modler',
)
const COMPARE_PAGE = path.join(
  ROOT,
  'dist',
  'test',
  'desktop',
  'dom',
  'normal-bake-native-compare.html',
)
const RUN = process.env.LOWPOLY_NORMAL_BAKE_NATIVE_E2E === '1'
const describeOrSkip = RUN ? describe : describe.skip
const MEMORY_SAMPLE_INTERVAL_MS = 50
const FIXTURE_CHUNK = 256 * 1024

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 240000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(200)
  }
  throw new Error(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function readProcessTable() {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      ['-axo', 'pid=,ppid=,rss=,command='],
      { maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      },
    )
  })
}

function aggregateAppTreeRss(output, binaryPath) {
  const rows = []
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line)
    if (match !== null) {
      rows.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        rssKb: Number(match[3]),
        command: match[4],
      })
    }
  }
  const roots = rows.filter((row) => {
    const executable = row.command.split(' ')[0] ?? ''
    return executable === binaryPath
  })
  const byParent = new Map()
  for (const row of rows) {
    const children = byParent.get(row.ppid) ?? []
    children.push(row)
    byParent.set(row.ppid, children)
  }
  const seen = new Set()
  const queue = [...roots]
  let rssKbSum = 0
  let maxProcessRssKb = 0
  let processCount = 0
  while (queue.length > 0) {
    const current = queue.pop()
    if (seen.has(current.pid)) continue
    seen.add(current.pid)
    rssKbSum += current.rssKb
    maxProcessRssKb = Math.max(maxProcessRssKb, current.rssKb)
    processCount += 1
    for (const child of byParent.get(current.pid) ?? []) queue.push(child)
  }
  return {
    rssBytes: rssKbSum * 1024,
    maxProcessRssBytes: maxProcessRssKb * 1024,
    processCount,
    rootPids: roots.map((row) => row.pid),
  }
}

function createMemorySampler(binaryNeedle) {
  const samples = []
  let timer = null
  let stopped = false
  let inFlight = null
  let lastError = null
  const sampleOnce = async () => {
    try {
      const output = await readProcessTable()
      const aggregate = aggregateAppTreeRss(output, binaryNeedle)
      if (aggregate.rssBytes > 0) {
        samples.push({ atMs: Date.now(), ...aggregate })
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  const loop = () => {
    if (stopped) return
    if (inFlight === null) {
      inFlight = sampleOnce().finally(() => {
        inFlight = null
      })
    }
    timer = setTimeout(loop, MEMORY_SAMPLE_INTERVAL_MS)
  }
  loop()
  return {
    samples,
    async stop() {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      if (inFlight !== null) await inFlight
      return { samples, lastError }
    },
  }
}

function summarizeMemory(samples, markers, lastError) {
  if (samples.length === 0) {
    return {
      error: `Peak working memory sampling produced no samples${lastError ? `: ${lastError}` : ''}`,
      sampleCount: 0,
    }
  }
  const peak = samples.reduce((best, sample) =>
    sample.rssBytes > best.rssBytes ? sample : best,
  )
  const min = samples.reduce((best, sample) =>
    sample.rssBytes < best.rssBytes ? sample : best,
  )
  const grouped = new Map()
  for (const marker of markers) {
    if (!Number.isFinite(marker.startedAtEpochMs) || !Number.isFinite(marker.endedAtEpochMs)) continue
    const phaseSamples = samples.filter(
      (sample) =>
        sample.atMs >= marker.startedAtEpochMs && sample.atMs <= marker.endedAtEpochMs,
    )
    if (phaseSamples.length === 0) continue
    const peakBytes = Math.max(...phaseSamples.map((sample) => sample.rssBytes))
    const key = `${marker.workload}:${marker.executor}`
    const entry = grouped.get(key) ?? { cold: [], warm: [] }
    entry[marker.run].push(peakBytes)
    grouped.set(key, entry)
  }
  const phasePeaks = {}
  for (const [key, entry] of grouped) {
    phasePeaks[key] = {
      coldPeakRssBytes: entry.cold.length > 0 ? Math.max(...entry.cold) : null,
      warmPeakRssBytes: entry.warm.length > 0 ? Math.max(...entry.warm) : null,
      coldRunsSampled: entry.cold.length,
      warmRunsSampled: entry.warm.length,
    }
  }
  return {
    method:
      'Spec process sampled macOS `ps -axo pid=,ppid=,rss=,command=` every ~50 ms and summed RSS (KiB converted to bytes) for the packaged lowpoly-modler app process plus its descendants. Aggregate RSS counts shared pages; same-host peak working-set proxy, separate from harness JS heap and Wasm linear memory.',
    sampleIntervalMs: MEMORY_SAMPLE_INTERVAL_MS,
    sampleCount: samples.length,
    minAggregateRssBytes: min.rssBytes,
    peakAggregateRssBytes: peak.rssBytes,
    peakAtEpochMs: peak.atMs,
    peakAt: new Date(peak.atMs).toISOString(),
    peakProcessCount: peak.processCount,
    peakMaxProcessRssBytes: peak.maxProcessRssBytes,
    phasePeaks,
    lastSampleError: lastError ?? null,
  }
}

describeOrSkip('packaged native Rust normal bake comparison', () => {
  it('runs packed multi-page parity, cancel/timeout/teardown/generation checks and benchmarks', async function () {
    this.timeout(300000)
    mkdirSync(EVIDENCE, { recursive: true })
    if (!existsSync(COMPARE_PAGE)) {
      throw new Error(
        'dist is missing the desktop comparison page; rebuild with LOWPOLY_NORMAL_BAKE_TARGET=web VITE_NORMAL_BAKE_NATIVE=1 npm run desktop:test:build',
      )
    }
    if (!existsSync(FIXTURE)) {
      throw new Error(`Missing fixture: ${path.relative(ROOT, FIXTURE)}`)
    }
    const fixtureBytes = readFileSync(FIXTURE)
    const fixtureB64 = fixtureBytes.toString('base64')

    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root',
    })

    // Stage the real fixture in sessionStorage in bounded chunks before
    // navigating to the comparison entry.
    await browser.execute(() => {
      sessionStorage.removeItem('__NATIVE_BAKE_FIXTURE_B64__')
    })
    for (let offset = 0; offset < fixtureB64.length; offset += FIXTURE_CHUNK) {
      const chunk = fixtureB64.slice(offset, offset + FIXTURE_CHUNK)
      await browser.execute((part) => {
        const previous = sessionStorage.getItem('__NATIVE_BAKE_FIXTURE_B64__') ?? ''
        sessionStorage.setItem('__NATIVE_BAKE_FIXTURE_B64__', previous + part)
      }, chunk)
    }

    const sampler = createMemorySampler(PACKAGED_BINARY)
    let report
    try {
      await browser.execute(() => {
        location.assign(
          '/test/desktop/dom/normal-bake-native-compare.html?auto=1&reps=5',
        )
      })
      await waitFor(
        async () =>
          browser.execute(
            () =>
              window.__NATIVE_BAKE_DONE__ === true &&
              document.body?.dataset?.result !== undefined,
          ),
        { timeout: 270000, label: 'desktop comparison result' },
      )
      report = await browser.execute(() => window.__NATIVE_BAKE_REPORT__)
    } finally {
      const memorySamples = await sampler.stop()
      var memoryMarkers = await browser
        .execute(() =>
          Array.isArray(window.__NATIVE_BAKE_MEMORY_MARKERS__)
            ? window.__NATIVE_BAKE_MEMORY_MARKERS__
            : [],
        )
        .catch(() => [])
      var memoryResult = summarizeMemory(
        memorySamples.samples,
        Array.isArray(memoryMarkers) ? memoryMarkers : [],
        memorySamples.lastError,
      )
    }

    const outcome = report?.detail ?? null
    const checks = outcome?.checks ?? []
    const lifecycle = outcome?.lifecycle ?? {}
    const memory = memoryResult
    const record = {
      schema: 'normal-bake-native-packaged/v1',
      bead: 'lowpoly-modler-a8h.13',
      generatedAt: new Date().toISOString(),
      host: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        fixture: { path: path.relative(ROOT, FIXTURE), sha256: sha256(fixtureBytes), byteLength: fixtureBytes.length },
      },
      status: report?.status ?? 'fail',
      outcome,
      memory,
      checks: {
        harnessPassed: report?.status === 'pass',
        allChecksPassed: checks.length > 0,
        fixtureStaged: outcome?.fixtureStaged === true,
        cancelTyped: lifecycle?.cancel?.code === 'cancelled',
        timeoutTyped: lifecycle?.timeout?.code === 'timeout',
        teardownTyped:
          lifecycle?.teardown?.firstCode === 'cancelled' &&
          lifecycle?.teardown?.secondCode === 'cancelled' &&
          lifecycle?.teardown?.afterCode === 'cancelled' &&
          lifecycle?.teardown?.pending === 0,
        generationStale: lifecycle?.generation?.code === 'stale',
      },
    }
    writeFileSync(
      path.join(EVIDENCE, 'desktop-comparison.json'),
      `${JSON.stringify(record, null, 2)}\n`,
    )

    expect(report?.status).toBe('pass')
    expect(checks.length).toBeGreaterThan(0)
    expect(record.checks.fixtureStaged).toBe(true)
    expect(record.checks.cancelTyped).toBe(true)
    expect(record.checks.timeoutTyped).toBe(true)
    expect(record.checks.teardownTyped).toBe(true)
    expect(record.checks.generationStale).toBe(true)
  })
})
