/**
 * S6: one skeletal animation library shared across model variants.
 * Two differently shaped skinned bodies (different part ids, vertex
 * counts and weights, same skin-v1 rig) play Bend from one mesh-free
 * skin-declared library; final-byte validation refuses renamed bones,
 * wrong rests, stripped declarations, direct part keys, unsupported
 * importer evidence and mixed profiles — each naming its binding.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import validator from 'gltf-validator'
import { encode as encodePng } from 'fast-png'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { createPart, type ProjectDocument } from '../editor/document'
import { armDocument, boundArmDocument } from '../editor/partSkin.fixture'
import { applySkinBindPlan, planSkinBind } from '../editor/partSkin'
import {
  compareSkeletalModelAndLibrary,
  describeGlbProfile,
  exportProjectGlb,
  exportProjectGlbAnimationLibrary,
  planSkeletalExport,
  skeletalLibraryExpectation,
  validateSkeletalLibraryBytes,
  type SharedRigExportError,
} from './exportGlb'

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data as ArrayLike<number>)
    this.width = width
    this.height = height
  }
}
class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (this.image === null) throw new Error('test canvas has no image data')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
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
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected test DOM element "${tag}"`)
      return new TestCanvas()
    },
  })
})

type Json = Record<string, any>

function parseGlb(buffer: ArrayBuffer): { json: Json; bin: Uint8Array } {
  const view = new DataView(buffer)
  let offset = 12
  let json: Json | null = null
  let bin: Uint8Array | null = null
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, start, length)).replace(/\0+$/u, ''))
    else if (type === 0x004e4942) bin = new Uint8Array(buffer, start, length)
    offset = start + length
  }
  if (json === null) throw new Error('missing JSON chunk')
  return { json, bin: bin ?? new Uint8Array(0) }
}

function rebuildGlb(json: Json, bin: Uint8Array): ArrayBuffer {
  const jb = new TextEncoder().encode(JSON.stringify(json))
  const jpad = Math.ceil(jb.byteLength / 4) * 4
  const bpad = bin.byteLength ? Math.ceil(bin.byteLength / 4) * 4 : 0
  const out = new Uint8Array(12 + 8 + jpad + (bin.byteLength ? 8 + bpad : 0))
  const v = new DataView(out.buffer)
  v.setUint32(0, 0x46546c67, true)
  v.setUint32(4, 2, true)
  v.setUint32(8, out.byteLength, true)
  v.setUint32(12, jpad, true)
  v.setUint32(16, 0x4e4f534a, true)
  out.set(jb, 20)
  out.fill(0x20, 20 + jb.byteLength, 20 + jpad)
  if (bin.byteLength) {
    const h = 20 + jpad
    v.setUint32(h, bpad, true)
    v.setUint32(h + 4, 0x004e4942, true)
    out.set(bin, h + 8)
  }
  return out.buffer as ArrayBuffer
}

function mutatedLibrary(buffer: ArrayBuffer, mutate: (json: Json) => void): ArrayBuffer {
  const { json, bin } = parseGlb(buffer)
  mutate(json)
  return rebuildGlb(json, bin)
}

/** Second body: sleeve with different ids, counts and weights, same rig. */
function sleeveDocument(): ProjectDocument {
  const doc = armDocument()
  const sleeve = createPart({
    id: 'part-sleeve',
    name: 'Sleeve',
    parentGroupId: null,
    mesh: {
      vertices: [
        { id: 's-base', position: { x: 1, y: 0, z: 0 } },
        { id: 's-mid-l', position: { x: -0.2, y: 1, z: 0 } },
        { id: 's-mid-r', position: { x: 0.2, y: 1, z: 0 } },
        { id: 's-tip', position: { x: 0, y: 2, z: 0 } },
        { id: 's-side', position: { x: 0.3, y: 1.5, z: 0 } },
      ],
      faces: [
        { id: 's-f1', vertexIds: ['s-base', 's-mid-l', 's-tip'], baseColor: [160, 180, 255, 255], textureId: null, slot: null, uvs: null },
        { id: 's-f2', vertexIds: ['s-mid-l', 's-mid-r', 's-tip'], baseColor: [160, 180, 255, 255], textureId: null, slot: null, uvs: null },
        { id: 's-f3', vertexIds: ['s-mid-r', 's-side', 's-tip'], baseColor: [160, 180, 255, 255], textureId: null, slot: null, uvs: null },
      ],
    },
  })
  const swapped: ProjectDocument = { ...doc, parts: [sleeve], skins: [] }
  const plan = planSkinBind(swapped, 'part-sleeve', [
    { vertexId: 's-base', influences: [{ bindingName: 'shoulder', weight: 1 }] },
    { vertexId: 's-mid-l', influences: [{ bindingName: 'elbow', weight: 1 }] },
    { vertexId: 's-mid-r', influences: [{ bindingName: 'shoulder', weight: 0.5 }, { bindingName: 'elbow', weight: 0.5 }] },
    { vertexId: 's-tip', influences: [{ bindingName: 'shoulder', weight: 0.25 }, { bindingName: 'elbow', weight: 0.75 }] },
    { vertexId: 's-side', influences: [{ bindingName: 'elbow', weight: 1 }] },
  ])
  return applySkinBindPlan(swapped, plan)
}

