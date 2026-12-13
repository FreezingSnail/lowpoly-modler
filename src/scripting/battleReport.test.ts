import { writeFileSync } from 'node:fs'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import { createProject } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'
import { runMeridianRecipe } from './meridianRecipe'
import {
  buildBattleReviewReport,
  collectBattleReviewEvidence,
} from './battleReport'

/**
 * B02 end-to-end modeling recipe: drives a disposable blank project
 * through the published D03 examples (stable ids) with the real live
 * editor API, verifying marker, animation, paint and depth, then
 * captures two physical-camera views, a native snapshot and an
 * animated GLB. Costs are recorded with the B01 event recorder and
 * written to scripts/benchmark/meridian-recipe-report.json.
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

/** Minimal renderer seam (following weevilWorkflow): angle + texel signature. */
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


describe('battle review report (B03)', () => {
  it('collects measured evidence, flags discrepancies, and separates reviewer signoff', async () => {
    const session = new EditorSession(
      createProject({ id: 'project-b03', name: 'B03 battle' }),
    )
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () =>
          new StubRenderer() as unknown as THREE.WebGLRenderer,
      },
    })
    const outcome = await runMeridianRecipe(api, session, () => {})
    const evidence = await collectBattleReviewEvidence(api, session, outcome)
    const report = buildBattleReviewReport(evidence)

    // Measured evidence: camera images hashed, silhouettes counted.
    expect(report.measured.cameraImages.length).toBeGreaterThanOrEqual(4)
    for (const image of report.measured.cameraImages) {
      expect(image.byteLength).toBeGreaterThan(0)
      expect(image.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(Object.keys(report.measured.silhouettes.counts).sort()).toEqual([
      'example-drum',
      'example-marker',
      'example-tip',
    ])
    expect(report.measured.silhouettes.sampleWidth).toBeLessThanOrEqual(256)
    expect(report.measured.counts.parts).toBe(3)
    expect(report.measured.nativeProof.byteLength).toBeGreaterThan(0)
    expect(report.measured.glbProof.animations).toContain('Example spin')

    // Endpoint equality + signed clip targets from spatial samples.
    expect(report.measured.endpointEquality.markerStatic).toBe(true)
    expect(report.measured.endpointEquality.forearmAnimated).toBe(true)
    expect(report.measured.signedClipTargets.map((t: any) => t.nodeId)).toContain(
      'example-forearm',
    )

    // Discrepancy flags: animated group flagged; nothing missing here.
    expect(report.flags).toContainEqual(
      expect.objectContaining({ kind: 'animated-group', target: 'example-forearm' }),
    )
    expect(report.flags.filter((f: any) => f.kind === 'missing')).toEqual([])

    // Reviewer signoff is separate and starts unrecorded.
    expect(report.reviewerScores.criteria).toHaveLength(7)
    expect(report.reviewerScores.criteria.every((c: any) => c.verdict === null)).toBe(true)
    expect(report.measured).not.toHaveProperty('reviewerScores')

    const reportPath = new URL(
      '../../scripts/benchmark/battle-review-report.json',
      import.meta.url,
    )
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
    console.log(`battle-review-report: ${reportPath.pathname}`)
  })

  it('pure builder flags missing, obscured and clipped fighters from evidence', () => {
    const report = buildBattleReviewReport({
      outcome: minimalOutcome(),
      visibility: {
        sampleWidth: 64,
        sampleHeight: 64,
        counts: { 'part-gone': 0, 'part-half': 10, 'part-full': 20 },
        silhouettes: { 'part-gone': 30, 'part-half': 20, 'part-full': 20 },
        visibility: {
          'part-gone': { visiblePixels: 0, silhouettePixels: 30, visibilityRatio: 0, approximate: false },
          'part-half': { visiblePixels: 10, silhouettePixels: 20, visibilityRatio: 0.5, approximate: false },
          'part-full': { visiblePixels: 20, silhouettePixels: 20, visibilityRatio: 1, approximate: false },
        },
        caveats: [],
      },
      screenLayout: [
        { nodeId: 'part-gone', nodeKind: 'part', rect: null, clipped: true },
        { nodeId: 'part-half', nodeKind: 'part', rect: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 }, clipped: true },
        { nodeId: 'part-full', nodeKind: 'part', rect: { x: 0.4, y: 0.4, width: 0.2, height: 0.2 }, clipped: false },
      ],
      contactSheet: { cells: [{ view: 'front' }], width: 64, height: 64, png: 'iVBORw==' },
      frameCompare: { cells: [{ frame: 0 }, { frame: 12 }], width: 64, height: 64, png: 'iVBORw==' },
      counts: { parts: 3, groups: 1, faces: 18, clips: 1, textures: 1 },
      scoringSheet: minimalScoringSheet(),
    } as never)
    expect(report.flags).toContainEqual(
      expect.objectContaining({ kind: 'missing', target: 'part-gone' }),
    )
    expect(report.flags).toContainEqual(
      expect.objectContaining({ kind: 'obscured', target: 'part-half' }),
    )
    expect(report.flags).toContainEqual(
      expect.objectContaining({ kind: 'clipped', target: 'part-gone' }),
    )
    expect(report.flags).toContainEqual(
      expect.objectContaining({ kind: 'clipped', target: 'part-half' }),
    )
    expect(report.flags.filter((f: any) => f.target === 'part-full')).toEqual([])
  })
})

function minimalOutcome(): never {
  const bytes = new Uint8Array([137, 80, 78, 71])
  const png = btoa(String.fromCharCode(...bytes))
  const sample = (x: number) => ({
    worldPivot: { x, y: 0, z: 0 },
    basis: {
      x: { x: 1, y: 0, z: 0 },
      y: { x: 0, y: 1, z: 0 },
      z: { x: 0, y: 0, z: 1 },
    },
  })
  return {
    facePaint: { texture: null, paintBounds: null },
    spatialForearmFrame0: sample(0),
    spatialForearmFrame12: sample(1),
    spatialMarkerFrame0: sample(5),
    spatialMarkerFrame12: sample(5),
    viewA: { png, viewMatrix: [] },
    viewB: { png, viewMatrix: [] },
    markerDepth: 1,
    drumDepth: 2,
    snapshotBytes: bytes,
    glbBytes: minimalGlb(),
  } as never
}

function minimalGlb(): Uint8Array {
  const json = new TextEncoder().encode(
    JSON.stringify({ asset: { version: '2.0' }, nodes: [], animations: [], materials: [] }),
  )
  const paddedJson = new Uint8Array(Math.ceil(json.length / 4) * 4)
  paddedJson.set(json)
  const bytes = new Uint8Array(12 + 8 + paddedJson.length)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, bytes.byteLength, true)
  view.setUint32(12, paddedJson.length, true)
  view.setUint32(16, 0x4e4f534a, true)
  bytes.set(paddedJson, 20)
  return bytes
}

function minimalScoringSheet(): never {
  return {
    criteria: [{ id: 'station-dominance', label: 'Station dominance' }],
    requiredReviews: ['front'],
    checks: [{ id: 'eight-fighters', label: 'Eight fighters' }],
  } as never
}
