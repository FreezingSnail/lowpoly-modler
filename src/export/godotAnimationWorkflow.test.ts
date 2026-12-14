/**
 * Editor-to-Godot animation workflow fixtures (lowpoly-modler-kbu.6).
 *
 * Verifies, without a Godot binary, the three surfaces that must agree:
 *
 * 1. the programmatic editor exporter (bundled showcase + shared-rig car
 *    model/library GLBs) sampled through Three.js `GLTFLoader`,
 * 2. one mixed DSL batch authored through the live editor API, its
 *    `shared-rig` / `clips` / `keys` detail inspection, and its
 *    revision-pinned `exportScene` model/library GLBs, and
 * 3. project archive save/reopen of both documents.
 *
 * The same fixtures are imported by real Godot 4 in
 * `evidence/lowpoly-modler-kbu.6/verify.mjs`; see `docs/godot-animation.md`.
 * Tolerances are the design conformance values: 1 mm, 0.1°, 1 ms, and a
 * componentwise 0.001 for scale.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng, encode as encodePng } from 'fast-png'
import validator from 'gltf-validator'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { EditorSession } from '../editor/session'
import { createProject, type ProjectDocument } from '../editor/document'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from './exportGlb'
import {
  CAR_CLIP_IDS,
  CAR_CLIP_NAMES,
  CAR_PIVOT_NAMES,
  CAR_RIG_PATHS,
  GODOT_WORKFLOW_TOLERANCES as TOL,
  SHOWCASE_CLIP_NAMES,
  createCarDocument,
  createCarDslCommands,
  createShowcaseDocument,
} from './godotWorkflowFixture'

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width
    this.height = height
  }
}

class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void {
    this.image = image
  }
  encode(): Uint8Array {
    if (this.image === null) throw new Error('test canvas has no image data')
    return encodePng({
      width: this.image.width,
      height: this.image.height,
      data: this.image.data,
      channels: 4,
      depth: 8,
    })
  }
}

class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext {
    return this.context
  }
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    callback(new Blob([new Uint8Array(this.context.encode())], { type: mimeType }))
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
  vi.stubGlobal('createImageBitmap', async (blob: Blob) => {
    const png = decodePng(new Uint8Array(await blob.arrayBuffer()))
    return { width: png.width, height: png.height, close: () => {} }
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// GLB + playback helpers
// ---------------------------------------------------------------------------

interface GlbJson {
  animations?: { name: string }[]
  meshes?: unknown[]
  materials?: unknown[]
  textures?: unknown[]
  images?: unknown[]
  nodes: { name?: string; mesh?: number; translation?: number[] }[]
  scenes: { nodes: number[] }[]
  scene: number
}

function parseGlbJson(buffer: ArrayBuffer): GlbJson {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  let offset = 12
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    if (type === 0x4e4f534a) {
      return JSON.parse(
        new TextDecoder().decode(new Uint8Array(buffer, offset + 8, length)).replace(/\0+$/u, ''),
      ) as GlbJson
    }
    offset += 8 + length
  }
  throw new Error('GLB has no JSON chunk')
}

async function expectValid(buffer: ArrayBuffer): Promise<GlbJson> {
  const result = await validator.validateBytes(new Uint8Array(buffer), { maxIssues: 0 })
  expect(result.issues.numErrors).toBe(0)
  return parseGlbJson(buffer)
}

type Loaded = Awaited<ReturnType<GLTFLoader['parseAsync']>>

async function load(buffer: ArrayBuffer): Promise<Loaded> {
  return new GLTFLoader().parseAsync(buffer.slice(0), '')
}

function angleOf(quaternion: THREE.Quaternion): number {
  return THREE.MathUtils.radToDeg(2 * Math.acos(Math.min(1, Math.abs(quaternion.w))))
}

interface Pose {
  position: THREE.Vector3
  quaternion: THREE.Quaternion
  scale: THREE.Vector3
  world: number[]
}

function sampleAt(gltf: Loaded, clip: ReturnType<typeof clipOf> | undefined, time: number, names: readonly string[]): Record<string, Pose> {
  expect(clip, 'clip exists').toBeDefined()
  const mixer = new THREE.AnimationMixer(gltf.scene)
  const action = mixer.clipAction(clip!)
  action.setLoop(THREE.LoopOnce, 1)
  action.clampWhenFinished = true
  action.play()
  mixer.setTime(time)
  gltf.scene.updateMatrixWorld(true)
  const poses: Record<string, Pose> = {}
  for (const name of names) {
    const object = gltf.scene.getObjectByName(name)
    expect(object, name).toBeDefined()
    poses[name] = {
      position: object!.position.clone(),
      quaternion: object!.quaternion.clone(),
      scale: object!.scale.clone(),
      world: [...object!.matrixWorld.elements],
    }
  }
  mixer.stopAllAction()
  mixer.uncacheRoot(gltf.scene)
  return poses
}

function clipOf(gltf: Loaded, name: string) {
  return gltf.animations.find((entry) => entry.name === name)
}

function expectWorldClose(a: Pose, b: Pose): void {
  a.world.forEach((value, index) => {
    expect(Math.abs(value - b.world[index])).toBeLessThanOrEqual(TOL.metres)
  })
}

function nodePaths(json: GlbJson): string[] {
  const parent = new Map<number, number>()
  json.nodes.forEach((node, index) => {
    for (const child of ((node as { children?: number[] }).children ?? [])) {
      parent.set(child, index)
    }
  })
  return json.nodes.map((_node, index) => {
    const segments: string[] = []
    let current: number | undefined = index
    while (current !== undefined) {
      segments.unshift(json.nodes[current].name as string)
      current = parent.get(current)
    }
    return segments.join('/')
  })
}

/** Apply a library clip to a model by node name (the path binding importers perform). */
function remapClipToScene(clip: THREE.AnimationClip, scene: THREE.Object3D): THREE.AnimationClip {
  const tracks = clip.tracks.map((track) => {
    const dot = track.name.lastIndexOf('.')
    const property = track.name.slice(dot + 1)
    const targetName = track.name.slice(0, dot)
    const target = scene.getObjectByName(targetName)
    expect(target, targetName).toBeDefined()
    const clone = track.clone()
    clone.name = `${target!.uuid}.${property}`
    return clone
  })
  return new THREE.AnimationClip(clip.name, clip.duration, tracks)
}