async function loadGlb(buffer: ArrayBuffer) {
  return new GLTFLoader().parseAsync(
    buffer.slice(0),
    '',
  )
}

function skinnedMeshOf(gltf: Awaited<ReturnType<typeof loadGlb>>): THREE.SkinnedMesh {
  let found: THREE.SkinnedMesh | null = null
  gltf.scene.traverse((o) => {
    if ((o as THREE.SkinnedMesh).isSkinnedMesh && (o as THREE.SkinnedMesh).skeleton) found = o as THREE.SkinnedMesh
  })
  if (found === null) throw new Error('no skinned mesh in loaded GLB')
  return found
}

/** CPU-skin one point with explicit `[jointName, weight]` influences. */
function deformedPoint(
  mesh: THREE.SkinnedMesh,
  point: readonly number[],
  influences: readonly (readonly [string, number])[],
): number[] {
  mesh.updateMatrixWorld(true)
  const skeleton = mesh.skeleton!
  const v = new THREE.Vector3(point[0]!, point[1]!, point[2]!)
  const out = new THREE.Vector3()
  for (const [binding, weight] of influences) {
    const index = skeleton.bones.findIndex((b) => b.name === binding)
    if (index < 0) throw new Error(`bone "${binding}" missing`)
    const skinMatrix = new THREE.Matrix4().multiplyMatrices(
      skeleton.bones[index]!.matrixWorld,
      skeleton.boneInverses[index]!,
    )
    out.add(v.clone().applyMatrix4(skinMatrix).multiplyScalar(weight))
  }
  return [out.x, out.y, out.z]
}

const near = (a: readonly number[], b: readonly number[], tol = 2e-3) =>
  a.length === b.length && a.every((v, i) => Math.abs(v - b[i]!) <= tol)

