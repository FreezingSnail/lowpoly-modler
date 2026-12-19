import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng, encode as encodePng } from 'fast-png'
import validator from 'gltf-validator'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { ANIMATION_FPS, type AnimationClip, type PoseKey } from '../editor/animationTypes'
import {
  createGroup,
  createPart,
  createProject,
  createIdentityTransform,
  type ProjectDocument,
  type Rgba,
} from '../editor/document'
import { createBoxMesh, createPrimitivePart } from '../editor/primitives'
import { AnimationWorkspaceController } from '../ui/animationWorkspace'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import { createNodeWorldMatrix } from '../viewport/meshGeometry'
import {
  ANIMATION_FIXTURE_CLIP_NAMES,
  ANIMATION_FIXTURE_NODE_IDS,
  ANIMATION_FIXTURE_SAMPLE_TIMES,
  ANIMATION_FIXTURE_TOLERANCES,
  createAnimationFixture,
  createFixtureTexturePixels,
  sampleFixtureMotion,
} from './animationFixture'
import { createAnimatedClips } from './projectAnimationExport'
import {
  createAnimatedExportScene,
  exportProjectGlb,
  exportProjectGlbAnimated,
  type AnimatedClip,
} from './exportGlb'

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
    const bytes = this.context.encode()
    callback(new Blob([new Uint8Array(bytes)], { type: mimeType }))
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

interface GlbChunks {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(buffer: ArrayBuffer): GlbChunks {
  const view = new DataView(buffer)
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB')
  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null

  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const bytes = new Uint8Array(buffer, start, length)
    if (type === 0x4e4f534a) {
      json = JSON.parse(new TextDecoder().decode(bytes).replace(/\0+$/u, ''))
    } else if (type === 0x004e4942) {
      bin = bytes
    }
    offset = start + length
  }

  if (json === null || bin === null) throw new Error('GLB missing chunks')
  return { json, bin }
}

const COMPONENT_SIZE: Record<number, number> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
}

const ITEM_SIZE: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
}

function readAccessor(json: Record<string, any>, bin: Uint8Array, index: number): number[] {
  const accessor = json.accessors[index]
  const bufferView = json.bufferViews[accessor.bufferView]
  const size = COMPONENT_SIZE[accessor.componentType]
  const width = ITEM_SIZE[accessor.type]
  const stride = bufferView.byteStride ?? size * width
  const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const values: number[] = []

  for (let element = 0; element < accessor.count; element += 1) {
    for (let component = 0; component < width; component += 1) {
      const at = start + element * stride + component * size
      switch (accessor.componentType) {
        case 5126:
          values.push(view.getFloat32(at, true))
          break
        case 5125:
          values.push(view.getUint32(at, true))
          break
        case 5123:
          values.push(view.getUint16(at, true))
          break
        case 5121:
          values.push(view.getUint8(at))
          break
        default:
          throw new Error(`unsupported component ${accessor.componentType}`)
      }
    }
  }

  return values
}

function multiplyMatrices(a: number[], b: number[]): number[] {
  const result = new Array<number>(16).fill(0)
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0
      for (let index = 0; index < 4; index += 1) {
        sum += a[index * 4 + row] * b[column * 4 + index]
      }
      result[column * 4 + row] = sum
    }
  }
  return result
}

function nodeLocalMatrix(node: Record<string, any>): number[] {
  if (Array.isArray(node.matrix)) return node.matrix as number[]
  const [tx, ty, tz] = (node.translation as number[] | undefined) ?? [0, 0, 0]
  const [x, y, z, w] = (node.rotation as number[] | undefined) ?? [0, 0, 0, 1]
  const [sx, sy, sz] = (node.scale as number[] | undefined) ?? [1, 1, 1]
  const xx = x * x
  const yy = y * y
  const zz = z * z
  const xy = x * y
  const xz = x * z
  const yz = y * z
  const wx = w * x
  const wy = w * y
  const wz = w * z

  return [
    (1 - 2 * (yy + zz)) * sx,
    2 * (xy + wz) * sx,
    2 * (xz - wy) * sx,
    0,
    2 * (xy - wz) * sy,
    (1 - 2 * (xx + zz)) * sy,
    2 * (yz + wx) * sy,
    0,
    2 * (xz + wy) * sz,
    2 * (yz - wx) * sz,
    (1 - 2 * (xx + yy)) * sz,
    0,
    tx,
    ty,
    tz,
    1,
  ]
}

function worldMatrices(json: Record<string, any>): number[][] {
  const matrices: number[][] = []
  const visit = (nodeIndex: number, parent: number[]): void => {
    const node = json.nodes[nodeIndex]
    const matrix = multiplyMatrices(parent, nodeLocalMatrix(node))
    matrices[nodeIndex] = matrix
    for (const child of (node.children as number[] | undefined) ?? []) visit(child, matrix)
  }
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  for (const root of (json.scenes[json.scene].nodes as number[] | undefined) ?? []) {
    visit(root, identity)
  }
  return matrices
}

function nodeIndexByName(json: Record<string, any>, name: string): number {
  const index = json.nodes.findIndex((node: Record<string, any>) => node.name === name)
  if (index < 0) throw new Error(`missing node "${name}"`)
  return index
}

function matrixClose(actual: number[], expected: number[], tolerance = 1e-5): void {
  expect(actual).toHaveLength(16)
  actual.forEach((value, index) => {
    expect(value).toBeCloseTo(expected[index], Math.log10(1 / tolerance))
  })
}

function angleBetweenQuaternions(a: THREE.Quaternion, b: THREE.Quaternion): number {
  const dot = Math.min(1, Math.abs(a.normalize().dot(b.normalize())))
  return 2 * Math.acos(dot)
}

function expectedQuaternion(rotation: { x: number; y: number; z: number; w: number }): THREE.Quaternion {
  return new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w)
}