function base64Bytes(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'base64'))
}

// ---------------------------------------------------------------------------
// Showcase: bundled Scene workflow (chest hinge, robot walk, bob + spin)
// ---------------------------------------------------------------------------

describe('godot workflow showcase (bundled model)', () => {
  it('exports the three clips with names, 1 s durations and loop-closed walks', async () => {
    const document = createShowcaseDocument()
    const json = await expectValid(await exportProjectGlb(document))
    expect(json.animations?.map((a) => a.name)).toEqual([
      SHOWCASE_CLIP_NAMES.chest,
      SHOWCASE_CLIP_NAMES.walk,
      SHOWCASE_CLIP_NAMES.bob,
    ])

    const gltf = await load(await exportProjectGlb(document))
    for (const clip of gltf.animations) {
      expect(Math.abs(clip.duration - 1)).toBeLessThanOrEqual(TOL.seconds)
    }

    // Chest hinge: the lid panel swings about the off-centre pivot, so its
    // world origin travels on a 0.5 m radius while the chest base stays put.
    // GLTFLoader presents the exported names with underscores.
    const lidBody = 'Chest_Lid_Panel_body'
    const baseBody = 'Chest_Base_body'
    const lidNames = ['Chest_Lid', lidBody, baseBody]
    const rest = sampleAt(gltf, clipOf(gltf, SHOWCASE_CLIP_NAMES.chest), 0, lidNames)
    const half = sampleAt(gltf, clipOf(gltf, SHOWCASE_CLIP_NAMES.chest), 0.5, lidNames)
    const end = sampleAt(gltf, clipOf(gltf, SHOWCASE_CLIP_NAMES.chest), 1, lidNames)
    expect(angleOf(rest['Chest_Lid'].quaternion)).toBeCloseTo(0, 3)
    expect(angleOf(half['Chest_Lid'].quaternion)).toBeCloseTo(35, 2)
    expect(angleOf(end['Chest_Lid'].quaternion)).toBeCloseTo(70, 2)
    // The panel body origin stays on its radius from the hinge carrier
    // origin at every sample: rotation about the off-centre pivot.
    const panelRadius = (pose: Record<string, Pose>) =>
      Math.hypot(
        pose[lidBody].world[12] - pose['Chest_Lid'].world[12],
        pose[lidBody].world[13] - pose['Chest_Lid'].world[13],
        pose[lidBody].world[14] - pose['Chest_Lid'].world[14],
      )
    expect(panelRadius(rest)).toBeGreaterThan(0.1)
    expect(panelRadius(end)).toBeCloseTo(panelRadius(rest), 4)
    expect(panelRadius(half)).toBeCloseTo(panelRadius(rest), 4)
    expect(end[baseBody].world.slice(12, 15)).toEqual(rest[baseBody].world.slice(12, 15))
    // Lid carrier itself does not translate (only its rotation is keyed).
    expect(end['Chest_Lid'].position.toArray()).toEqual(rest['Chest_Lid'].position.toArray())

    // Robot walk: nested thighs/shins swing in opposite phase, the body
    // bobs, and frame 24 equals frame 0 so the loop seam is closed.
    const walkNames = ['Robot_Body', 'Left_Thigh', 'Left_Shin', 'Right_Thigh', 'Right_Shin']
    const walk0 = sampleAt(gltf, clipOf(gltf, SHOWCASE_CLIP_NAMES.walk), 0, walkNames)
    const walkMid = sampleAt(gltf, clipOf(gltf, SHOWCASE_CLIP_NAMES.walk), 0.5, walkNames)
    const walkEnd = sampleAt(gltf, clipOf(gltf, SHOWCASE_CLIP_NAMES.walk), 1, walkNames)
    expect(angleOf(walkMid['Left_Thigh'].quaternion)).toBeCloseTo(25, 2)
    expect(angleOf(walkMid['Right_Thigh'].quaternion)).toBeCloseTo(25, 2)
    expect(walkMid['Left_Thigh'].quaternion.angleTo(walk0['Left_Thigh'].quaternion)).toBeGreaterThan(0.5)
    expect(walkMid['Robot_Body'].position.y).toBeGreaterThan(walk0['Robot_Body'].position.y)
    for (const name of walkNames) {
      expectWorldClose(walkEnd[name], walk0[name])
    }

    // Bob and spin: intermediate keys produce a real full turn and the end
    // pose matches the start (position and orientation), closing the loop.
    const bobNames = ['Bobber']
    const bob0 = sampleAt(gltf, clipOf(gltf, SHOWCASE_CLIP_NAMES.bob), 0, bobNames)
    const bobQuarter = sampleAt(gltf, clipOf(gltf, SHOWCASE_CLIP_NAMES.bob), 0.25, bobNames)
    const bobHalf = sampleAt(gltf, clipOf(gltf, SHOWCASE_CLIP_NAMES.bob), 0.5, bobNames)
    const bobEnd = sampleAt(gltf, clipOf(gltf, SHOWCASE_CLIP_NAMES.bob), 1, bobNames)
    expect(angleOf(bobQuarter.Bobber.quaternion)).toBeCloseTo(90, 2)
    expect(angleOf(bobHalf.Bobber.quaternion)).toBeCloseTo(180, 2)
    expect(bobQuarter.Bobber.position.y).toBeCloseTo(0.65, 4)
    expectWorldClose(bobEnd.Bobber, bob0.Bobber)
  })
})