describe('skeletal library shared across variants (S6)', () => {
  it('one mesh-free skin-declared library plays Bend on two differently shaped bodies', async () => {
    const arm = boundArmDocument()
    const sleeve = sleeveDocument()
    const [modelA, modelB, library] = await Promise.all([
      exportProjectGlb(arm, { profile: 'skeletal', mode: 'model-only' }),
      exportProjectGlb(sleeve, { profile: 'skeletal', mode: 'model-only' }),
      exportProjectGlb(arm, { profile: 'skeletal', mode: 'animation-library', clipIds: ['bend'] }),
    ])

    // Models differ in mesh identity/count; library is mesh-free.
    const descA = describeGlbProfile(modelA)
    const descB = describeGlbProfile(modelB)
    const descLib = describeGlbProfile(library)
    expect(descA.profile).toBe('skeletal-model')
    expect(descB.profile).toBe('skeletal-model')
    expect(descA.skinJointNames).toEqual(['shoulder', 'elbow'])
    expect(descB.skinJointNames).toEqual(['shoulder', 'elbow'])
    expect(descLib.profile).toBe('skeletal-library')
    expect(descLib.meshes).toBe(0)
    expect(descLib.materials).toBe(0)
    expect(descLib.textures).toBe(0)
    expect(descLib.skinJointNames).toEqual(['shoulder', 'elbow'])
    expect(descLib.animations).toEqual(['Bend'])
    const posCount = (buf: ArrayBuffer) => {
      const { json } = parseGlb(buf)
      return json.accessors.filter((a: Json) => a.type === 'VEC3').reduce((s: number, a: Json) => s + a.count, 0)
    }
    expect(posCount(modelA)).not.toBe(posCount(modelB))

    // Khronos-clean final bytes for the library.
    const report = await validator.validateBytes(new Uint8Array(library), { maxIssues: 1000 })
    expect(report.issues.numErrors).toBe(0)

    // Cross-checks pass for both variants.
    expect(compareSkeletalModelAndLibrary(modelA, library).ok).toBe(true)
    expect(compareSkeletalModelAndLibrary(modelB, library).ok).toBe(true)
    expect(validateSkeletalLibraryBytes(library).ok).toBe(true)

    // Play the library clip on each loaded model.
    const libGltf = await loadGlb(library)
    const bend = libGltf.animations.find((c) => c.name === 'Bend')
    expect(bend).toBeDefined()

    const gltfA = await loadGlb(modelA)
    const meshA = skinnedMeshOf(gltfA)
    const mixerA = new THREE.AnimationMixer(gltfA.scene)
    const actionA = mixerA.clipAction(bend!)
    actionA.setLoop(THREE.LoopOnce, 1)
    actionA.clampWhenFinished = true
    actionA.play()
    mixerA.update(1)
    gltfA.scene.updateMatrixWorld(true)
    expect(near(deformedPoint(meshA, [0, 2, 0], [['shoulder', 0.5], ['elbow', 0.5]]), [-0.5, 1.5, 0])).toBe(true)

    const gltfB = await loadGlb(modelB)
    const meshB = skinnedMeshOf(gltfB)
    const mixerB = new THREE.AnimationMixer(gltfB.scene)
    const actionB = mixerB.clipAction(bend!)
    actionB.setLoop(THREE.LoopOnce, 1)
    actionB.clampWhenFinished = true
    actionB.play()
    mixerB.update(1)
    gltfB.scene.updateMatrixWorld(true)
    // Sleeve tip is 25% shoulder / 75% elbow: bent elbow part is (-1,1,0).
    expect(near(deformedPoint(meshB, [0, 2, 0], [['shoulder', 0.25], ['elbow', 0.75]]), [-0.75, 1.25, 0])).toBe(true)
  })

  it('final-byte validation names renamed bone, wrong rest, stripped declaration, order and direct keys', async () => {
    const library = await exportProjectGlb(boundArmDocument(), {
      profile: 'skeletal',
      mode: 'animation-library',
      clipIds: ['bend'],
    })
    const expected = skeletalLibraryExpectation(planSkeletalExport(boundArmDocument()), ['Bend'])
    expect(validateSkeletalLibraryBytes(library, expected).ok).toBe(true)

    const renamed = mutatedLibrary(library, (json) => {
      json.nodes.find((n: Json) => n.name === 'elbow').name = 'elbow_renamed'
    })
    const renamedResult = validateSkeletalLibraryBytes(renamed, expected)
    expect(renamedResult.ok).toBe(false)
    expect(renamedResult.issues.join(' ')).toMatch(/elbow/)

    const wrongRest = mutatedLibrary(library, (json) => {
      json.nodes.find((n: Json) => n.name === 'elbow').translation = [0, 1.5, 0]
    })
    const wrongRestResult = validateSkeletalLibraryBytes(wrongRest, expected)
    expect(wrongRestResult.ok).toBe(false)
    expect(wrongRestResult.issues.join(' ')).toMatch(/elbow.*wrong rest|wrong rest.*elbow/)

    const stripped = mutatedLibrary(library, (json) => {
      delete json.skins
    })
    const strippedResult = validateSkeletalLibraryBytes(stripped)
    expect(strippedResult.ok).toBe(false)
    expect(strippedResult.issues.join(' ')).toMatch(/no skin declaration \(stripped\)/)

    const reordered = mutatedLibrary(library, (json) => {
      json.skins[0].joints.reverse()
    })
    const reorderedResult = validateSkeletalLibraryBytes(reordered, expected)
    expect(reorderedResult.ok).toBe(false)
    expect(reorderedResult.issues.join(' ')).toMatch(/joint order|inverse bind|first joint/)

    const directKey = mutatedLibrary(library, (json) => {
      const container = json.nodes.findIndex((n: Json) => n.name.endsWith('_Rig'))
      json.animations[0].channels[0].target.node = container
    })
    const directResult = validateSkeletalLibraryBytes(directKey)
    expect(directResult.ok).toBe(false)
    expect(directResult.issues.join(' ')).toMatch(/direct part key/)

    // Unsupported importer evidence is refused by name.
    const badImporter = validateSkeletalLibraryBytes(library, undefined, {
      engineVersion: '4.6.2.stable',
      importer: 'scene',
      fps: 24,
    })
    expect(badImporter.ok).toBe(false)
    expect(badImporter.issues.join(' ')).toMatch(/unsupported importer/)
    const goodImporter = validateSkeletalLibraryBytes(library, undefined, {
      engineVersion: '4.7.2.stable.official',
      importer: 'animation_library',
      fps: 120,
      animationImport: true,
      trimming: false,
      removeImmutableTracks: true,
      importRestAsReset: false,
      optimizerEnabled: false,
    })
    expect(goodImporter.ok).toBe(true)
  })

  it('final-byte validation names wrong bind, wrong track path, wrong timing, rest scale and importer mismatches', async () => {
    const library = await exportProjectGlb(boundArmDocument(), {
      profile: 'skeletal',
      mode: 'animation-library',
      clipIds: ['bend'],
    })
    const model = await exportProjectGlb(boundArmDocument(), { profile: 'skeletal', mode: 'model-only' })
    const { createAnimatedClips } = await import('./projectAnimationExport')
    const withTracks = skeletalLibraryExpectation(
      planSkeletalExport(boundArmDocument()),
      ['Bend'],
      createAnimatedClips(boundArmDocument(), { clipIds: new Set(['bend']) }),
    )
    expect(validateSkeletalLibraryBytes(library, withTracks).ok).toBe(true)

    // Wrong inverse bind: corrupt one float in the MAT4 accessor BIN data.
    const wrongBind = (() => {
      const { json, bin } = parseGlb(library)
      const acc = json.accessors[json.skins[0].inverseBindMatrices]
      const bv = json.bufferViews[acc.bufferView]
      const at = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0) + 16 * 4 + 13 * 4 // joint 1, element 13
      new DataView(bin.buffer, bin.byteOffset, bin.byteLength).setFloat32(at, 99, true)
      return rebuildGlb(json, bin)
    })()
    const bindResult = validateSkeletalLibraryBytes(new Uint8Array(wrongBind), withTracks)
    expect(bindResult.ok).toBe(false)
    expect(bindResult.issues.join(' ')).toMatch(/inverse bind for joint "elbow"/)
    // Cross-check also catches it via implied meshToRigAtBind consistency.
    const crossBind = compareSkeletalModelAndLibrary(model, new Uint8Array(wrongBind))
    expect(crossBind.ok).toBe(false)
    expect(crossBind.issues.join(' ')).toMatch(/inverse-bind mismatch.*elbow|elbow.*inverse-bind/)

    // Wrong track path: weights is not a joint channel; scale rest mutated.
    const wrongPath = mutatedLibrary(library, (json) => {
      json.animations[0].channels[0].target.path = 'weights'
    })
    const pathResult = validateSkeletalLibraryBytes(new Uint8Array(wrongPath), withTracks)
    expect(pathResult.ok).toBe(false)
    expect(pathResult.issues.join(' ')).toMatch(/invalid path "weights"|wrong track path/)

    const wrongScaleRest = mutatedLibrary(library, (json) => {
      json.nodes.find((n: Json) => n.name === 'elbow').scale = [2, 2, 2]
    })
    const scaleResult = validateSkeletalLibraryBytes(new Uint8Array(wrongScaleRest), withTracks)
    expect(scaleResult.ok).toBe(false)
    expect(scaleResult.issues.join(' ')).toMatch(/elbow.*rest scale mismatch/)

    // Wrong timing: corrupt a sampler input time so duration changes.
    const wrongTiming = (() => {
      const { json, bin } = parseGlb(library)
      const sampler = json.animations[0].samplers[0]
      const acc = json.accessors[sampler.input]
      const bv = json.bufferViews[acc.bufferView]
      const at = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0) + (acc.count - 1) * 4
      new DataView(bin.buffer, bin.byteOffset, bin.byteLength).setFloat32(at, 2, true)
      return rebuildGlb(json, bin)
    })()
    const timingResult = validateSkeletalLibraryBytes(new Uint8Array(wrongTiming), withTracks)
    expect(timingResult.ok).toBe(false)
    expect(timingResult.issues.join(' ')).toMatch(/times mismatch|wrong timing/)

    // Importer evidence: each wrong/missing field failed by name.
    const baseEvidence = {
      engineVersion: '4.7.2.stable.official',
      importer: 'animation_library',
      fps: 120,
      animationImport: true,
      trimming: false,
      removeImmutableTracks: true,
      importRestAsReset: false,
      optimizerEnabled: false,
    } as const
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ['trimming', { trimming: true }, /animation\/trimming/],
      ['removeImmutableTracks', { removeImmutableTracks: false }, /remove_immutable_tracks/],
      ['importRestAsReset', { importRestAsReset: true }, /import_rest_as_RESET/],
      ['optimizerEnabled', { optimizerEnabled: true }, /optimizer/],
      ['animationImport', { animationImport: false }, /animation\/import/],
      ['missing trimming', { trimming: undefined }, /missing "trimming"/],
      ['missing removeImmutableTracks', { removeImmutableTracks: undefined }, /missing "removeImmutableTracks"/],
    ]
    for (const [label, patch, pattern] of cases) {
      const result = validateSkeletalLibraryBytes(library, undefined, { ...baseEvidence, ...patch } as never)
      expect(result.ok, label).toBe(false)
      expect(result.issues.join(' '), label).toMatch(pattern)
    }
  })

  it('mixed profiles are refused explicitly in both directions', async () => {
    const arm = boundArmDocument()
    const library = await exportProjectGlb(arm, {
      profile: 'skeletal',
      mode: 'animation-library',
      clipIds: ['bend'],
    })
    const riggedLibrary = mutatedLibrary(library, (json) => {
      delete json.skins
    })
    const model = await exportProjectGlb(arm, { profile: 'skeletal', mode: 'model-only' })
    const cross = compareSkeletalModelAndLibrary(model, riggedLibrary, { model: 'arm.glb', library: 'rigid-lib.glb' })
    expect(cross.ok).toBe(false)
    expect(cross.issues.join(' ')).toMatch(/mixed export profiles refused.*arm\.glb.*rigid-lib\.glb|mixed export profiles refused/)

    // Rigid profile library on a skeletal document: refused, named.
    await expect(
      exportProjectGlb(arm, { profile: 'rigid', mode: 'animation-library', clipIds: ['bend'] }),
    ).rejects.toThrowError(/Mixed export profiles refused.*skeletal/i)

    // Skeletal library on a rigid document: refused, named.
    const rigid = armDocument()
    const error = await exportProjectGlb(rigid, {
      profile: 'skeletal',
      mode: 'animation-library',
      clipIds: ['bend'],
    }).then(
      () => null,
      (e: unknown) => e as SharedRigExportError,
    )
    expect(error).not.toBeNull()
    expect(error!.message).toMatch(/Mixed export profiles refused|skin-v1|persisted native skin/)
    expect(error!.code).toBe('skinned-export-unsupported')
  })

  it('legacy animation-library wrapper delegates to the gated skeletal path for skin-v1 documents', async () => {
    const wrapped = await exportProjectGlbAnimationLibrary(boundArmDocument(), ['bend'])
    const desc = describeGlbProfile(wrapped)
    expect(desc.profile).toBe('skeletal-library')
    expect(desc.hasSkin).toBe(true)
    expect(validateSkeletalLibraryBytes(wrapped).ok).toBe(true)
  })

  it('mismatched joint reports its binding instead of remaining silently still', async () => {
    const model = await exportProjectGlb(boundArmDocument(), { profile: 'skeletal', mode: 'model-only' })
    const library = await exportProjectGlb(boundArmDocument(), {
      profile: 'skeletal',
      mode: 'animation-library',
      clipIds: ['bend'],
    })
    const renamed = mutatedLibrary(library, (json) => {
      json.nodes.find((n: Json) => n.name === 'elbow').name = 'elbow_x'
    })
    const cross = compareSkeletalModelAndLibrary(model, renamed, { model: 'arm.glb', library: 'bad-lib.glb' })
    expect(cross.ok).toBe(false)
    expect(cross.issues.join(' ')).toMatch(/elbow/)
  })
})

