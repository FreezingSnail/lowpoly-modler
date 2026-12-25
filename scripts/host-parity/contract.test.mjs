import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectModlerHost, parseRendererObservation, runDetectCli } from './detect.mjs'
import { computePixelDiff, evaluateHostParityCapture } from './contract.mjs'
import { runHostParity } from './runner.mjs'
import {
  EXIT_CODES,
  HEADLESS_PINS,
  HOST_DETECTION_COMMANDS,
  HOST_PARITY_ADAPTER_VERSION,
  PERFORMANCE_CONTRACT,
  PIXEL_DIFF_THRESHOLDS,
  PIN_FRAMES,
  RENDERER_PROBE_EXPRESSION,
} from './profile.mjs'

const RENDERER = 'Apple M3 Pro (Metal)'
const WIDTH = 1280
const HEIGHT = 720

function makePixels(baseRgb, regionRgb = null, regionFraction = 0) {
  const pixels = new Uint8Array(WIDTH * HEIGHT * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = baseRgb[0]
    pixels[i + 1] = baseRgb[1]
    pixels[i + 2] = baseRgb[2]
    pixels[i + 3] = 255
  }
  if (regionRgb && regionFraction > 0) {
    const regionPixels = Math.floor(WIDTH * HEIGHT * regionFraction)
    for (let p = 0; p < regionPixels; p += 1) {
      const i = p * 4
      pixels[i] = regionRgb[0]
      pixels[i + 1] = regionRgb[1]
      pixels[i + 2] = regionRgb[2]
    }
  }
  return pixels
}

function fakeHost(overrides = {}) {
  return {
    detectionVersion: HOST_PARITY_ADAPTER_VERSION,
    status: 'AVAILABLE',
    hostVerified: true,
    gpuClaim: RENDERER,
    reasons: [],
    mcp: { status: 'AVAILABLE', code: 'ok', serverInfo: { name: 'lowpoly-modler', version: '0.1.0' } },
    renderer: {
      status: 'MEASURED',
      renderer: 'WebKit WebGL',
      unmaskedRenderer: RENDERER,
      observedFromHost: true,
    },
    binary: { observedVersion: '0.1.0' },
    ...overrides,
  }
}

/** Synthetic contract fixture — labelled as data-only, never host evidence. */
function makeMeasuredCaptureFixture() {
  const configs = {
    239: { base: [6, 6, 6], region: null, fraction: 0, measurements: {} },
    240: { base: [12, 12, 12], region: [200, 170, 120], fraction: 0.1, measurements: { reliefRatio: 1.2231 } },
    360: { base: [12, 12, 12], region: [200, 170, 120], fraction: 0.08, measurements: {
      blockedShaftOcclusionRatio: 0.9127, behindRibVisibility: 0.2, stepFaceVisibility: 0.9,
    } },
    816: { base: [12, 12, 12], region: [200, 170, 120], fraction: 0.12, measurements: {
      foregroundCoverage: 0.3, transmittance: 0.6, lumaToFogTintRatio: 0.4,
      amberStrength: 1, relayStrengths: Array(9).fill(1),
    } },
  }
  const frames = HEADLESS_PINS.map((pin) => {
    const cfg = configs[pin.frame]
    const disabled = makePixels(cfg.base)
    const enabled = makePixels(cfg.base, cfg.region, cfg.fraction)
    const side = (rgba, variant) => ({
      source: 'host-webgl-capture',
      observedFromHost: true,
      captureId: `host-cap-${pin.frame}-${variant}`,
      width: WIDTH,
      height: HEIGHT,
      drawCalls: variant === 'enabled' ? 96 : 94,
      rgba,
    })
    return {
      frame: pin.frame,
      warmupFrames: 3,
      sampleFrames: 15,
      missedFrames: 0,
      frameMs: Array.from({ length: 18 }, (_, i) => 12 + (i % 5) * 0.7),
      uniforms: {
        enabled: {
          uTypedParams0X: pin.enabledTypedUniformX,
          uOrderedFogActive: pin.uOrderedFogActiveEnabled,
          uLocalFogActive: pin.uLocalFogActiveEnabled,
          uCinematicActive: pin.uCinematicActiveEnabled,
          fogDensity: pin.fogDensity,
        },
        disabled: {
          uTypedParams0X: pin.disabledTypedUniformX,
          uOrderedFogActive: pin.uOrderedFogActiveDisabled,
          uLocalFogActive: pin.uLocalFogActiveDisabled,
          uCinematicActive: pin.uCinematicActiveDisabled,
          fogDensity: 0,
        },
      },
      measurements: cfg.measurements,
      enabled: side(enabled, 'enabled'),
      disabled: side(disabled, 'disabled'),
    }
  })
  return {
    source: 'host-webgl-capture',
    hostVerified: true,
    captureId: 'named-host-i3-capture-001',
    observedAt: '2026-12-25T00:00:00.000Z',
    rendererString: RENDERER,
    referenceEchoCheck: { checked: true, matched: false, method: 'sha256 digest vs headless reference frames' },
    performance: { width: WIDTH, height: HEIGHT, fps: 60 },
    frames,
  }
}

