import { writeFileSync } from 'node:fs'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import { createProject } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import { runMeridianRecipe } from './meridianRecipe'
import {
  buildMeridianWalkthroughReport,
  collectMeridianWalkthroughEvidence,
  type MeridianWalkthroughEvidence,
} from './meridianWalkthrough'
import type { BattleReviewReport } from './battleReport'

/**
 * B04 source-free walkthrough: a second operator follows the published
 * instructions (docs/desktop-mcp.md) against a disposable blank project
 * using only the public tools, then compares the run to the historical
 * baseline, shows every required view, and verifies native reload and
 * GLB motion. This suite drives the B02 recipe + B03 report machinery
 * on the disposable fixture session (never a personal project) and
 * writes scripts/benchmark/meridian-walkthrough-report.json.
 */

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number

  constructor(data: Uint8ClampedArray | number[]) {
    this.data =
      data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = 1
    this.height = 1
  }
}

class TestCanvas {
  width = 1
  height = 1

  getContext(): {
    translate: () => void
    scale: () => void
    putImageData: () => void
  } {
    return {
      translate: () => {},
      scale: () => {},
      putImageData: () => {},
    }
  }

  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    callback(new Blob([new Uint8Array([137, 80, 78, 71])], { type: mimeType }))
  }
}

class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null

  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}

/** Minimal renderer seam (following battleReport): angle + texel signature. */
class StubRenderer {
  outputColorSpace = ''
  private angle = 0
  private signature = 0

  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  dispose(): void {}
  forceContextLoss(): void {}

  render(scene: THREE.Scene): void {
    const pivot = scene.getObjectByName('TurntablePivot')
    this.angle = THREE.MathUtils.radToDeg(pivot?.rotation.y ?? 0)
    let signature = 0
    scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return
      signature = (signature * 31 + 7) % 251
      const materials = Array.isArray(object.material)
        ? object.material
        : [object.material]
      for (const candidate of materials) {
        const material = candidate as THREE.ShaderMaterial
        const texture = material.uniforms?.uMap?.value as
          | THREE.DataTexture
          | undefined
        const data = (texture?.image as { data?: Uint8Array } | undefined)?.data
        if (data === undefined) continue
        for (let index = 0; index < data.length; index += 1) {
          signature = (signature * 31 + data[index]) % 251
        }
      }
    })
    this.signature = signature
  }

  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = Math.round(this.angle) % 256
      out[offset + 1] = this.signature
      out[offset + 2] = 80
      out[offset + 3] = 255
    }
  }
}

beforeAll(() => {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({
    width: 1,
    height: 1,
    close: () => {},
  }))
})

afterAll(() => {
  vi.unstubAllGlobals()
})

function makeApi(session: EditorSession) {
  return createLiveEditorApi({
    session,
    renderOptions: {
      rendererFactory: () =>
        new StubRenderer() as unknown as THREE.WebGLRenderer,
    },
  })
}