// ---------------------------------------------------------------------------
// Car: shared rig, library on two variants
// ---------------------------------------------------------------------------

describe('godot workflow car (shared library on two variants)', () => {
  it('keeps canonical paths and rest layout across model-only exports and the library', async () => {
    const master = createCarDocument('a')
    const variant = createCarDocument('b')

    const bundled = await expectValid(await exportProjectGlb(master))
    const modelA = await expectValid(await exportProjectGlb(master, { mode: 'model-only' }))
    const modelB = await expectValid(await exportProjectGlb(variant, { mode: 'model-only' }))
    const library = await expectValid(
      await exportProjectGlb(master, {
        mode: 'animation-library',
        clipIds: [CAR_CLIP_IDS.drive, CAR_CLIP_IDS.door],
      }),
    )

    for (const json of [bundled, modelA, modelB, library]) {
      const paths = nodePaths(json)
      for (const expected of CAR_RIG_PATHS) {
        expect(paths).toContain(expected)
      }
    }

    // The library carries no geometry, materials or textures.
    expect(library.meshes).toBeUndefined()
    expect(library.materials).toBeUndefined()
    expect(library.textures).toBeUndefined()
    expect(library.images).toBeUndefined()
    expect(library.nodes.some((node) => node.mesh !== undefined)).toBe(false)
    expect(library.animations?.map((a) => a.name)).toEqual([
      CAR_CLIP_NAMES.drive,
      CAR_CLIP_NAMES.door,
    ])
    expect(modelA.animations).toBeUndefined()
    expect(modelB.animations).toBeUndefined()

    // Differently meshed: variant B wheel/door meshes differ from A.
    // (Mesh definitions may now coincide — one batched primitive each with
    // exporter-assigned accessor indices — so compare decoded triangle
    // counts: box wheel vs cylinder wheel.)
    const triangleCountOf = (json: GlbJson, nodeName: string): number => {
      const raw = json as unknown as {
        meshes: {
          primitives: { indices?: number; attributes: { POSITION: number } }[]
        }[]
        accessors: { count: number }[]
      }
      const mesh = raw.meshes[json.nodes.find((n) => n.name === nodeName)!.mesh as number]
      return (mesh?.primitives ?? []).reduce(
        (total: number, primitive) =>
          total +
          (primitive.indices === undefined
            ? raw.accessors[primitive.attributes.POSITION].count
            : raw.accessors[primitive.indices].count) /
            3,
        0,
      )
    }
    expect(triangleCountOf(modelA, 'Wheel Mesh body')).not.toBe(
      triangleCountOf(modelB, 'Wheel Mesh B body'),
    )
    const namesB = modelB.nodes.map((n) => n.name)
    expect(namesB).toContain('Spoiler')
    expect(namesB).not.toContain('Wheel Mesh body')
  })

  it('plays the library clip identically on the bundled model and both variants (Three.js)', async () => {
    const master = createCarDocument('a')
    const variant = createCarDocument('b')
    const bundled = await load(await exportProjectGlb(master))
    const library = await load(
      await exportProjectGlb(master, {
        mode: 'animation-library',
        clipIds: [CAR_CLIP_IDS.drive],
      }),
    )
    const modelA = await load(await exportProjectGlb(master, { mode: 'model-only' }))
    const modelB = await load(await exportProjectGlb(variant, { mode: 'model-only' }))

    const libraryClip = clipOf(library, CAR_CLIP_NAMES.drive)
    expect(libraryClip).toBeDefined()
    expect(Math.abs(libraryClip!.duration - 1)).toBeLessThanOrEqual(TOL.seconds)

    for (const time of [0, 0.25, 0.5, 1]) {
      const expected = sampleAt(bundled, clipOf(bundled, CAR_CLIP_NAMES.drive), time, [
        ...CAR_PIVOT_NAMES,
      ])
      for (const [label, gltf] of [
        ['library', library],
        ['modelA+library', modelA],
        ['modelB+library', modelB],
      ] as const) {
        void label
        const clip =
          gltf === library ? libraryClip! : remapClipToScene(libraryClip!, gltf.scene)
        const actual = sampleAt(gltf, clip, time, [...CAR_PIVOT_NAMES])
        for (const name of CAR_PIVOT_NAMES) {
          expectWorldClose(actual[name], expected[name])
        }
      }
    }

    // Authored midpoint: wheel has turned 180°, door halfway to -45°.
    const mid = sampleAt(bundled, clipOf(bundled, CAR_CLIP_NAMES.drive), 0.5, [
      ...CAR_PIVOT_NAMES,
    ])
    expect(angleOf(mid['front_left_wheel_Pivot'].quaternion)).toBeCloseTo(180, 2)
    expect(angleOf(mid['driver_door_Pivot'].quaternion)).toBeCloseTo(22.5, 2)
    expect(mid['car_Pivot'].position.y).toBeCloseTo(0.1, 4)
  })

  it('records rest poses that match between variants (model-only, no playback)', async () => {
    const a = await load(await exportProjectGlb(createCarDocument('a'), { mode: 'model-only' }))
    const b = await load(await exportProjectGlb(createCarDocument('b'), { mode: 'model-only' }))
    a.scene.updateMatrixWorld(true)
    b.scene.updateMatrixWorld(true)
    for (const name of CAR_PIVOT_NAMES) {
      const pa = a.scene.getObjectByName(name)!
      const pb = b.scene.getObjectByName(name)!
      pa.matrixWorld.elements.forEach((value, index) => {
        expect(Math.abs(value - pb.matrixWorld.elements[index])).toBeLessThanOrEqual(TOL.metres)
      })
      expect(pa.position.toArray()).toEqual(pb.position.toArray())
      expect(pa.scale.toArray()).toEqual(pb.scale.toArray())
    }
  })
})