function fakeDetectionRunner(table = {}) {
  const calls = []
  return {
    calls,
    run: (command, args = []) => {
      const key = `${command} ${args.join(' ')}`.trim()
      calls.push(key)
      return table[key] ?? { status: 1, stdout: '', stderr: 'missing' }
    },
  }
}

/** Injectable seams emulating a live named host; test-only, never real observations. */
function liveDetectionSeams() {
  const cmd = '/Applications/Lowpoly Modler.app/Contents/MacOS/Lowpoly Modler'
  const fake = fakeDetectionRunner({
    [`${cmd} --version`]: { status: 0, stdout: '0.1.0\n', stderr: '' },
    [`${resolve('src-tauri/target/debug/modler-mcp-diagnose')} --scene-status`]: {
      status: 0, stdout: '{"state":"available"}', stderr: '',
    },
    'ps -Ao pid,comm,args': { status: 0, stdout: `1234 ${cmd} --flag\n`, stderr: '' },
    'sw_vers -productVersion': { status: 0, stdout: '27.2.0\n', stderr: '' },
  })
  return {
    env: { PATH: '/usr/bin:/bin' },
    platform: 'darwin',
    uid: 501,
    runner: fake.run,
    exists: (p) => p === cmd || String(p).includes('modler-mcp-diagnose'),
    lstat: () => ({ isSocket: () => true }),
    readFile: () => 'version = "0.1.0"\n',
    mcpProbe: () => ({
      status: 'AVAILABLE', code: 'ok', message: 'inspect_scene summary returned live scene state',
      command: 'modler-mcp --profile compact (stdio JSON-RPC initialize + tools/call inspect_scene {query:{kind:"summary"}})',
      serverInfo: { name: 'lowpoly-modler', version: '0.1.0' },
      buildIdentity: null, revision: 9,
    }),
  }
}

const LIVE_RENDERER_OBSERVATION = {
  status: 'MEASURED',
  observedFromHost: true,
  context: 'webgl2',
  vendor: 'Apple',
  renderer: 'WebKit WebGL',
  unmaskedVendor: 'Apple',
  unmaskedRenderer: RENDERER,
}

