import { describe, expect, it } from 'vitest'
import { mkdtempSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runUnrealProbe } from './runner.mjs'
import { buildFixture } from './fixture.mjs'

const fixture = buildFixture()

function availableDetection() {
  return {
    detectionVersion: 'unreal-probe-detect@1',
    status: 'AVAILABLE',
    platform: 'darwin',
    checks: [{ method: 'env-pin', command: 'test -f "<fake>"', result: 'found', target: '<fake>' }],
    editorPath: '/fake/UnrealEditor',
    editorCmdPath: '/fake/UnrealEditor-Cmd',
    version: { engineVersion: '5.5.4', source: 'fake' },
    pythonPlugin: { available: true },
    importPath: { preferred: 'interchange-gltf', interchangeAvailable: true },
  }
}

function unavailableDetection() {
  return {
    detectionVersion: 'unreal-probe-detect@1',
    status: 'UNAVAILABLE',
    platform: 'darwin',
    checks: [{ method: 'path', command: 'command -v UnrealEditor-Cmd', result: 'missing', status: 1 }],
    version: null,
    editorPath: null,
    editorCmdPath: null,
    pythonPlugin: null,
    importPath: null,
    reason: 'No Unreal binary found',
  }
}

/**
 * Fake host simulator. `observedFromEditor: false` produces genuinely
 * unmeasured (null) channels, mirroring the repaired Python template's
 * no-reference-echo behavior.
 */
function makeHostRunner({
  failPosition = 0,
  omitReport = false,
  broken = false,
  unaddressableMarker = false,
  missingFraming = false,
  extraExclusions = [],
} = {}) {
  const calls = []
  const run = (executable, args, options = {}) => {
    calls.push({ executable, args, env: options.env })
    if (omitReport) return { status: 3, stdout: 'fatal: no report', stderr: 'editor crashed' }
    const reportPath = options.env.UNREAL_PROBE_REPORT
    const exclusions = [...extraExclusions]
    const variants = {}
    for (const label of ['Original', 'Retimed']) {
      const ref = label === 'Original' ? fixture.original.reference : fixture.retimed.reference
      const samples = ref.samples.map((s, i) => {
        if (unaddressableMarker) {
          exclusions.push({
            scope: 'pose-sample', variant: label, sampleId: s.sampleId,
            reason: 'imported MarkerXYZ actor not addressable in editor world; no reference echo allowed',
          })
          return {
            sampleId: s.sampleId, outputFrame: s.outputFrame,
            positionCm: null, rotation: null, positionErrorCm: null,
            aimErrorDegrees: null, framingErrorPixels: null,
            observedFromEditor: false, editorSeekOk: false,
          }
        }
        return {
          sampleId: s.sampleId, outputFrame: s.outputFrame,
          positionCm: { ...s.markerCm, x: s.markerCm.x + (i === 0 ? failPosition : 0) },
          rotation: s.rotationUnreal,
          positionErrorCm: i === 0 ? Math.abs(failPosition) : 0,
          aimErrorDegrees: 0.05,
          framingErrorPixels: missingFraming ? null : 0.25,
          observedFromEditor: true, editorSeekOk: true,
        }
      })
      if (missingFraming) {
        exclusions.push({ scope: 'framing-measurement', variant: label, reason: 'viewport projection unavailable' })
      }
      const events = ref.events.map((e, i) => ({
        eventId: e.eventId, outputFrame: e.outputFrame, dispatchOrder: i,
        keyHandle: 'MovieSceneEventKey_' + i, readbackOk: true,
      }))
      const cutSections = (label === 'Original' ? fixture.original.shot.cuts : fixture.retimed.shot.cuts).map((c) => ({
        startFrame: c.outputFrame, endFrameExclusive: c.spanEndOutputFrameExclusive,
        observedBindingId: 'guid-' + c.cameraId,
      }))
      variants[label] = {
        import: { path: 'interchange-gltf', results: ['/Game/UnrealProbe/model'] },
        sequence: {
          assetPath: '/Game/UnrealProbe/' + label + '/LS_UnrealProbe_' + label,
          cameraBindings: [
            { bindingId: 'guid-cam-wide', displayName: 'CamWide', boundActors: ['UnrealProbe_cam_wide'] },
            { bindingId: 'guid-cam-close', displayName: 'CamClose', boundActors: ['UnrealProbe_cam_close'] },
          ],
          cutSections,
          eventKeys: events,
        },
        instances: {
          importedAssetPaths: ['/Game/UnrealProbe/model'],
          sharedAssetPath: '/Game/UnrealProbe/model',
          actors: [
            { instanceId: 'inst-source', observedMeshAssetPath: '/Game/UnrealProbe/model', observedBindingId: 'guid-inst-source', bindingInSequenceReadback: true },
            { instanceId: 'inst-copy', observedMeshAssetPath: '/Game/UnrealProbe/model', observedBindingId: 'guid-inst-copy', bindingInSequenceReadback: true },
          ],
          sharedAssetOk: true,
          distinctBindingsOk: true,
        },
        comparison: {
          source: !unaddressableMarker ? 'host' : 'contract-only',
          hostVerified: !unaddressableMarker,
          allMeasuredInEditor: !unaddressableMarker,
          variant: label,
          samples,
          events,
          pass: !unaddressableMarker && !missingFraming && failPosition === 0,
        },
      }
    }
    const allMeasured = Object.values(variants).every((v) => v.comparison.hostVerified === true)
    const report = {
      hostStatus: 'AVAILABLE',
      hostVerified: allMeasured && exclusions.length === 0,
      probeTemplate: 'ue_probe_template.py@1',
      versions: { engineVersion: '5.5.4', importerVersion: 'interchange@5.5.4', pluginVersions: { PythonScriptPlugin: '5.5.4' } },
      importPath: { path: 'interchange-gltf', results: ['/Game/UnrealProbe/model'] },
      variants,
      sourceMutation: { before: {}, after: {}, unchanged: true },
      apiWarnings: [],
      exclusions,
      errors: broken ? ['fake host error'] : [],
      disposed: true,
    }
    writeFileSync(reportPath, JSON.stringify(report) + '\n', 'utf8')
    return { status: 0, stdout: 'log', stderr: '' }
  }
  return { calls, run }
}