function makeAnimatedClip(
  nodeId: string,
  name = 'Clip',
): AnimatedClip {
  return {
    name,
    tracks: [
      {
        nodeId,
        keys: [
          {
            time: 0,
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
          {
            time: 1,
            position: { x: 0.5, y: 0, z: 0 },
            rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
          },
        ],
      },
    ],
  }
}

/** Convert adapter-style seconds clips into committed 24 fps project clips. */
function commitAnimationClips(
  clips: readonly AnimatedClip[],
): AnimationClip[] {
  return clips.map((clip, index) => {
    const frames = clip.tracks.flatMap((track) =>
      track.keys.map((key) => Math.round(key.time * ANIMATION_FPS)),
    )
    return {
      id: `committed-clip-${index}`,
      name: clip.name,
      endFrame: frames.length === 0 ? ANIMATION_FPS : Math.max(...frames),
      loop: index === 0,
      tracks: clip.tracks.map((track) => ({
        nodeId: track.nodeId,
        keys: track.keys.map(
          (key): PoseKey => ({
            frame: Math.round(key.time * ANIMATION_FPS),
            position: { ...key.position },
            rotation: { ...key.rotation },
          }),
        ),
      })),
    }
  })
}

function withCommittedClips(
  document: ProjectDocument,
  clips: readonly AnimatedClip[],
): ProjectDocument {
  return { ...document, clips: commitAnimationClips(clips) }
}

function frameKey(frame: number, x = 0): PoseKey {
  return {
    frame,
    position: { x, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
  }
}

describe('animated GLB adapter', () => {
  it('exports unique clips, TRS nodes, boundary samples and unchanged appearance', async () => {
    const fixture = createAnimationFixture()
    const staticBytes = await exportProjectGlb(fixture.document)
    const animatedBytes = await exportProjectGlbAnimated(fixture.document, fixture.clips)
    const staticGlb = parseGlb(staticBytes)
    const animated = parseGlb(animatedBytes)

    expect(animated.json.asset.version).toBe('2.0')
    expect(animated.json.animations).toHaveLength(2)
    expect(
      animated.json.animations.map((animation: Record<string, any>) => animation.name),
    ).toEqual([
      ANIMATION_FIXTURE_CLIP_NAMES.loop,
      ANIMATION_FIXTURE_CLIP_NAMES.swing,
    ])

    const nodeNames = animated.json.nodes.map((node: Record<string, any>) => node.name)
    expect(new Set(nodeNames).size).toBe(nodeNames.length)
    expect(animated.json.nodes.some((node: Record<string, any>) => node.matrix !== undefined)).toBe(
      false,
    )

    const animatedWorld = worldMatrices(animated.json)
    for (const node of [...fixture.document.groups, ...fixture.document.parts]) {
      const bodyName = `${node.name} body`
      const bodyMatrix = animatedWorld[nodeIndexByName(animated.json, bodyName)]
      matrixClose(bodyMatrix, createNodeWorldMatrix(node, fixture.document).elements)
    }

    const staticWorld = worldMatrices(staticGlb.json)
    for (const node of [...fixture.document.groups, ...fixture.document.parts]) {
      const staticIndex = nodeIndexByName(staticGlb.json, node.name)
      const bodyIndex = nodeIndexByName(animated.json, `${node.name} body`)
      matrixClose(animatedWorld[bodyIndex], staticWorld[staticIndex])
    }

    for (const animation of animated.json.animations) {
      let clipEnd = 0
      for (const sampler of animation.samplers) {
        const times = readAccessor(animated.json, animated.bin, sampler.input)
        expect(times.length).toBeGreaterThanOrEqual(2)
        expect(times[0]).toBe(0)
        for (let index = 1; index < times.length; index += 1) {
          expect(times[index]).toBeGreaterThan(times[index - 1])
        }
        clipEnd = Math.max(clipEnd, times[times.length - 1])
        expect(sampler.interpolation ?? 'LINEAR').toBe('LINEAR')
      }
      expect(clipEnd).toBeCloseTo(1, 6)
    }

    for (const animation of animated.json.animations) {
      for (const channel of animation.channels) {
        const node = animated.json.nodes[channel.target.node]
        expect(String(node.name).endsWith(' body')).toBe(false)
        expect(String(node.name).endsWith('body')).toBe(false)
        expect(['translation', 'rotation']).toContain(channel.target.path)
      }
    }

    // Texture pixels and primitive UV accessors are identical to the static path.
    expect(animated.json.images).toHaveLength(1)
    const image = animated.json.images[0]
    const imageView = animated.json.bufferViews[image.bufferView]
    const imageBytes = new Uint8Array(
      animated.bin.buffer,
      animated.bin.byteOffset + (imageView.byteOffset ?? 0),
      imageView.byteLength,
    )
    const png = decodePng(imageBytes)
    expect([...png.data]).toEqual([...createFixtureTexturePixels()])

    const uvAccessors = (glb: GlbChunks): number[][] =>
      glb.json.meshes.flatMap((mesh: Record<string, any>) =>
        mesh.primitives.map((primitive: Record<string, any>) =>
          readAccessor(glb.json, glb.bin, primitive.attributes.TEXCOORD_0),
        ),
      )
    expect(uvAccessors(animated)).toEqual(uvAccessors(staticGlb))
  })

  it('parses through GLTFLoader and plays both clips with AnimationMixer', async () => {
    const fixture = createAnimationFixture()
    const buffer = await exportProjectGlbAnimated(fixture.document, fixture.clips)
    const gltf = await new GLTFLoader().parseAsync(buffer.slice(0), '')
    gltf.scene.updateMatrixWorld(true)

    expect(gltf.animations.map((clip) => clip.name)).toEqual([
      ANIMATION_FIXTURE_CLIP_NAMES.loop,
      ANIMATION_FIXTURE_CLIP_NAMES.swing,
    ])
    for (const clip of gltf.animations) {
      expect(clip.duration).toBeCloseTo(1, 6)
    }

    const door = gltf.scene.getObjectByName('Door_body') as THREE.Object3D
    const base = gltf.scene.getObjectByName('Base_body') as THREE.Object3D
    const hinge = gltf.scene.getObjectByName('Hinge') as THREE.Object3D
    const carriage = gltf.scene.getObjectByName('Carriage') as THREE.Object3D
    expect(door).toBeDefined()
    expect(base).toBeDefined()
    expect(hinge).toBeDefined()
    expect(carriage).toBeDefined()

    // Rest pose before any mixer exists.
    const restDoor = new THREE.Vector3().setFromMatrixPosition(door.matrixWorld)
    expect(restDoor.x).toBeCloseTo(1, 6)
    expect(restDoor.y).toBeCloseTo(0.5, 6)
    expect(restDoor.z).toBeCloseTo(0, 6)

    const doorMeshes = meshesUnder(door)
    expect(doorMeshes.length).toBeGreaterThan(0)
    const bounds = new THREE.Box3()
    for (const mesh of doorMeshes) {
      mesh.geometry.computeBoundingBox()
      bounds.union(
        mesh.geometry.boundingBox!.clone().applyMatrix4(mesh.matrixWorld),
      )
    }
    const size = bounds.getSize(new THREE.Vector3())
    expect(size.x).toBeCloseTo(1, 6)
    expect(size.y).toBeCloseTo(1, 6)
    expect(size.z).toBeCloseTo(1, 6)

    for (const clip of gltf.animations) {
      const times =
        clip.name === ANIMATION_FIXTURE_CLIP_NAMES.loop
          ? ANIMATION_FIXTURE_SAMPLE_TIMES.loop
          : ANIMATION_FIXTURE_SAMPLE_TIMES.swing

      for (const time of times) {
        const mixer = new THREE.AnimationMixer(gltf.scene)
        const action = mixer.clipAction(clip)
        action.setLoop(THREE.LoopOnce, 1)
        action.clampWhenFinished = true
        action.play()
        mixer.setTime(time)
        gltf.scene.updateMatrixWorld(true)

        const expected = sampleFixtureMotion(clip.name, time)
        const doorWorld = new THREE.Vector3().setFromMatrixPosition(door.matrixWorld)
        const doorRotation = new THREE.Quaternion().setFromRotationMatrix(door.matrixWorld)
        expect(doorWorld.x).toBeCloseTo(expected.doorOrigin.x, 6)
        expect(doorWorld.y).toBeCloseTo(expected.doorOrigin.y, 6)
        expect(doorWorld.z).toBeCloseTo(expected.doorOrigin.z, 6)
        expect(
          THREE.MathUtils.radToDeg(
            angleBetweenQuaternions(doorRotation, expectedQuaternion(expected.doorRotation)),
          ),
        ).toBeLessThan(ANIMATION_FIXTURE_TOLERANCES.degrees)

        const hingeWorld = new THREE.Vector3().setFromMatrixPosition(hinge.matrixWorld)
        const carriageWorld = new THREE.Vector3().setFromMatrixPosition(carriage.matrixWorld)
        expect(carriageWorld.x).toBeCloseTo(expected.carriageX, 6)
        expect(hingeWorld.distanceTo(doorWorld)).toBeCloseTo(0.5, 6)
        expect(hingeWorld.x).toBeCloseTo(expected.hingeOrigin.x, 6)

        const baseWorld = new THREE.Vector3().setFromMatrixPosition(base.matrixWorld)
        expect(baseWorld.x).toBeCloseTo(0, 6)
        expect(baseWorld.y).toBeCloseTo(0.5, 6)
        expect(baseWorld.z).toBeCloseTo(0, 6)
        mixer.stopAllAction()
        mixer.uncacheRoot(gltf.scene)
      }
    }

    const loop = gltf.animations.find(
      (clip) => clip.name === ANIMATION_FIXTURE_CLIP_NAMES.loop,
    )!
    const loopMixer = new THREE.AnimationMixer(gltf.scene)
    const loopAction = loopMixer.clipAction(loop)
    loopAction.setLoop(THREE.LoopRepeat, Infinity)
    loopAction.play()
    loopMixer.setTime(1.25)
    gltf.scene.updateMatrixWorld(true)
    const loopDoor = new THREE.Vector3().setFromMatrixPosition(door.matrixWorld)
    const expectedQuarter = sampleFixtureMotion(loop.name, 0.25)
    expect(loopDoor.x).toBeCloseTo(expectedQuarter.doorOrigin.x, 6)
    expect(loopDoor.z).toBeCloseTo(expectedQuarter.doorOrigin.z, 6)
    loopMixer.stopAllAction()
    loopMixer.uncacheRoot(gltf.scene)

    // Model forward: the painted +Z faces retain outward +Z normals.
    let frontNormals = 0
    let texturedMaterial: THREE.MeshStandardMaterial | null = null
    for (const mesh of doorMeshes) {
      const normals = mesh.geometry.getAttribute('normal')
      for (let index = 0; index < normals.count; index += 1) {
        if (
          normals.getZ(index) > 0.999 &&
          Math.abs(normals.getX(index)) < 1e-6
        ) {
          frontNormals += 1
        }
      }
      const material = mesh.material as THREE.MeshStandardMaterial
      if (material.map !== null) texturedMaterial = material
    }
    expect(frontNormals).toBeGreaterThan(0)
    expect(texturedMaterial).not.toBeNull()
    expect(texturedMaterial!.map!.flipY).toBe(false)
    expect(texturedMaterial!.map!.image).toMatchObject({ width: 8, height: 8 })
  })

  it('keeps rest transforms for nested pivots, signed scale and duplicate names', async () => {
    const root = createGroup({ id: 'root', name: 'Same' })
    const nested = createGroup({
      id: 'nested',
      name: 'Same',
      parentGroupId: root.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0.5, y: 0.5, z: 0 },
        pivot: { x: 0.25, y: 0, z: 0 },
        scale: { x: -1, y: 1, z: 1 },
      },
    })
    const mesh = createBoxMesh({ idPrefix: 'duplicate-part' })
    const part = createPart({
      id: 'part',
      name: 'Same',
      parentGroupId: nested.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: 0, z: 0 },
        pivot: { x: 0.5, y: 0, z: 0 },
      },
      mesh,
    })
    const document = createProject({
      id: 'duplicates',
      name: 'Duplicates',
      groups: [root, nested],
      parts: [part],
    })
    const clip = makeAnimatedClip(nested.id)
    const built = createAnimatedExportScene(document, [clip])
    const names: string[] = []
    built.scene.traverse((object) => {
      if (object.name.length > 0) names.push(object.name)
    })
    expect(new Set(names).size).toBe(names.length)
    built.dispose()

    const buffer = await exportProjectGlbAnimated(document, [clip])
    const glb = parseGlb(buffer)
    const nodeNames = glb.json.nodes.map((node: Record<string, any>) => node.name)
    expect(new Set(nodeNames).size).toBe(nodeNames.length)
    expect(nodeNames.filter((name: string) => name.startsWith('Same')).length).toBeGreaterThan(3)

    const animatedWorld = worldMatrices(glb.json)

    const signedScaleNode = glb.json.nodes.find(
      (node: Record<string, any>) => Array.isArray(node.scale) && node.scale[0] === -1,
    )
    expect(signedScaleNode).toBeDefined()

    for (const node of [...document.groups, ...document.parts]) {
      const expected = createNodeWorldMatrix(node, document).elements
      const entry = glb.json.nodes.find(
        (_candidate: Record<string, any>, index: number) =>
          matrixMatches(animatedWorld[index], expected),
      )
      expect(entry).toBeDefined()
    }
  })

  it('exports committed project clips through exportProjectGlb with explicit seconds boundaries', async () => {
    const fixture = createAnimationFixture()
    const document = withCommittedClips(fixture.document, fixture.clips)
    const saved = decodeProjectArchive(encodeProjectArchive(document))
    const staticGlb = parseGlb(await exportProjectGlb(fixture.document))
    const animated = parseGlb(await exportProjectGlb(saved))

    expect(animated.json.animations).toHaveLength(2)
    expect(
      animated.json.animations.map(
        (animation: Record<string, any>) => animation.name,
      ),
    ).toEqual([
      ANIMATION_FIXTURE_CLIP_NAMES.loop,
      ANIMATION_FIXTURE_CLIP_NAMES.swing,
    ])

    const animatedWorld = worldMatrices(animated.json)
    const staticWorld = worldMatrices(staticGlb.json)
    for (const node of [...saved.groups, ...saved.parts]) {
      matrixClose(
        animatedWorld[nodeIndexByName(animated.json, `${node.name} body`)],
        staticWorld[nodeIndexByName(staticGlb.json, node.name)],
      )
    }

    for (const animation of animated.json.animations) {
      let clipEnd = 0
      for (const sampler of animation.samplers) {
        const times = readAccessor(animated.json, animated.bin, sampler.input)
        expect(times[0]).toBe(0)
        for (let index = 1; index < times.length; index += 1) {
          expect(times[index]).toBeGreaterThan(times[index - 1])
        }
        clipEnd = Math.max(clipEnd, times[times.length - 1])
        expect(sampler.interpolation ?? 'LINEAR').toBe('LINEAR')
      }
      expect(clipEnd).toBeCloseTo(1, 6)

      for (const channel of animation.channels) {
        const target = animated.json.nodes[channel.target.node]
        expect(String(target.name).endsWith(' body')).toBe(false)
        expect(['translation', 'rotation']).toContain(channel.target.path)
      }
    }

    const uvAccessors = (glb: GlbChunks): number[][] =>
      glb.json.meshes.flatMap((mesh: Record<string, any>) =>
        mesh.primitives.map((primitive: Record<string, any>) =>
          readAccessor(glb.json, glb.bin, primitive.attributes.TEXCOORD_0),
        ),
      )
    expect(uvAccessors(animated)).toEqual(uvAccessors(staticGlb))

    const image = animated.json.images[0]
    const imageView = animated.json.bufferViews[image.bufferView]
    const imageBytes = new Uint8Array(
      animated.bin.buffer,
      animated.bin.byteOffset + (imageView.byteOffset ?? 0),
      imageView.byteLength,
    )
    expect([...decodePng(imageBytes).data]).toEqual([
      ...createFixtureTexturePixels(),
    ])
  })

  it('round-trips DSL-authored paint and hinge animation through archive and animated GLB', async () => {
    const hingeTransform = createIdentityTransform()
    hingeTransform.position = { x: 0.5, y: 0.5, z: 0 }
    hingeTransform.pivot = { x: 0.5, y: 0, z: 0 }
    const hinge = createGroup({
      id: 'group-dsl-hinge',
      name: 'Hinge',
      transform: hingeTransform,
    })
    const doorTransform = createIdentityTransform()
    doorTransform.position = { x: 1, y: 0, z: 0 }
    const door = createPart({
      id: 'part-dsl-door',
      name: 'Door',
      parentGroupId: hinge.id,
      transform: doorTransform,
      mesh: createBoxMesh({ idPrefix: 'part-dsl-door' }),
    })
    const session = new EditorSession(
      createProject({
        id: 'project-dsl-paint',
        name: 'DSL paint',
        groups: [hinge],
        parts: [door],
      }),
    )
    const api = createLiveEditorApi({ session })
    const inspected = api.inspect()
    const doorFace = inspected.faces.find((face) => face.partId === door.id)
    expect(doorFace).toBeDefined()
    const doorFaceId = doorFace!.id

    const half = Math.PI / 8
    const authoredRotation = {
      x: 0,
      y: Math.sin(half),
      z: 0,
      w: Math.cos(half),
    }
    const hingePosition = { x: 0.5, y: 0.5, z: 0 }
    const fill: Rgba = [18, 52, 86, 255]
    const draw: Rgba = [231, 111, 81, 255]
    const painted = api.execute({
      dslVersion: 1,
      baseRevision: inspected.revision,
      label: 'DSL painted hinge',
      commands: [
        {
          type: 'create-clip',
          clipId: 'clip-dsl-hinge',
          name: 'DSL Hinge',
          endFrame: 24,
          loop: true,
        },
        {
          type: 'set-key',
          clipId: 'clip-dsl-hinge',
          nodeId: hinge.id,
          frame: 0,
          position: hingePosition,
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
        {
          type: 'set-key',
          clipId: 'clip-dsl-hinge',
          nodeId: hinge.id,
          frame: 12,
          position: hingePosition,
          rotation: authoredRotation,
        },
        {
          type: 'set-key',
          clipId: 'clip-dsl-hinge',
          nodeId: hinge.id,
          frame: 24,
          position: hingePosition,
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
        { type: 'make-face-paintable', faceId: doorFaceId },
        { type: 'fill-face', faceId: doorFaceId, color: fill },
        {
          type: 'draw-face-shape',
          faceId: doorFaceId,
          kind: 'line',
          space: 'face',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 1 },
          color: draw,
        },
      ],
    })
    expect(painted).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: [doorFaceId],
        clipIds: ['clip-dsl-hinge'],
        textureIds: ['project-atlas'],
      },
      label: 'DSL painted hinge',
    })

    const authored = session.document
    const mappedFace = authored.parts
      .find((part) => part.id === door.id)!
      .mesh.faces.find((face) => face.id === doorFaceId)!
    expect(mappedFace.textureId).toBe('project-atlas')
    const authoredAtlas = authored.textures.find(
      (texture) => texture.id === 'project-atlas',
    )
    expect(authoredAtlas).toBeDefined()
    expect(countColor(authoredAtlas!.pixels, fill)).toBeGreaterThan(0)
    expect(countColor(authoredAtlas!.pixels, draw)).toBeGreaterThan(0)

    const decoded = decodeProjectArchive(encodeProjectArchive(authored))
    expect(decoded.clips).toEqual(authored.clips)
    const decodedFace = decoded.parts
      .find((part) => part.id === door.id)!
      .mesh.faces.find((face) => face.id === doorFaceId)!
    expect(decodedFace.textureId).toBe('project-atlas')
    const decodedAtlas = decoded.textures.find(
      (texture) => texture.id === 'project-atlas',
    )
    expect(decodedAtlas).toBeDefined()
    expect([...decodedAtlas!.pixels]).toEqual([...authoredAtlas!.pixels])

    const buffer = await exportProjectGlbAnimated(
      decoded,
      createAnimatedClips(decoded),
    )
    const glb = parseGlb(buffer)
    expect(glb.json.animations).toHaveLength(1)
    const animation = glb.json.animations[0]
    expect(animation.name).toBe('DSL Hinge')
    const targetNames = animation.channels.map((channel: Record<string, any>) =>
      String(glb.json.nodes[channel.target.node].name),
    )
    expect(targetNames.some((name: string) => name.startsWith('Hinge'))).toBe(
      true,
    )
    expect(glb.json.images).toHaveLength(1)
    const image = glb.json.images[0]
    const imageView = glb.json.bufferViews[image.bufferView]
    const imageBytes = new Uint8Array(
      glb.bin.buffer,
      glb.bin.byteOffset + (imageView.byteOffset ?? 0),
      imageView.byteLength,
    )
    expect([...decodePng(imageBytes).data]).toEqual([...authoredAtlas!.pixels])

    const gltf = await new GLTFLoader().parseAsync(buffer.slice(0), '')
    const clip = gltf.animations.find(
      (candidate) => candidate.name === 'DSL Hinge',
    )
    expect(clip).toBeDefined()
    expect(clip!.duration).toBeCloseTo(1, 6)
    expect(clip!.tracks.some((track) => track.name.startsWith('Hinge.'))).toBe(
      true,
    )

    const doorObject = gltf.scene.getObjectByName('Door_body') as THREE.Object3D
    expect(doorObject).toBeDefined()
    expect(
      meshesUnder(doorObject).some(
        (mesh) =>
          (mesh.material as THREE.MeshStandardMaterial).map !== null,
      ),
    ).toBe(true)
    const restDoorWorld = new THREE.Vector3().setFromMatrixPosition(
      doorObject.matrixWorld,
    )

    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(authored, session.revision)
    workspace.setActive(true)
    workspace.setFrame(6)
    const expectedMidPose = workspace.poseForNode(hinge.id)
    expect(expectedMidPose).not.toBeNull()

    const mixer = new THREE.AnimationMixer(gltf.scene)
    const action = mixer.clipAction(clip!)
    action.setLoop(THREE.LoopOnce, 1)
    action.clampWhenFinished = true
    action.play()
    mixer.setTime(0.5)
    gltf.scene.updateMatrixWorld(true)
    const hingeObject = gltf.scene.getObjectByName('Hinge') as THREE.Object3D
    expect(hingeObject).toBeDefined()
    const hingeWorld = new THREE.Vector3().setFromMatrixPosition(
      hingeObject.matrixWorld,
    )
    expect(hingeWorld.x).toBeCloseTo(hingePosition.x, 6)
    expect(hingeWorld.y).toBeCloseTo(hingePosition.y, 6)
    expect(hingeWorld.z).toBeCloseTo(hingePosition.z, 6)
    const hingeWorldRotation = new THREE.Quaternion().setFromRotationMatrix(
      hingeObject.matrixWorld,
    )
    const expectedRotation = new THREE.Quaternion(
      authoredRotation.x,
      authoredRotation.y,
      authoredRotation.z,
      authoredRotation.w,
    ).normalize()
    expect(hingeWorldRotation.angleTo(expectedRotation)).toBeLessThan(
      THREE.MathUtils.degToRad(0.1),
    )

    // Frame 6 is genuinely between authored keys and must match the editor's
    // own sampler, not a stored pose.
    mixer.setTime(0.25)
    gltf.scene.updateMatrixWorld(true)
    const midHingeWorld = new THREE.Vector3().setFromMatrixPosition(
      hingeObject.matrixWorld,
    )
    expect(midHingeWorld.x).toBeCloseTo(expectedMidPose!.position.x, 6)
    expect(midHingeWorld.y).toBeCloseTo(expectedMidPose!.position.y, 6)
    expect(midHingeWorld.z).toBeCloseTo(expectedMidPose!.position.z, 6)
    const midHingeRotation = new THREE.Quaternion().setFromRotationMatrix(
      hingeObject.matrixWorld,
    )
    const expectedMidRotation = new THREE.Quaternion(
      expectedMidPose!.rotation.x,
      expectedMidPose!.rotation.y,
      expectedMidPose!.rotation.z,
      expectedMidPose!.rotation.w,
    ).normalize()
    expect(midHingeRotation.angleTo(expectedMidRotation)).toBeLessThan(
      THREE.MathUtils.degToRad(0.1),
    )
    const midDoorWorld = new THREE.Vector3().setFromMatrixPosition(
      doorObject.matrixWorld,
    )
    expect(midDoorWorld.distanceTo(restDoorWorld)).toBeGreaterThan(0.1)

    mixer.stopAllAction()
    mixer.uncacheRoot(gltf.scene)
  })

  it('keeps static export when every clip is empty and omits empty clips beside nonempty ones', async () => {
    const fixture = createAnimationFixture()
    const empty: AnimationClip = {
      id: 'empty',
      name: 'Empty',
      endFrame: ANIMATION_FPS,
      loop: false,
      tracks: [],
    }

    const onlyEmpty = { ...fixture.document, clips: [empty] }
    const staticOnly = parseGlb(await exportProjectGlb(onlyEmpty))
    expect(staticOnly.json.animations).toBeUndefined()
    expect(
      staticOnly.json.nodes.some((node: Record<string, any>) =>
        Array.isArray(node.matrix),
      ),
    ).toBe(true)

    const mixed = {
      ...fixture.document,
      clips: [empty, ...commitAnimationClips(fixture.clips)],
    }
    const mixedGlb = parseGlb(await exportProjectGlb(mixed))
    expect(mixedGlb.json.animations).toHaveLength(2)
    expect(
      mixedGlb.json.animations.map(
        (animation: Record<string, any>) => animation.name,
      ),
    ).not.toContain('Empty')
  })

  it('sanitizes unique clip and target names while binding tracks by node id', async () => {
    const root = createGroup({ id: 'root', name: 'Same\u0000Name' })
    const nested = createGroup({
      id: 'nested',
      name: ' Same   Name ',
      parentGroupId: root.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0.5, y: 0, z: 0 },
      },
    })
    const part = createPart({
      id: 'part',
      name: 'Same\u0007Name',
      parentGroupId: nested.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 1, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: 'sanitize-part' }),
    })
    const document = createProject({
      id: 'sanitized',
      name: 'Sanitized',
      groups: [root, nested],
      parts: [part],
      clips: [
        {
          id: 'clip-a',
          name: 'Open\u0000Door',
          endFrame: ANIMATION_FPS,
          loop: false,
          tracks: [
            {
              nodeId: nested.id,
              keys: [frameKey(0), frameKey(ANIMATION_FPS, 1)],
            },
          ],
        },
        {
          id: 'clip-b',
          name: ' Open   Door ',
          endFrame: ANIMATION_FPS,
          loop: false,
          tracks: [
            {
              nodeId: part.id,
              keys: [frameKey(0), frameKey(ANIMATION_FPS, 1)],
            },
          ],
        },
        {
          id: 'clip-c',
          name: 'Open Door',
          endFrame: ANIMATION_FPS,
          loop: false,
          tracks: [
            {
              nodeId: root.id,
              keys: [frameKey(0), frameKey(ANIMATION_FPS, 1)],
            },
          ],
        },
      ],
    })

    const glb = parseGlb(await exportProjectGlb(document))
    const nodeNames = glb.json.nodes.map(
      (node: Record<string, any>) => node.name,
    )
    expect(new Set(nodeNames).size).toBe(nodeNames.length)
    expect(
      nodeNames.some((name: string) => /[\u0000-\u001f]/.test(name)),
    ).toBe(false)
    expect(
      glb.json.animations.map(
        (animation: Record<string, any>) => animation.name,
      ),
    ).toEqual(['Open Door', 'Open Door 2', 'Open Door 3'])

    for (const animation of glb.json.animations) {
      for (const channel of animation.channels) {
        const target = glb.json.nodes[channel.target.node]
        expect(String(target.name).endsWith(' body')).toBe(false)
      }
    }
  })

  it('rejects key times that collapse after Float32 conversion', async () => {
    const group = createGroup({ id: 'root', name: 'Root' })
    const part = createPart({
      id: 'part',
      name: 'Part',
      parentGroupId: group.id,
      mesh: createBoxMesh({ idPrefix: 'collapse-part' }),
    })
    const collapseFrame = 1_000_000_000
    const document = createProject({
      id: 'collapse',
      name: 'Collapse',
      groups: [group],
      parts: [part],
      clips: [
        {
          id: 'clip-collapse',
          name: 'Collapse',
          endFrame: collapseFrame + 1,
          loop: false,
          tracks: [
            {
              nodeId: part.id,
              keys: [
                {
                  frame: collapseFrame,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
                {
                  frame: collapseFrame + 1,
                  position: { x: 1, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
              ],
            },
          ],
        },
      ],
    })

    await expect(exportProjectGlb(document)).rejects.toThrow(/Float32/)
  })

  it('exports committed data while a workspace pose is staged or scrubbed', async () => {
    const fixture = createAnimationFixture()
    const document = withCommittedClips(fixture.document, fixture.clips)
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 0)
    workspace.setActive(true)
    workspace.setFrame(ANIMATION_FPS / 2)
    workspace.stagePose(ANIMATION_FIXTURE_NODE_IDS.door, {
      position: { x: 50, y: 50, z: 50 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
    })
    expect(workspace.getSnapshot().stagedNodeIds).toContain(
      ANIMATION_FIXTURE_NODE_IDS.door,
    )

    const glb = parseGlb(await exportProjectGlb(document))
    const doorWorld =
      worldMatrices(glb.json)[nodeIndexByName(glb.json, 'Door body')]
    expect(doorWorld[12]).toBeCloseTo(1, 6)
    expect(doorWorld[13]).toBeCloseTo(0.5, 6)
    expect(doorWorld[14]).toBeCloseTo(0, 6)

    for (const animation of glb.json.animations) {
      for (const sampler of animation.samplers) {
        const times = readAccessor(glb.json, glb.bin, sampler.input)
        expect(times[0]).toBe(0)
        expect(times[times.length - 1]).toBeCloseTo(1, 6)
      }
    }
  })

  it('exports authored scale, fills rest fallback and loops authored scale tracks', async () => {
    const fixture = createAnimationFixture()
    const hingeId = ANIMATION_FIXTURE_NODE_IDS.hinge
    const hinge = fixture.document.groups.find((group) => group.id === hingeId)!
    const identity = { x: 0, y: 0, z: 0, w: 1 }
    const hingePosition = { ...hinge.position }
    const scaleClip: AnimationClip = {
      id: 'clip-squash',
      name: 'Squash',
      endFrame: 24,
      loop: true,
      tracks: [
        {
          nodeId: hingeId,
          keys: [
            { frame: 0, position: hingePosition, rotation: identity },
            {
              frame: 12,
              position: hingePosition,
              rotation: identity,
              scale: { x: 2, y: 0.5, z: 1 },
            },
            {
              frame: 24,
              position: hingePosition,
              rotation: identity,
              scale: { x: 1, y: 1, z: 1 },
            },
          ],
        },
      ],
    }
    const document: ProjectDocument = {
      ...fixture.document,
      groups: fixture.document.groups.map((group) =>
        group.id === hingeId
          ? { ...group, scale: { x: 1.5, y: 1, z: 1 } }
          : group,
      ),
      clips: [scaleClip],
    }

    const bridge = createAnimatedClips(document)
    expect(bridge).toHaveLength(1)
    expect(bridge[0].tracks[0].keys.map((key) => key.scale)).toEqual([
      { x: 1.5, y: 1, z: 1 },
      { x: 2, y: 0.5, z: 1 },
      { x: 1, y: 1, z: 1 },
    ])

    const buffer = await exportProjectGlb(document)
    const glb = parseGlb(buffer)
    const animation = glb.json.animations[0]
    const scaleChannels = animation.channels.filter(
      (channel: Record<string, any>) => channel.target.path === 'scale',
    )
    expect(scaleChannels).toHaveLength(1)
    const scaleSampler = animation.samplers[scaleChannels[0].sampler]
    expect(readAccessor(glb.json, glb.bin, scaleSampler.input)).toEqual([
      0, 0.5, 1,
    ])
    expect(readAccessor(glb.json, glb.bin, scaleSampler.output)).toEqual([
      1.5, 1, 1, 2, 0.5, 1, 1, 1, 1,
    ])

    const validation = await validator.validateBytes(new Uint8Array(buffer), {
      maxIssues: 0,
    })
    expect(validation.issues.numErrors).toBe(0)

    const gltf = await new GLTFLoader().parseAsync(buffer.slice(0), '')
    const clip = gltf.animations.find((candidate) => candidate.name === 'Squash')!
    const hingeObject = gltf.scene.getObjectByName('Hinge') as THREE.Object3D

    // Editor preview samples the same authored key at frame 6 (0.25 s).
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 0)
    workspace.setActive(true)
    workspace.setFrame(6)
    const previewScale = workspace.poseForNode(hingeId)?.scale
    expect(previewScale).toEqual({ x: 1.75, y: 0.75, z: 1 })

    const mixer = new THREE.AnimationMixer(gltf.scene)
    const action = mixer.clipAction(clip)
    action.setLoop(THREE.LoopRepeat, Infinity)
    action.play()
    mixer.setTime(0.25)
    gltf.scene.updateMatrixWorld(true)
    expect(hingeObject.scale.x).toBeCloseTo(previewScale!.x, 5)
    expect(hingeObject.scale.y).toBeCloseTo(previewScale!.y, 5)
    expect(hingeObject.scale.z).toBeCloseTo(previewScale!.z, 5)
    // LoopRepeat wraps past the one-second duration back into the same phase.
    mixer.setTime(1.25)
    gltf.scene.updateMatrixWorld(true)
    expect(hingeObject.scale.x).toBeCloseTo(1.75, 5)
    expect(hingeObject.scale.y).toBeCloseTo(0.75, 5)
    mixer.stopAllAction()
    mixer.uncacheRoot(gltf.scene)

    // Clips authored before scale was animatable keep their old track shape.
    const legacy = withCommittedClips(fixture.document, fixture.clips)
    expect(
      createAnimatedClips(legacy)
        .flatMap((entry) => entry.tracks)
        .flatMap((track) => track.keys)
        .every((key) => key.scale === undefined),
    ).toBe(true)
    const legacyGlb = parseGlb(await exportProjectGlb(legacy))
    for (const legacyAnimation of legacyGlb.json.animations) {
      expect(
        legacyAnimation.channels.some(
          (channel: Record<string, any>) => channel.target.path === 'scale',
        ),
      ).toBe(false)
    }
  })

  it('rejects unknown nodes, duplicate clip names and non-increasing key times', () => {
    const fixture = createAnimationFixture()
    expect(() =>
      createAnimatedExportScene(fixture.document, [
        {
          name: 'Bad',
          tracks: [
            {
              nodeId: 'missing',
              keys: [
                {
                  time: 0,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
              ],
            },
          ],
        },
      ]),
    ).toThrow(/unknown node/)

    const clip = makeAnimatedClip(ANIMATION_FIXTURE_NODE_IDS.carriage)
    expect(() =>
      createAnimatedExportScene(fixture.document, [clip, { ...clip }]),
    ).toThrow(/not unique/)

    expect(() =>
      createAnimatedExportScene(fixture.document, [
        {
          name: 'NonMonotonic',
          tracks: [
            {
              nodeId: ANIMATION_FIXTURE_NODE_IDS.carriage,
              keys: [
                {
                  time: 0.5,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
                {
                  time: 0.5,
                  position: { x: 0, y: 0, z: 0 },
                  rotation: { x: 0, y: 0, z: 0, w: 1 },
                },
              ],
            },
          ],
        },
      ]),
    ).toThrow(/strictly increase/)
  })

  it('exports the same smooth corner normals through the animated path', async () => {
    const tube = createPrimitivePart({
      id: 'part-tube',
      name: 'Tube',
      kind: 'tube',
      segments: 32,
      smoothShading: true,
    })
    const document = createProject({
      id: 'project-animated-smooth',
      name: 'Animated smooth tube',
      parts: [tube],
    })
    const clip: AnimatedClip = {
      name: 'Spin',
      tracks: [
        {
          nodeId: 'part-tube',
          keys: [
            {
              time: 0,
              position: tube.position,
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
            {
              time: 1,
              position: tube.position,
              rotation: { x: 0, y: 0.70710678, z: 0, w: 0.70710678 },
            },
          ],
        },
      ],
    }

    const built = createAnimatedExportScene(document, [clip])
    try {
      const meshes = meshesUnder(built.scene)
      expect(meshes).toHaveLength(1)
      const mesh = meshes[0]
      expect(mesh.geometry.getAttribute('geometricNormal')).toBeUndefined()
      const materials = mesh.material as THREE.MeshStandardMaterial[]
      expect(materials.length).toBeGreaterThan(0)
      for (const material of materials) {
        expect(material.flatShading).toBe(false)
      }
      const normals = mesh.geometry.getAttribute('normal')
      const positions = mesh.geometry.getAttribute('position')
      let sawSmoothWallTriangle = false
      let sawFlatRimVertex = false
      for (let vertex = 0; vertex < normals.count; vertex += 1) {
        const y = positions.getY(vertex)
        if (Math.abs(y) > 0.49 && Math.abs(normals.getY(vertex)) > 0.99) {
          // Rim corners share the vertex rows with wall corners; a rim
          // triangle is identified below by its constant height.
          sawFlatRimVertex = true
        }
        if (vertex % 3 === 2) {
          const base = vertex - 2
          const heights = [0, 1, 2].map((corner) => positions.getY(base + corner))
          const isRim = heights.every((height) => Math.abs(height - heights[0]) < 1e-6)
          if (!isRim) {
            const first = {
              x: normals.getX(base),
              z: normals.getZ(base),
            }
            const varies = [1, 2].some(
              (corner) =>
                Math.abs(normals.getX(base + corner) - first.x) > 1e-4 ||
                Math.abs(normals.getZ(base + corner) - first.z) > 1e-4,
            )
            expect(normals.getY(base)).toBeCloseTo(0, 5)
            if (varies) {
              sawSmoothWallTriangle = true
            }
          } else {
            expect(Math.abs(normals.getY(base))).toBeCloseTo(1, 5)
          }
        }
      }
      expect(sawSmoothWallTriangle).toBe(true)
      expect(sawFlatRimVertex).toBe(true)
    } finally {
      built.dispose()
    }

    const buffer = await exportProjectGlbAnimated(document, [clip])
    const text = new TextDecoder('utf-8').decode(
      new Uint8Array(buffer).subarray(20),
    )
    expect(text).toContain('"animations"')
    expect(text).not.toContain('geometricNormal')
  })
})

function matrixMatches(actual: number[], expected: number[]): boolean {
  return actual.every((value, index) => Math.abs(value - expected[index]) < 1e-5)
}

function countColor(pixels: Uint8Array, color: Rgba): number {
  let count = 0
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (
      pixels[offset] === color[0] &&
      pixels[offset + 1] === color[1] &&
      pixels[offset + 2] === color[2] &&
      pixels[offset + 3] === color[3]
    ) {
      count += 1
    }
  }
  return count
}

function meshesUnder(root: THREE.Object3D): THREE.Mesh[] {
  const meshes: THREE.Mesh[] = []
  root.traverse((object) => {
    if ((object as THREE.Mesh).isMesh) meshes.push(object as THREE.Mesh)
  })
  return meshes
}

describe('camera animation tracks leave model GLB unchanged (FL8.10)', () => {
  it('round-trips cameraTracks through archive and exports only original model tracks', async () => {
    const fixture = createAnimationFixture()
    const baseDocument = withCommittedClips(fixture.document, fixture.clips)
    const camera = {
      id: ANIMATION_FIXTURE_NODE_IDS.door,
      name: 'Same-string camera',
      position: { x: 0, y: 2, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      projection: 'perspective' as const,
      fovDegrees: 50,
    }
    const cameraTrack = {
      cameraId: camera.id,
      keys: [
        {
          frame: 0,
          eye: { x: 0, y: 2, z: 10 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          focus: 10,
          fovDegrees: 50,
        },
        {
          frame: 12,
          eye: { x: 4, y: 3, z: 6 },
          rotation: { x: 0.13052619, y: 0, z: 0, w: 0.99144486 },
          focus: 8,
          fovDegrees: 65,
          shift: { x: 0.2, y: -0.1 },
        },
      ],
    }
    const withCamera: ProjectDocument = {
      ...baseDocument,
      cameras: [camera],
      clips: baseDocument.clips.map((clip, index) =>
        index === 0
          ? { ...clip, cameraTracks: [cameraTrack] }
          : clip,
      ),
    }
    const saved = decodeProjectArchive(encodeProjectArchive(withCamera))
    expect(saved.clips[0].cameraTracks).toEqual([cameraTrack])
    expect(saved.cameras).toEqual([camera])
    expect(saved.clips[0].tracks).toEqual(baseDocument.clips[0].tracks)

    const baseStatic = parseGlb(await exportProjectGlb(baseDocument))
    const cameraStatic = parseGlb(await exportProjectGlb(saved))
    const baseAnimated = parseGlb(await exportProjectGlbAnimated(baseDocument, fixture.clips))
    const cameraAnimated = parseGlb(await exportProjectGlbAnimated(saved, fixture.clips))

    // Model geometry nodes and static matrices stay identical.
    expect(cameraStatic.json.nodes.length).toBe(baseStatic.json.nodes.length)
    expect(cameraStatic.json.meshes).toEqual(baseStatic.json.meshes)
    const baseWorld = worldMatrices(baseStatic.json)
    const cameraWorld = worldMatrices(cameraStatic.json)
    for (let index = 0; index < baseWorld.length; index += 1) {
      matrixClose(cameraWorld[index], baseWorld[index])
    }

    // Animated GLB keeps only the original model tracks: same clips, nodes,
    // channels, accessor data and no camera node or camera animation.
    const summarize = (glb: GlbChunks) => ({
      nodeNames: glb.json.nodes.map((node: Record<string, any>) => node.name),
      animations: glb.json.animations.map((animation: Record<string, any>) => ({
        name: animation.name,
        channels: animation.channels.map((channel: Record<string, any>) => ({
          path: channel.target.path,
          node: glb.json.nodes[channel.target.node].name,
        })),
        samplers: animation.samplers.map((sampler: Record<string, any>) => ({
          interpolation: sampler.interpolation ?? 'LINEAR',
          times: readAccessor(glb.json, glb.bin, sampler.input),
          values: readAccessor(glb.json, glb.bin, sampler.output),
        })),
      })),
    })
    const baseSummary = summarize(baseAnimated)
    const cameraSummary = summarize(cameraAnimated)
    expect(cameraSummary).toEqual(baseSummary)
    expect(cameraSummary.animations).toHaveLength(2)
    expect(
      cameraSummary.nodeNames.some((name: string) =>
        String(name).includes('Same-string camera'),
      ),
    ).toBe(false)
    expect(
      cameraSummary.animations.every((animation: { channels: { node: string }[] }) =>
        animation.channels.every(
          (channel) => channel.node !== 'Same-string camera',
        ),
      ),
    ).toBe(true)
  })
})