describe('skeletal library property lane reporting (M03 repair B2)', () => {
  it('carries animationPropertyLimitations extras in library bytes and still passes the byte gate', async () => {
    const arm = boundArmDocument()
    arm.materials = [{ id: 'mat-lamp', name: 'Lamp', color: [255, 200, 100, 255] }]
    arm.clips[0].propertyTracks = [
      { targetKind: 'material', targetId: 'mat-lamp', property: 'emissiveStrength', keys: [{ frame: 0, value: 2 }] },
      { targetKind: 'node', targetId: 'g-elbow', property: 'visible', keys: [{ frame: 12, value: false }] },
    ]
    const library = await exportProjectGlb(arm, { profile: 'skeletal', mode: 'animation-library', clipIds: ['bend'] })
    const { json } = parseGlb(library)
    const lines = json.asset?.extras?.animationPropertyLimitations
    expect(Array.isArray(lines)).toBe(true)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"bend"')
    expect(lines[0]).toContain('material.emissiveStrength on "mat-lamp"')
    expect(lines[0]).toContain('node.visible on "g-elbow"')
    expect(lines[0]).toContain('not represented in glTF animation export')
    // Final-byte gate accepts the extras-carrying bytes.
    expect(validateSkeletalLibraryBytes(library).ok).toBe(true)
    expect(describeGlbProfile(library).profile).toBe('skeletal-library')
  })

  it('lane-less skeletal libraries carry no property extras (bytes unchanged)', async () => {
    const library = await exportProjectGlb(boundArmDocument(), { profile: 'skeletal', mode: 'animation-library', clipIds: ['bend'] })
    const { json } = parseGlb(library)
    expect(json.asset?.extras?.animationPropertyLimitations).toBeUndefined()
  })
})