describe('Unreal D7 runner', () => {
  it('emits explicit UNAVAILABLE evidence with exact checks and never invokes an editor', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'unreal-probe-unavail-'))
    try {
      const fakeRunner = makeHostRunner()
      const result = runUnrealProbe({ outDir, detect: unavailableDetection, runner: fakeRunner.run })
      expect(result.status).toBe('UNAVAILABLE')
      expect(result.exitCode).toBe(2)
      expect(result.hostVerified).toBe(false)
      expect(result.contract.source).toBe('contract-only')
      expect(result.contract.comparison.status).toBe('UNVERIFIED')
      expect(result.contract.cuts.sections).toHaveLength(2)
      expect(result.contract.events.keys).toHaveLength(4)
      expect(result.contract.instances.duplicates[0].instanceCount).toBe(2)
      expect(fakeRunner.calls).toHaveLength(0)
      expect(existsSync(join(outDir, 'unavailable-evidence.json'))).toBe(true)
      expect(result.fixtureFiles.find((f) => f.path === 'model.glb').sha256).toBe(result.fixtureSha256)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  it('records real host version, clean import +4 s reimport, instance identity and no source mutation on PASS', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'unreal-probe-pass-'))
    try {
      const fakeRunner = makeHostRunner()
      const result = runUnrealProbe({ outDir, detect: availableDetection, runner: fakeRunner.run })
      expect(result.status).toBe('PASS')
      expect(result.exitCode).toBe(0)
      expect(result.hostVerified).toBe(true)
      expect(result.measured.editorVersion).toBe('5.5.4')
      expect(result.measured.importerPath).toBe('interchange-gltf')
      expect(result.measured.sourceUnchanged).toBe(true)
      expect(result.measured.duplicateInstances.sharedAssetOk).toBe(true)
      expect(result.measured.duplicateInstances.distinctBindingsOk).toBe(true)
      expect(result.measured.variants.Original.pass).toBe(true)
      expect(result.measured.variants.Retimed.pass).toBe(true)
      expect(result.measured.retimedEventCheck.ok).toBe(true)
      expect(fakeRunner.calls).toHaveLength(1)
      expect(fakeRunner.calls[0].args.some((a) => a.startsWith('-ExecutePythonScript=') && a.endsWith('ue_probe_template.py'))).toBe(true)
      expect(result.exclusions).toEqual([])
      expect(result.blockingExclusions).toEqual([])
      expect(result.measurementGaps).toEqual([])
      expect(existsSync(join(outDir, 'probe-evidence.json'))).toBe(true)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  it('reports measured FAIL on pose error beyond threshold', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'unreal-probe-fail-'))
    try {
      const fakeRunner = makeHostRunner({ failPosition: 0.5 })
      const result = runUnrealProbe({ outDir, detect: availableDetection, runner: fakeRunner.run })
      expect(result.status).toBe('FAIL')
      expect(result.exitCode).toBe(1)
      expect(result.hostVerified).toBe(false)
      expect(result.measured.variants.Original.pass).toBe(false)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  it('refuses PASS and hostVerified when marker is unaddressable (no reference echo)', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'unreal-probe-unaddr-'))
    try {
      const fakeRunner = makeHostRunner({ unaddressableMarker: true })
      const result = runUnrealProbe({ outDir, detect: availableDetection, runner: fakeRunner.run })
      expect(result.status).not.toBe('PASS')
      expect(result.exitCode).not.toBe(0)
      expect(result.hostVerified).toBe(false)
      expect(result.blockingExclusions.some((e) => e.scope === 'pose-sample')).toBe(true)
      expect(result.measurementGaps.length).toBeGreaterThan(0)
      expect(result.measured.variants.Original.pass).toBe(false)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  it('refuses PASS and hostVerified when framing is unmeasured', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'unreal-probe-noframing-'))
    try {
      const fakeRunner = makeHostRunner({ missingFraming: true })
      const result = runUnrealProbe({ outDir, detect: availableDetection, runner: fakeRunner.run })
      expect(result.status).not.toBe('PASS')
      expect(result.exitCode).not.toBe(0)
      expect(result.hostVerified).toBe(false)
      expect(result.blockingExclusions.some((e) => e.scope === 'framing-measurement')).toBe(true)
      expect(result.measurementGaps.some((g) => g.reason.includes('pose/aim/framing'))).toBe(true)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  it('refuses PASS and hostVerified on camera cut binding-id or duplicate-instance exclusions', () => {
    for (const scope of ['camera-cut-binding-id', 'camera-cuts', 'event-track', 'duplicate-instances']) {
      const outDir = mkdtempSync(join(tmpdir(), 'unreal-probe-excl-'))
      try {
        const fakeRunner = makeHostRunner({ extraExclusions: [{ scope, reason: 'readback unavailable on this editor version' }] })
        const result = runUnrealProbe({ outDir, detect: availableDetection, runner: fakeRunner.run })
        expect(result.status).not.toBe('PASS')
        expect(result.exitCode).not.toBe(0)
        expect(result.hostVerified).toBe(false)
        expect(result.blockingExclusions.some((e) => e.scope === scope)).toBe(true)
      } finally {
        rmSync(outDir, { recursive: true, force: true })
      }
    }
  })

  it('reports ERROR when a detected host produces no structured report', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'unreal-probe-error-'))
    try {
      const fakeRunner = makeHostRunner({ omitReport: true })
      const result = runUnrealProbe({ outDir, detect: availableDetection, runner: fakeRunner.run })
      expect(result.status).toBe('ERROR')
      expect(result.exitCode).toBe(3)
      expect(result.hostVerified).toBe(false)
      expect(existsSync(join(outDir, 'error-evidence.json'))).toBe(true)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })
})
