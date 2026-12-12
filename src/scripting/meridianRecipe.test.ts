import { readFileSync, writeFileSync } from 'node:fs'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import { createProject, type ProjectDocument } from '../editor/document'
import { EditorSession } from '../editor/session'
import { decodeProjectArchive } from '../storage/projectArchive'
import { createLiveEditorApi } from './liveEditorApi'
import { runMeridianRecipe } from './meridianRecipe'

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

function parseGlbJson(bytes: Uint8Array): Record<string, any> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  expect(view.getUint32(8, true)).toBe(bytes.byteLength)
  let offset = 12
  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    if (type === 0x4e4f534a) {
      return JSON.parse(
        new TextDecoder().decode(bytes.subarray(offset + 8, offset + 8 + length)).replace(/\0+$/u, ''),
      ) as Record<string, any>
    }
    offset += 8 + length
  }
  throw new Error('GLB is missing its JSON chunk')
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

describe('B02 meridian recipe (end-to-end)', () => {
  it('runs the published examples on a blank project and verifies marker, animation, paint and depth', async () => {
    const session = new EditorSession(
      createProject({ id: 'project-b02-recipe', name: 'B02 recipe' }),
    )
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () =>
          new StubRenderer() as unknown as THREE.WebGLRenderer,
      },
    })

    const events: Array<Record<string, unknown>> = []
    const record = (event: Record<string, unknown>) => {
      events.push(event)
    }
    const outcome = await runMeridianRecipe(api, session, record)

    // Costs via the B01 recorder (byte counts + times only, no payloads).
    const recorderSpecifier = '../../scripts/benchmark/event-recorder.mjs'
    const recorderModule = (await import(
      /* @vite-ignore */ recorderSpecifier
    )) as unknown as {
      createEventRecorder: (options?: { now?: () => number }) => {
        record: (event: Record<string, unknown>) => void
        report: (historical?: unknown) => unknown
      }
      formatReport: (report: never) => string
    }
    const recorder = recorderModule.createEventRecorder()
    for (const event of events) recorder.record(event)
    const scoring = JSON.parse(
      readFileSync(
        new URL('../../scripts/benchmark/meridian-scoring-sheet.json', import.meta.url),
        'utf8',
      ),
    ) as { historicalBaseline: unknown }
    const report = recorder.report(scoring.historicalBaseline)
    const reportPath = new URL(
      '../../scripts/benchmark/meridian-recipe-report.json',
      import.meta.url,
    )
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
    console.log(recorderModule.formatReport(report as never))
    console.log(`meridian-recipe-report: ${reportPath.pathname}`)

    expect(session.revision).toBe(3)
    const document: ProjectDocument = session.document

    // Static marker: present, unanimated, untouched by clip sampling.
    const marker = document.parts.find((part) => part.id === 'example-marker')
    expect(marker).toBeDefined()
    expect(marker!.position).toEqual({ x: 2.5, y: 0.5, z: 3 })
    expect(
      document.clips[0].tracks.some((track) => track.nodeId === 'example-marker'),
    ).toBe(false)

    // Animation: named clip exists with rotation keys baked on the child group.
    const clip = document.clips.find((candidate) => candidate.id === 'example-spin')
    expect(clip).toMatchObject({ name: 'Example spin', endFrame: 48, loop: true })
    const track = clip!.tracks.find((candidate) => candidate.nodeId === 'example-forearm')
    expect(track).toBeDefined()
    expect(track!.keys.map((key) => key.frame)).toEqual([0, 12, 24, 36, 48])
    const forearmAt0 = outcome.spatialForearmFrame0
    const forearmAt12 = outcome.spatialForearmFrame12
    expect(forearmAt0.basis.x!.x).toBeCloseTo(1, 6)
    expect(forearmAt12.basis.x!.z).toBeCloseTo(-1, 6)
    expect(outcome.spatialMarkerFrame12.worldPivot).toEqual(
      outcome.spatialMarkerFrame0.worldPivot,
    )

    // Paint: octagonal cylinder side faceRef is mapped with stripe texels.
    const paint = outcome.facePaint
    expect(paint.texture).not.toBeNull()
    expect(typeof paint.texture!.slot).toBe('number')
    expect(paint.paintBounds).not.toBeNull()
    const texture = document.textures.find(
      (candidate) => candidate.id === paint.texture!.textureId,
    )
    expect(texture).toBeDefined()
    let stripeTexels = 0
    for (let i = 0; i < texture!.pixels.length; i += 4) {
      if (
        texture!.pixels[i] === 220 &&
        texture!.pixels[i + 1] === 120 &&
        texture!.pixels[i + 2] === 20
      ) {
        stripeTexels += 1
      }
    }
    expect(stripeTexels).toBeGreaterThan(0)

    // Depth: two physical views differ (camera pose + view matrix; the
    // stub renderer's pivot stays unrotated in physical mode, so PNG
    // bytes legitimately match — pose/matrices are the differ signal).
    expect(outcome.viewA.camera!.position).not.toEqual(outcome.viewB.camera!.position)
    expect(outcome.viewA.viewMatrix).not.toEqual(outcome.viewB.viewMatrix)
    expect(outcome.markerDepth).toBeLessThan(outcome.drumDepth)

    // Native snapshot round-trips the recipe scene.
    const snapshot = decodeProjectArchive(outcome.snapshotBytes)
    expect(snapshot.parts.map((part) => part.id)).toEqual(
      expect.arrayContaining(['example-tip', 'example-drum', 'example-marker']),
    )
    expect(snapshot.clips.map((candidate) => candidate.id)).toContain('example-spin')

    // Animated GLB: drum + marker meshes and the named spin animation.
    const glb = parseGlbJson(outcome.glbBytes)
    const nodeNames: string[] = (glb.nodes ?? [])
      .map((node: Record<string, any>) => node.name)
      .filter((name: unknown): name is string => typeof name === 'string')
    expect(nodeNames).toEqual(
      expect.arrayContaining(['Example drum', 'Example marker']),
    )
    const animation = (glb.animations ?? []).find(
      (candidate: Record<string, any>) => candidate.name === 'Example spin',
    )
    expect(animation).toBeDefined()
    expect(animation.channels.length).toBeGreaterThan(0)
  })

  it('refuses to run on a dirty or non-blank project without mutating it', async () => {
    const start = createProject({ id: 'project-b02-dirty', name: 'B02 dirty' })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({
      session,
      renderOptions: {
        rendererFactory: () =>
          new StubRenderer() as unknown as THREE.WebGLRenderer,
      },
    })
    const seeded = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          partId: 'example-seed',
          primitive: 'box',
          position: { x: 0, y: 0.5, z: 0 },
        },
      ],
    })
    expect(seeded.ok).toBe(true)
    const before = session.document

    await expect(runMeridianRecipe(api, session, () => {})).rejects.toThrowError(
      /refusing/i,
    )
    expect(session.document).toBe(before)
    expect(session.revision).toBe(1)
  })
})