describe('C-R12-3 published headless pins and contract', () => {
  it('pins frames 239/240/360/816 with exact 7.4.md values and 720p sampling protocol', () => {
    expect(PIN_FRAMES).toEqual([239, 240, 360, 816])
    expect(HEADLESS_PINS.map((p) => p.enabledSpotIntensity)).toEqual([0, 3, 3, 3])
    expect(HEADLESS_PINS.map((p) => p.enabledTypedUniformX)).toEqual([0, 3, 3, 3])
    expect(HEADLESS_PINS.map((p) => p.disabledTypedUniformX)).toEqual([0, 0, 0, 0])
    expect(HEADLESS_PINS.map((p) => p.fogDensity)).toEqual([0, 0.0000138504, 0.0016759003, 0.005])
    for (const pin of HEADLESS_PINS) {
      expect([pin.uOrderedFogActiveEnabled, pin.uOrderedFogActiveDisabled]).toEqual([1, 0])
      expect([pin.uLocalFogActiveEnabled, pin.uLocalFogActiveDisabled]).toEqual([1, 0])
      expect([pin.uCinematicActiveEnabled, pin.uCinematicActiveDisabled]).toEqual([1, 0])
      expect(PIXEL_DIFF_THRESHOLDS[pin.frame].beat).toBe(pin.beat)
    }
    expect(PERFORMANCE_CONTRACT).toMatchObject({
      width: 1280, height: 720, targetFps: 60, frameBudgetMs: 16.7,
      maxDrawCalls: 128, maxMissedFrames: 0, warmupFrames: 3, sampleFrames: 15,
    })
    expect(HOST_DETECTION_COMMANDS.some((c) => c.includes('inspect_scene'))).toBe(true)
    expect(HOST_DETECTION_COMMANDS).toContain(RENDERER_PROBE_EXPRESSION)
  })

  it('computes deterministic synthetic pixel diffs (data-only check)', () => {
    const disabled = makePixels([10, 10, 10])
    const enabled = makePixels([10, 10, 10], [210, 110, 10], 0.1)
    const diff = computePixelDiff({ rgba: enabled, width: WIDTH, height: HEIGHT }, { rgba: disabled, width: WIDTH, height: HEIGHT })
    expect(diff.ok).toBe(true)
    expect(diff.pixelCount).toBe(WIDTH * HEIGHT)
    expect(diff.changedPixelFraction).toBeCloseTo(0.1, 5)
    expect(diff.meanAbsDiff).toBeGreaterThan(0.03)
    expect(diff.enabledDigest).not.toBe(diff.disabledDigest)
  })
})