// ---------------------------------------------------------------------------
// DSL batch + MCP-style live API inspection and revision-pinned exports
// ---------------------------------------------------------------------------

describe('godot workflow car authored through the DSL / live API', () => {
  it('runs one mixed batch, inspects rig/clips/keys, and exports equivalent GLBs', async () => {
    const session = new EditorSession(
      createProject({ id: 'project-car-dsl', name: 'Car' }),
    )
    const api = createLiveEditorApi({ session })
    const before = api.inspect()
    expect(before.revision).toBe(0)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: before.revision,
      label: 'Author shared-rig car with Drive clip',
      commands: createCarDslCommands(),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('DSL batch failed')
    expect(result.revision).toBe(1)
    expect(result.affected.sharedRigChanged).toBe(true)
    expect(result.affected.clipIds).toContain(CAR_CLIP_IDS.drive)

    const dslDocument: ProjectDocument = session.document

    // Rig inspection: canonical paths agree with the programmatic car.
    const rig = api.inspectDetails({ kind: 'shared-rig' }) as unknown as {
      kind: string
      revision: number
      rig: { exportNamespace: string; controlCount: number; status: string } | null
      items: { bindingName: string; path: string; diagnostics: unknown[] }[]
    }
    expect(rig.rig).toMatchObject({
      exportNamespace: 'car',
      controlCount: 3,
      status: 'compatible',
    })
    expect(rig.items.map((item) => item.path)).toEqual([...CAR_RIG_PATHS])
    expect(rig.items.every((item) => item.diagnostics.length === 0)).toBe(true)

    // Clip inspection: both clips are library-eligible, durations 1 s.
    const programmaticRig = createCarDocument('a').sharedRig!
    const rigItems = (rig.items as unknown as Record<string, unknown>[])
    expect(rigItems.map((item) => item.bindingName)).toEqual(
      programmaticRig.controls.map((control) => control.bindingName),
    )
    expect(rigItems.map((item) => item.rest)).toEqual(
      programmaticRig.controls.map((control) => control.rest),
    )

    const clips = api.inspectDetails({
      kind: 'clips',
      includeLibraryEligibility: true,
    }) as unknown as {
      items: {
        clipId: string
        name: string
        endFrame: number
        libraryEligibility?: { eligible: boolean }
      }[]
    }
    expect(clips.items.map((item) => item.name)).toEqual([
      CAR_CLIP_NAMES.drive,
      CAR_CLIP_NAMES.door,
    ])
    expect(clips.items.every((item) => item.libraryEligibility?.eligible === true)).toBe(true)

    const driveKeys = api.inspectDetails({
      kind: 'keys',
      clipId: CAR_CLIP_IDS.drive,
    }) as unknown as { items: { frame: number }[] }
    expect(driveKeys.items.map((item) => item.frame)).toContain(12)

    // Revision-pinned MCP exports: all three shapes, pinned at revision 1.
    const bundled = await api.exportScene({ baseRevision: 1 })
    expect(bundled.ok).toBe(true)
    if (!bundled.ok) throw new Error(bundled.message)
    if (!('glb' in bundled)) throw new Error('expected an inline GLB export')
    expect(bundled.filename).toBe('Car.glb')
    const modelOnly = await api.exportScene({ baseRevision: 1, mode: 'model-only' })
    expect(modelOnly.ok).toBe(true)
    if (!modelOnly.ok) throw new Error(modelOnly.message)
    expect(modelOnly.filename).toBe('Car-model.glb')
    const library = await api.exportScene({
      baseRevision: 1,
      mode: 'animation-library',
      clipIds: [CAR_CLIP_IDS.drive, CAR_CLIP_IDS.door],
    })
    expect(library.ok).toBe(true)
    if (!library.ok) throw new Error(library.message)
    if (!('glb' in library)) throw new Error('expected an inline GLB export')
    expect(library.filename).toBe('Car-animations.glb')
    expect(api.inspect().revision).toBe(1)

    // Stale revision is rejected without touching the document.
    const stale = await api.exportScene({ baseRevision: 0, mode: 'model-only' })
    expect(stale.ok).toBe(false)

    // Equivalence with the programmatic car exports.
    const programmaticBundled = await expectValid(await exportProjectGlb(createCarDocument('a')))
    const dslBundled = await expectValid(base64Bytes(bundled.glb).buffer as ArrayBuffer)
    expect(dslBundled.animations?.map((a) => a.name)).toEqual(
      programmaticBundled.animations?.map((a) => a.name),
    )
    for (const json of [dslBundled]) {
      const paths = nodePaths(json)
      for (const expected of CAR_RIG_PATHS) expect(paths).toContain(expected)
    }

    const dslLibraryJson = await expectValid(base64Bytes(library.glb).buffer as ArrayBuffer)
    expect(dslLibraryJson.meshes).toBeUndefined()
    expect(dslLibraryJson.animations?.map((a) => a.name)).toEqual([
      CAR_CLIP_NAMES.drive,
      CAR_CLIP_NAMES.door,
    ])

    // Sampled poses: DSL library vs programmatic bundled model.
    const dslGltf = await load(base64Bytes(library.glb).buffer as ArrayBuffer)
    const refGltf = await load(await exportProjectGlb(createCarDocument('a')))
    for (const time of [0, 0.25, 0.5, 1]) {
      const expected = sampleAt(refGltf, clipOf(refGltf, CAR_CLIP_NAMES.drive), time, [
        ...CAR_PIVOT_NAMES,
      ])
      const actual = sampleAt(dslGltf, clipOf(dslGltf, CAR_CLIP_NAMES.drive), time, [
        ...CAR_PIVOT_NAMES,
      ])
      for (const name of CAR_PIVOT_NAMES) expectWorldClose(actual[name], expected[name])
    }

    void dslDocument
  })
})

// ---------------------------------------------------------------------------
// Save / reopen
// ---------------------------------------------------------------------------

describe('godot workflow save/reopen', () => {
  it('round-trips the showcase and car (rig included) through the project archive', async () => {
    for (const document of [createShowcaseDocument(), createCarDocument('a')]) {
      const reopened = decodeProjectArchive(encodeProjectArchive(document))
      expect(reopened.sharedRig).toEqual(document.sharedRig)
      expect(reopened.clips).toEqual(document.clips)
      expect(reopened.groups.map((g) => g.id)).toEqual(document.groups.map((g) => g.id))
      expect(reopened.parts.map((p) => p.id)).toEqual(document.parts.map((p) => p.id))

      const before = parseGlbJson(await exportProjectGlb(document))
      const after = parseGlbJson(await exportProjectGlb(reopened))
      expect(after.animations?.map((a) => a.name)).toEqual(before.animations?.map((a) => a.name))
      expect(nodePaths(after).sort()).toEqual(nodePaths(before).sort())
    }
  })
})