describe('meridian walkthrough (B04)', () => {
  it('publishes required-view, baseline, reload and GLB-motion evidence over the recipe session', async () => {
    const session = new EditorSession(
      createProject({ id: 'project-b04', name: 'B04 walkthrough' }),
    )
    const api = makeApi(session)
    const events: Record<string, unknown>[] = []
    const outcome = await runMeridianRecipe(api, session, (event) => {
      events.push(event)
    })
    const recorderSpecifier = '../../scripts/benchmark/event-recorder.mjs'
    const recorder = (await import(recorderSpecifier)) as {
      buildReport: (events: unknown, historical: unknown) => { summary: unknown }
    }
    const recipeReport = recorder.buildReport(events, {
      parts: 435,
      groups: 29,
      faces: 4992,
      clipFrames: 2880,
      clipFps: 24,
      latencyMs: null,
      totalCalls: null,
    })

    const evidence = await collectMeridianWalkthroughEvidence(
      api,
      session,
      outcome,
      { recipeSummary: recipeReport.summary },
    )
    const report = buildMeridianWalkthroughReport(evidence)

    // Every required view is shown with hashed evidence.
    expect(report.requiredViews.map((view) => view.id)).toEqual([
      'front',
      'three-quarter',
      'end',
      'isolated-craft',
      'registered-quarter-cycle',
    ])
    for (const view of report.requiredViews) {
      expect(view.present, view.id).toBe(true)
      expect(view.sha256, view.id).toMatch(/^[0-9a-f]{64}$/)
    }

    // Comparison to the historical baseline; unknown values stay unavailable.
    expect(report.baselineComparison.historical).toMatchObject({
      parts: 435,
      groups: 29,
      faces: 4992,
      clipFrames: 2880,
      latencyMs: null,
      totalCalls: null,
    })
    expect(report.baselineComparison.measured.parts).toBe(3)
    expect(report.baselineComparison.measured.faces).toBe(21)
    expect(report.baselineComparison.unavailable).toContain('latencyMs')
    expect(report.baselineComparison.unavailable).toContain('totalCalls')
    expect((report.runMetrics?.summary as { calls: number }).calls).toBe(12)

    // Native reload verified from the snapshot bytes; paint reopens.
    expect(report.nativeReload.verified).toBe(true)
    expect(report.nativeReload.parts).toBe(3)
    expect(report.nativeReload.clips).toBe(1)
    expect(report.nativeReload.paintReopened).toBe(true)

    // GLB motion: named animation, rotation channel, positive duration.
    expect(report.glbMotion.animations).toHaveLength(1)
    expect(report.glbMotion.animations[0]?.name).toBe('Example spin')
    expect(report.glbMotion.animations[0]?.maxTimeSeconds).toBeGreaterThan(0)
    expect(
      report.glbMotion.animations[0]?.channels.map((c) => c.targetNode),
    ).toContain('Example forearm')

    // Brief checks: pipeline-measurable checks get measured verdicts;
    // battle-content counts are never inferred from the fixture.
    const byId = new Map(report.briefChecks.map((check) => [check.id, check]))
    expect(byId.get('station-only-motion')?.measuredStatus).toBe('pass')
    expect(byId.get('reopenable-paint')?.measuredStatus).toBe('pass')
    expect(byId.get('closure')?.measuredStatus).toBe('pass')
    expect(byId.get('three-frigates')?.measuredStatus).toBe(
      'not-applicable-fixture',
    )
    expect(byId.get('hull-ratio')?.measuredStatus).toBe(
      'not-applicable-fixture',
    )

    // Human signoff stays separate and unrecorded; battle content unverified.
    expect(report.reviewerScores.criteria.every((c) => c.verdict === null)).toBe(
      true,
    )
    expect(report.verdict).toEqual({
      requiredViewsComplete: true,
      nativeReloadVerified: true,
      glbMotionVerified: true,
      pipelineVerifiable: true,
      battleContentVerified: false,
    })
    expect(report.limitations.length).toBeGreaterThan(0)
    // Sanitized B01 boundary: no payloads, no private paths in the report.
    const serialized = JSON.stringify(report)
    expect(serialized).not.toContain('/Users/')

    const reportPath = new URL(
      '../../scripts/benchmark/meridian-walkthrough-report.json',
      import.meta.url,
    )
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
    console.log(`meridian-walkthrough-report: ${reportPath.pathname}`)
  })

  it('pure builder flags a missing end view and failed reload', () => {
    const report = buildMeridianWalkthroughReport(minimalEvidence())
    const end = report.requiredViews.find((view) => view.id === 'end')
    expect(end?.present).toBe(false)
    expect(end?.sha256).toBeNull()
    expect(report.flags).toContainEqual(
      expect.objectContaining({ kind: 'missing-required-view', target: 'end' }),
    )
    expect(report.nativeReload.verified).toBe(false)
    expect(
      report.briefChecks.find((check) => check.id === 'reopenable-paint')
        ?.measuredStatus,
    ).toBe('fail')
    expect(report.verdict.pipelineVerifiable).toBe(false)
    expect(report.verdict.battleContentVerified).toBe(false)
  })
})

function minimalBattleReport(): BattleReviewReport {
  const image = { width: 64, height: 64, byteLength: 4, sha256: 'a'.repeat(64) }
  return {
    schemaVersion: 1,
    kind: 'battle-review-report',
    measured: {
      cameraImages: [
        { label: 'viewA', ...image },
        { label: 'viewB', ...image },
        { label: 'contact-sheet', ...image },
        { label: 'frame-compare', ...image },
      ],
      silhouettes: {
        sampleWidth: 64,
        sampleHeight: 64,
        counts: {},
        silhouettes: {},
        visibility: {},
        caveats: [],
      },
      screenLayout: [],
      counts: { parts: 0, groups: 0, faces: 0, clips: 0, textures: 0 },
      endpointEquality: { markerStatic: true, forearmAnimated: false },
      signedClipTargets: [],
      nativeProof: { byteLength: 4, sha256: 'b'.repeat(64) },
      glbProof: {
        byteLength: 4,
        sha256: 'c'.repeat(64),
        nodes: [],
        animations: [],
        materials: [],
      },
    },
    flags: [],
    reviewerScores: {
      criteria: [{ id: 'station-dominance', label: 'Station dominance', verdict: null }],
      requiredReviews: ['front'],
      checks: [
        { id: 'three-frigates', label: 'Three frigates', verdict: null },
        { id: 'station-only-motion', label: 'Station-only motion', verdict: null },
        { id: 'closure', label: 'Closed solid geometry', verdict: null },
        { id: 'reopenable-paint', label: 'Reopenable paint', verdict: null },
      ],
    },
  }
}

function minimalEvidence(): MeridianWalkthroughEvidence {
  return {
    battleReport: minimalBattleReport(),
    frameCompareCells: [{ frame: 0 }],
    clip: { id: 'example-spin', endFrame: 48 },
    endView: null,
    isolatedRenders: [],
    reload: {
      verified: false,
      byteLength: 0,
      sha256: null,
      parts: 0,
      groups: 0,
      clips: 0,
      textures: 0,
      paintReopened: false,
      facesStructurallyValid: false,
    },
    glbMotion: { animations: [] },
    prompt: { chars: 0, sha256: null },
    historical: {
      parts: 435,
      groups: 29,
      faces: 4992,
      clipFrames: 2880,
      clipFps: 24,
      latencyMs: null,
      totalCalls: null,
    },
    recipeSummary: null,
  }
}