describe('exact Modler host detection', () => {
  it('reports UNAVAILABLE on MCP app-unavailable with no GPU or version claim', () => {
    const fake = fakeDetectionRunner({
      'src-tauri/target/debug/modler-mcp-diagnose --scene-status': {
        status: 1, stdout: '{"nextAction":"Open Modler and check local IPC access.","state":"unavailable"}', stderr: '',
      },
      'sw_vers -productVersion': { status: 0, stdout: '27.2.0\n', stderr: '' },
    })
    const result = detectModlerHost({
      env: { PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      arch: 'arm64',
      osRelease: '27.2.0',
      cpuModel: 'Apple M3 Pro',
      uid: 501,
      runner: fake.run,
      exists: (p) => String(p).includes('modler-mcp') && !String(p).includes('diagnose'),
      lstat: () => { throw new Error('ENOENT') },
      readFile: () => 'version = "0.1.0"\n',
      mcpProbe: () => ({
        method: 'mcp-summary',
        command: 'modler-mcp --profile compact (stdio JSON-RPC initialize + tools/call inspect_scene {query:{kind:"summary"}})',
        status: 'UNAVAILABLE',
        code: 'app-unavailable',
        message: 'Modler is not running. Open a project to use scene tools.',
        serverInfo: { name: 'lowpoly-modler', version: '0.1.0' },
        buildIdentity: { buildId: 'd350aa15522b10f3', catalogFingerprint: '8116d2ee3f793d57' },
      }),
    })
    expect(result.status).toBe('UNAVAILABLE')
    expect(result.hostVerified).toBe(false)
    expect(result.gpuClaim).toBeNull()
    expect(result.renderer.status).toBe('UNAVAILABLE')
    expect(result.renderer.unmaskedRenderer).toBeNull()
    expect(result.binary.observedVersion).toBeNull()
    expect(result.binary.checkoutManifestVersion).toBe('0.1.0')
    expect(result.node).toEqual({ version: process.version, platform: 'darwin', arch: 'arm64' })
    expect(result.os.cpuModel).toBe('Apple M3 Pro')
    expect(result.reasons.join('\n')).toContain('mcp-app-unavailable: app-unavailable')
    expect(result.reasons.join('\n')).toContain('scene-ipc-unavailable')
    expect(result.reasons.join('\n')).toContain('renderer-gpu-string-unobserved')
    expect(result.checks.some((c) => c.command.includes('inspect_scene'))).toBe(true)
    expect(result.checks.some((c) => c.command === RENDERER_PROBE_EXPRESSION)).toBe(true)
  })

  it('reports AVAILABLE only with live MCP, scene IPC, binary version and WebGL renderer string', () => {
    const cmd = '/Applications/Lowpoly Modler.app/Contents/MacOS/Lowpoly Modler'
    const fake = fakeDetectionRunner({
      [`${cmd} --version`]: { status: 0, stdout: '0.1.0\n', stderr: '' },
      [`${resolve('src-tauri/target/debug/modler-mcp-diagnose')} --scene-status`]: {
        status: 0, stdout: '{"state":"available"}', stderr: '',
      },
      'ps -Ao pid,comm,args': { status: 0, stdout: `1234 ${cmd} --flag\n`, stderr: '' },
      'sw_vers -productVersion': { status: 0, stdout: '27.2.0\n', stderr: '' },
    })
    const result = detectModlerHost({
      env: { PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      uid: 501,
      runner: fake.run,
      exists: (p) => p === cmd || String(p).includes('modler-mcp-diagnose'),
      lstat: () => ({ isSocket: () => true }),
      readFile: () => 'version = "0.1.0"\n',
      mcpProbe: () => ({
        status: 'AVAILABLE', code: 'ok', message: 'inspect_scene summary returned live scene state',
        command: 'modler-mcp --profile compact (stdio JSON-RPC initialize + tools/call inspect_scene {query:{kind:"summary"}})',
        serverInfo: { name: 'lowpoly-modler', version: '0.1.0' },
        buildIdentity: null, revision: 9,
      }),
      rendererProbe: () => ({
        status: 'MEASURED', observedFromHost: true, context: 'webgl2',
        vendor: 'Apple', renderer: 'WebKit WebGL', unmaskedVendor: 'Apple', unmaskedRenderer: RENDERER,
      }),
    })
    expect(result.status).toBe('AVAILABLE')
    expect(result.hostVerified).toBe(true)
    expect(result.reasons).toEqual([])
    expect(result.gpuClaim).toBe(RENDERER)
    expect(result.binary.observedVersion).toBe('0.1.0')
    expect(result.renderer.unmaskedRenderer).toBe(RENDERER)
  })

  it('never promotes a renderer string when MCP reports app-unavailable', () => {
    const result = detectModlerHost({
      env: { PATH: '/usr/bin:/bin' },
      platform: 'darwin',
      uid: 501,
      runner: fakeDetectionRunner().run,
      exists: () => false,
      lstat: () => { throw new Error('ENOENT') },
      readFile: () => 'version = "0.1.0"\n',
      mcpProbe: () => ({ status: 'UNAVAILABLE', code: 'app-unavailable', message: 'Modler is not running.', command: 'modler-mcp' }),
      rendererProbe: () => ({ status: 'MEASURED', observedFromHost: true, unmaskedRenderer: RENDERER }),
    })
    expect(result.status).toBe('UNAVAILABLE')
    expect(result.hostVerified).toBe(false)
    expect(result.gpuClaim).toBeNull()
    expect(result.renderer.status).toBe('UNAVAILABLE')
  })

  it('detect.mjs CLI --renderer-observation emits AVAILABLE with exact unmaskedRenderer', () => {
    const dir = mkdtempSync(join(tmpdir(), 'host-parity-renderer-'))
    try {
      const file = join(dir, 'renderer-observation.json')
      writeFileSync(file, JSON.stringify(LIVE_RENDERER_OBSERVATION), 'utf8')
      expect(parseRendererObservation(file)).toEqual(LIVE_RENDERER_OBSERVATION)
      expect(parseRendererObservation(JSON.stringify(LIVE_RENDERER_OBSERVATION))).toEqual(LIVE_RENDERER_OBSERVATION)
      expect(() => parseRendererObservation('{not-json')).toThrow(/valid JSON/u)

      const cli = runDetectCli(['--json', '--renderer-observation', file], {
        detect: (seam) => detectModlerHost({ ...liveDetectionSeams(), rendererObservation: seam.rendererObservation }),
      })
      expect(cli.exitCode).toBe(0)
      const parsed = JSON.parse(cli.text)
      expect(parsed.status).toBe('AVAILABLE')
      expect(parsed.hostVerified).toBe(true)
      expect(parsed.gpuClaim).toBe(RENDERER)
      expect(parsed.renderer.status).toBe('MEASURED')
      expect(parsed.renderer.unmaskedRenderer).toBe(RENDERER)
      expect(parsed.renderer.source).toBe('cli-renderer-observation')

      // Fail-closed: observation missing observedFromHost cannot promote to AVAILABLE.
      const badCli = runDetectCli(['--json', '--renderer-observation', JSON.stringify({ status: 'MEASURED', unmaskedRenderer: RENDERER })], {
        detect: (seam) => detectModlerHost({ ...liveDetectionSeams(), rendererObservation: seam.rendererObservation }),
      })
      expect(badCli.exitCode).toBe(2)
      expect(JSON.parse(badCli.text).status).toBe('UNAVAILABLE')
      expect(JSON.parse(badCli.text).gpuClaim).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('named-host parity runner (fail-closed)', () => {
  it('exits UNAVAILABLE with exact reasons when no host is detected and never invokes capture', () => {
    const written = {}
    let captureCalls = 0
    const host = {
      status: 'UNAVAILABLE',
      reasons: ['mcp-app-unavailable: app-unavailable — Modler is not running'],
      renderer: { status: 'UNAVAILABLE', unmaskedRenderer: null },
      detectionCommands: [...HOST_DETECTION_COMMANDS],
    }
    const { exitCode, report } = runHostParity({
      args: {},
      outDir: '/tmp/host-parity-unavailable-test',
      detect: () => host,
      capture: () => { captureCalls += 1; return makeMeasuredCaptureFixture() },
      writeFile: (path, text) => { written[path] = text },
    })
    expect(exitCode).toBe(EXIT_CODES.UNAVAILABLE)
    expect(captureCalls).toBe(0)
    expect(report.status).toBe('UNAVAILABLE')
    expect(report.hostVerified).toBe(false)
    expect(report.gpuClaim).toBeNull()
    expect(report.reasons.join('\n')).toContain('mcp-app-unavailable')
    expect(report.metrics.pixelDiff).toBe('UNAVAILABLE')
    expect(report.metrics.drawCalls).toBe('UNAVAILABLE')
    expect(report.metrics.missedFramesAt720p).toBe('UNAVAILABLE')
    expect(report.requiredHostInvocation.evaluate).toContain('runner.mjs')
    expect(report.promotionCriteria.length).toBeGreaterThanOrEqual(5)
    expect(Object.keys(written)[0]).toContain('unavailable-evidence.json')
  })

  it('fails closed when host exists but measured pixel evidence is missing', () => {
    const capture = makeMeasuredCaptureFixture()
    delete capture.frames
    const { exitCode, report } = runHostParity({
      args: {},
      detect: () => fakeHost(),
      capture: () => capture,
    })
    expect(exitCode).toBe(EXIT_CODES.FAIL)
    expect(report.status).toBe('FAIL')
    expect(report.evaluation.reason).toBe('host-capture-contract-failed')
    expect(report.evaluation.failures.join('\n')).toContain('missing frame capture')
    expect(report.gpuClaim).toBeNull()
    expect(report.conclusion).toContain('no reference echo accepted')
  })

  it('rejects headless reference echoes and synthetic sources', () => {
    const capture = makeMeasuredCaptureFixture()
    capture.echoOfHeadlessReference = true
    let result = evaluateHostParityCapture(capture, fakeHost())
    expect(result.pass).toBe(false)
    expect(result.failures.join('\n')).toContain('echoOfHeadlessReference=true')

    const capture2 = makeMeasuredCaptureFixture()
    capture2.frames[0].enabled.source = 'headless-reference'
    result = evaluateHostParityCapture(capture2, fakeHost())
    expect(result.pass).toBe(false)
    expect(result.failures.join('\n')).toContain('headless-reference')

    const capture3 = makeMeasuredCaptureFixture()
    capture3.headlessReferenceDigests = [result.frames[0]?.diff?.enabledDigest].filter(Boolean)
    // Compute the real digest of capture3 frame 239 to force an exact echo match.
    const { computePixelDiff: diffFn } = { computePixelDiff }
    const d = diffFn(capture3.frames[0].enabled, capture3.frames[0].disabled)
    capture3.headlessReferenceDigests = [d.enabledDigest]
    result = evaluateHostParityCapture(capture3, fakeHost())
    expect(result.pass).toBe(false)
    expect(result.failures.join('\n')).toContain('headless reference echo')
  })

  it('PASSes only with complete real measured host frames at all four pins', () => {
    const capture = makeMeasuredCaptureFixture()
    const { exitCode, report } = runHostParity({
      args: {},
      detect: () => fakeHost(),
      capture: () => capture,
    })
    expect(exitCode).toBe(EXIT_CODES.PASS)
    expect(report.status).toBe('PASS')
    expect(report.hostVerified).toBe(true)
    expect(report.gpuClaim).toBe(RENDERER)
    expect(Object.keys(report.evaluation.frames).map(Number).sort((a, b) => a - b)).toEqual([239, 240, 360, 816])
    expect(report.evaluation.failures).toEqual([])
    expect(report.metrics.missedFramesAt720p['816']).toBe(0)
    expect(report.metrics.drawCalls['816']).toEqual({ enabled: 96, disabled: 94 })
  })

  it('rejects violations of draw calls, missed frames, uniforms and beat measurements', () => {
    const capture = makeMeasuredCaptureFixture()
    capture.frames[2].enabled.drawCalls = 129
    capture.frames[2].missedFrames = 1
    capture.frames[3].uniforms.enabled.uTypedParams0X = 0
    capture.frames[1].measurements.reliefRatio = 1.05
    const result = evaluateHostParityCapture(capture, fakeHost())
    expect(result.pass).toBe(false)
    const all = result.failures.join('\n')
    expect(all).toContain('drawCalls 129 > 128')
    expect(all).toContain('missedFrames 1')
    expect(all).toContain('uTypedParams0X 0 != headless pin 3')
    expect(all).toContain('reliefRatio 1.05 < 1.2')
  })
})

describe('end-to-end detectModlerHost -> runner promotion path', () => {
  it('PASSes using real detectModlerHost output and complete measured host frames', () => {
    const detected = detectModlerHost({
      ...liveDetectionSeams(),
      rendererObservation: LIVE_RENDERER_OBSERVATION,
    })
    expect(detected.status).toBe('AVAILABLE')
    expect(detected.hostVerified).toBe(true)
    expect(detected.renderer.status).toBe('MEASURED')
    expect(detected.renderer.unmaskedRenderer).toBe(RENDERER)
    expect(detected.gpuClaim).toBe(RENDERER)

    const { exitCode, report } = runHostParity({
      args: {},
      detect: () => detected,
      capture: () => makeMeasuredCaptureFixture(),
    })
    expect(exitCode).toBe(EXIT_CODES.PASS)
    expect(report.status).toBe('PASS')
    expect(report.hostVerified).toBe(true)
    expect(report.detection).toBe(detected)
    expect(report.gpuClaim).toBe(RENDERER)
    expect(report.evaluation.failures).toEqual([])
    expect(report.metrics.pixelDiff['240'].beat).toBe('ignition-and-panel-relief')
    expect(report.metrics.drawCalls['816']).toEqual({ enabled: 96, disabled: 94 })
    expect(report.metrics.missedFramesAt720p['816']).toBe(0)
  })

  it('still fails closed on missing pixels or reference echo with a verified detected host', () => {
    const detected = detectModlerHost({
      ...liveDetectionSeams(),
      rendererObservation: LIVE_RENDERER_OBSERVATION,
    })
    const missing = makeMeasuredCaptureFixture()
    delete missing.frames[1].enabled
    const fail1 = runHostParity({ args: {}, detect: () => detected, capture: () => missing })
    expect(fail1.exitCode).toBe(EXIT_CODES.FAIL)
    expect(fail1.report.status).toBe('FAIL')
    expect(fail1.report.gpuClaim).toBeNull()

    const echo = makeMeasuredCaptureFixture()
    echo.echoOfHeadlessReference = true
    const fail2 = runHostParity({ args: {}, detect: () => detected, capture: () => echo })
    expect(fail2.exitCode).toBe(EXIT_CODES.FAIL)
    expect(fail2.report.status).toBe('FAIL')
    expect(fail2.report.evaluation.failures.join('\n')).toContain('echoOfHeadlessReference=true')
  })
})
