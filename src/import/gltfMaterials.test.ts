import { BufferGeometry, Float32BufferAttribute, Group, Mesh, MeshStandardMaterial } from 'three'
import { encode as encodePng } from 'fast-png'
import { describe, expect, it } from 'vitest'
import {
  createProject,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { serializeProjectManifest } from '../storage/projectManifest'
import type {
  GltfSourceImageMetadata,
  GltfSourceMaterialMetadata,
  GltfSourceMetadata,
} from './gltfImport'
import { convertGltfScene } from './gltfScene'
import { importGltfMaterials } from './gltfMaterials'

interface FixtureImage {
  name: string
  uri: string | null
  width: number
  height: number
  pixels: Uint8Array
}

function patternPixels(width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      pixels[offset] = (x * 37 + y * 11 + 3) & 0xff
      pixels[offset + 1] = (x * 13 + y * 53 + 7) & 0xff
      pixels[offset + 2] = (x * 97 + y * 5 + 19) & 0xff
      pixels[offset + 3] =
        x === 0 && y === 0 ? 64 : x === width - 1 && y === height - 1 ? 200 : 255
    }
  }
  return pixels
}

function encodedImage(image: FixtureImage): Uint8Array {
  return encodePng({
    width: image.width,
    height: image.height,
    data: image.pixels,
    channels: 4,
    depth: 8,
  })
}

function imageMetadata(
  image: FixtureImage,
  index: number,
): GltfSourceImageMetadata {
  return {
    index,
    name: image.name,
    uri: image.uri,
    mimeType: 'image/png',
    width: image.width,
    height: image.height,
    source: image.uri === null ? 'buffer-view' : 'file',
    bytes: encodedImage(image),
  }
}

function materialMetadata(
  index: number,
  name: string,
  baseColorFactor: readonly [number, number, number, number],
  imageIndex: number | null,
): GltfSourceMaterialMetadata {
  return {
    index,
    name,
    authoredName: name,
    baseColorFactor,
    baseColorTextureIndex: imageIndex,
    baseColorImageIndex: imageIndex,
    baseColorImageUri: null,
    alphaMode: 'OPAQUE',
    alphaModeExplicit: false,
    alphaCutoffExplicit: false,
    alphaCutoff: 0.5,
    emissiveFactor: null,
    emissiveStrength: 1,
    doubleSided: false,
    unlit: false,
    metallicFactor: 1,
    roughnessFactor: 1,
    textureSlots: imageIndex === null ? [] : ['baseColor'],
  }
}

function metadataFor(
  images: readonly FixtureImage[],
  materials: readonly GltfSourceMaterialMetadata[],
): GltfSourceMetadata {
  return {
    fileName: 'material-fixture.gltf',
    format: 'gltf',
    assetVersion: '2.0',
    generator: 'lowpoly-modler test',
    defaultScene: 0,
    sceneCount: 1,
    nodeCount: materials.length,
    meshCount: materials.length,
    materialCount: materials.length,
    vertexCount: materials.length * 3,
    triangleCount: materials.length,
    materials,
    images: images.map(imageMetadata),
    buffers: [],
  }
}

function triangleMesh(
  name: string,
  materialName: string,
  uvs: readonly number[] = [0, 0, 1, 0, 0, 1],
): Mesh {
  const geometry = new BufferGeometry()
  geometry.setAttribute(
    'position',
    new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3),
  )
  geometry.setAttribute('uv', new Float32BufferAttribute(uvs, 2))
  geometry.setIndex([0, 1, 2])
  const material = new MeshStandardMaterial({ name: materialName })
  const mesh = new Mesh(geometry, material)
  mesh.name = name
  return mesh
}

async function importScene(
  scene: Group,
  metadata: GltfSourceMetadata,
  idPrefix: string,
  readImage?: Parameters<typeof importGltfMaterials>[1]['readImage'],
) {
  const converted = convertGltfScene({ scene, metadata }, { idPrefix })
  if (!converted.ok) {
    throw new Error(converted.errors.map((error) => error.message).join('; '))
  }
  return importGltfMaterials(converted.scene, { idPrefix, readImage })
}

function documentFromImport(
  groups: readonly GroupRecord[],
  parts: readonly PartRecord[],
  textures: readonly TextureRecord[],
): ProjectDocument {
  return createProject({
    id: 'project-imported-materials',
    name: 'Imported materials fixture',
    groups: [...groups],
    parts: [...parts],
    textures: [...textures],
  })
}

describe('importGltfMaterials', () => {
  it('creates a solid face from the sRGB-converted linear base colour', async () => {
    const scene = new Group()
    scene.name = 'Scene'
    scene.add(triangleMesh('Body', 'Body'))
    const metadata = metadataFor(
      [],
      [materialMetadata(0, 'Body', [0.5, 0.25, 0.125, 1], null)],
    )

    const result = await importScene(scene, metadata, 'import-solid')
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const face = result.parts[0].mesh.faces[0]
    expect(face.baseColor).toEqual([188, 137, 99, 255])
    expect(face.textureId).toBeNull()
    expect(face.slot).toBeNull()
    expect(face.uvs).toBeNull()
    expect(result.textures).toEqual([])
    expect(result.stats).toMatchObject({
      solidFaceCount: 1,
      mappedFaceCount: 0,
      textureCount: 0,
    })
  })

  it('keeps asymmetric pixels and upper-left UVs when mapping an image', async () => {
    const image: FixtureImage = {
      name: 'paint.png',
      uri: 'paint.png',
      width: 4,
      height: 3,
      pixels: patternPixels(4, 3),
    }
    const scene = new Group()
    scene.name = 'Scene'
    scene.add(
      triangleMesh('Panel', 'Panel', [0.05, 0.1, 0.95, 0.2, 0.3, 0.9]),
    )
    const metadata = metadataFor(
      [image],
      [materialMetadata(0, 'Panel', [1, 1, 1, 1], 0)],
    )

    const result = await importScene(scene, metadata, 'import-image')
    expect(result.ok).toBe(true)
    if (!result.ok) return

    const face = result.parts[0].mesh.faces[0]
    expect(face.textureId).toBe('import-image-texture-1')
    expect(face.slot).toBe(0)
    expect(face.uvs).not.toBeNull()
    if (face.uvs === null) return
    expect(face.uvs.map((uv) => [uv.u, uv.v])).toEqual([
      [expect.closeTo(0.05, 6), expect.closeTo(0.1, 6)],
      [expect.closeTo(0.95, 6), expect.closeTo(0.2, 6)],
      [expect.closeTo(0.3, 6), expect.closeTo(0.9, 6)],
    ])

    expect(result.textures).toHaveLength(1)
    const texture = result.textures[0]
    expect(texture.kind).toBe('imported')
    expect(texture.source).toEqual({
      name: 'paint.png',
      uri: 'paint.png',
      mimeType: 'image/png',
      width: 4,
      height: 3,
      wrap: 'clamp',
    })
    expect(texture.width).toBe(4)
    expect(texture.height).toBe(3)
    expect(texture.pixels).toEqual(image.pixels)
    expect(result.stats).toMatchObject({
      solidFaceCount: 0,
      mappedFaceCount: 1,
      textureCount: 1,
    })
  })

  it('clamps float32 drift at the image edge without moving in-range UVs', async () => {
    const image: FixtureImage = {
      name: 'edge.png',
      uri: null,
      width: 1,
      height: 1,
      pixels: Uint8Array.of(1, 2, 3, 255),
    }
    const scene = new Group()
    scene.name = 'Scene'
    scene.add(
      triangleMesh('Edge', 'Edge', [-1e-5, 0.5, 1.00001, 0.5, 0.5, 0.5]),
    )
    const metadata = metadataFor(
      [image],
      [materialMetadata(0, 'Edge', [1, 1, 1, 1], 0)],
    )

    const result = await importScene(scene, metadata, 'import-edge')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const face = result.parts[0].mesh.faces[0]
    expect(face.uvs).toEqual([
      { u: 0, v: 0.5 },
      { u: 1, v: 0.5 },
      { u: 0.5, v: 0.5 },
    ])
  })

  it('keeps tinted image pixels pristine and shared, tints ride records/faces (M3)', async () => {
    const image: FixtureImage = {
      name: 'white.png',
      uri: null,
      width: 2,
      height: 1,
      pixels: Uint8Array.of(255, 255, 255, 255, 255, 255, 255, 255),
    }
    const scene = new Group()
    scene.name = 'Scene'
    scene.add(
      triangleMesh('Tinted', 'Tinted'),
      triangleMesh('Plain', 'Plain'),
      triangleMesh('Tinted again', 'Tinted again'),
    )
    const metadata = metadataFor(
      [image],
      [
        materialMetadata(0, 'Tinted', [0.5, 1, 1, 1], 0),
        materialMetadata(1, 'Plain', [1, 1, 1, 1], 0),
        materialMetadata(2, 'Tinted again', [0.5, 1, 1, 1], 0),
      ],
    )

    const first = await importScene(scene, metadata, 'import-tint')
    expect(first.ok).toBe(true)
    if (!first.ok) return

    // M3: one pristine shared texture; tints are factors, not baked pixels.
    expect(first.textures).toHaveLength(1)
    const shared = first.textures[0]
    expect([...shared.pixels]).toEqual([255, 255, 255, 255, 255, 255, 255, 255])
    expect(first.stats.reusedImageFaceCount).toBe(2)
    expect(first.stats.tintBakedTextureCount).toBe(0)
    expect(
      first.warnings.some((warning) =>
        warning.message.includes('Baked the base-colour tint'),
      ),
    ).toBe(false)

    const tintedFaces = first.parts
      .flatMap((part) => part.mesh.faces)
      .filter((face) => face.textureId === shared.id)
    expect(tintedFaces).toHaveLength(3)
    const tintedRecord = first.materials.find((m) => m.name === 'Tinted')!
    expect(tintedRecord.mapTint).toEqual([0.5, 1, 1])
    const plainRecord = first.materials.find((m) => m.name === 'Plain')!
    expect(plainRecord).not.toHaveProperty('mapTint')

    const second = await importScene(scene, metadata, 'import-tint-2')
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.textures.map((texture) => texture.id)).not.toEqual(
      first.textures.map((texture) => texture.id),
    )
  })

  it('round-trips two image sizes through an archive without the source files', async () => {
    const wide: FixtureImage = {
      name: 'wide.png',
      uri: 'textures/wide.png',
      width: 5,
      height: 2,
      pixels: patternPixels(5, 2),
    }
    const tall: FixtureImage = {
      name: 'tall.png',
      uri: null,
      width: 3,
      height: 4,
      pixels: patternPixels(3, 4),
    }
    const scene = new Group()
    scene.name = 'Scene'
    scene.add(
      triangleMesh('Wide', 'Wide', [0, 0, 1, 0, 0, 1]),
      triangleMesh('Tall', 'Tall', [0.2, 0.3, 0.8, 0.1, 0.5, 0.7]),
    )
    const metadata = metadataFor(
      [wide, tall],
      [
        materialMetadata(0, 'Wide', [1, 1, 1, 1], 0),
        materialMetadata(1, 'Tall', [1, 1, 1, 1], 1),
      ],
    )

    const imported = await importScene(scene, metadata, 'import-two-sizes')
    expect(imported.ok).toBe(true)
    if (!imported.ok) return

    const converted = convertGltfScene({ scene, metadata }, {
      idPrefix: 'import-two-sizes',
    })
    expect(converted.ok).toBe(true)
    if (!converted.ok) return

    const document = documentFromImport(
      converted.scene.groups,
      imported.parts,
      imported.textures,
    )
    const manifest = serializeProjectManifest(document)
    // B2: named source materials now create records + bindings, and
    // material assignments require formatVersion 6.
    expect(manifest.formatVersion).toBe(6)
    expect(manifest.textures).toHaveLength(2)
    expect(
      manifest.textures.every(
        (texture) =>
          texture.kind === 'imported' &&
          texture.image === `textures/${texture.id}.png`,
      ),
    ).toBe(true)

    const decoded = decodeProjectArchive(encodeProjectArchive(document))
    expect(decoded).toEqual(document)
    expect(
      decoded.textures.map((texture) => ({
        id: texture.id,
        width: texture.width,
        height: texture.height,
        pixels: texture.pixels,
        kind: texture.kind,
        source: texture.source,
      })),
    ).toEqual([
      expect.objectContaining({
        id: imported.textures[0].id,
        width: 5,
        height: 2,
        pixels: wide.pixels,
        kind: 'imported',
        source: expect.objectContaining({ width: 5, height: 2 }),
      }),
      expect.objectContaining({
        id: imported.textures[1].id,
        width: 3,
        height: 4,
        pixels: tall.pixels,
        kind: 'imported',
        source: expect.objectContaining({ width: 3, height: 4 }),
      }),
    ])
  })

  it('rejects image-sized RGBA records that do not match the source dimensions', async () => {
    const image: FixtureImage = {
      name: 'broken.png',
      uri: 'broken.png',
      width: 2,
      height: 2,
      pixels: patternPixels(2, 2),
    }
    const scene = new Group()
    scene.name = 'Scene'
    scene.add(triangleMesh('Panel', 'Panel'))
    const metadata = metadataFor(
      [image],
      [materialMetadata(0, 'Panel', [1, 1, 1, 1], 0)],
    )

    const result = await importScene(
      scene,
      metadata,
      'import-broken',
      () => Uint8Array.of(1, 2, 3),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0].code).toBe('invalid-resource')
    expect(result.errors[0].message).toContain('expected 16 for 2x2')
  })

  it('keeps the solid colour when an image primitive has no UVs', async () => {
    const image: FixtureImage = {
      name: 'no-uvs.png',
      uri: null,
      width: 1,
      height: 1,
      pixels: Uint8Array.of(10, 20, 30, 255),
    }
    const scene = new Group()
    scene.name = 'Scene'
    const mesh = triangleMesh('Panel', 'Panel')
    mesh.geometry.deleteAttribute('uv')
    scene.add(mesh)
    const metadata = metadataFor(
      [image],
      [materialMetadata(0, 'Panel', [1, 1, 1, 1], 0)],
    )

    const result = await importScene(scene, metadata, 'import-no-uvs')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures).toEqual([])
    expect(result.parts[0].mesh.faces[0].textureId).toBeNull()
    expect(result.warnings.some((warning) =>
      warning.message.includes('without UVs'),
    )).toBe(true)
  })
})

describe('physical factors on imported named materials (M03)', () => {
  it('stores metallic/roughness factors on the created record', async () => {
    const scene = new Group()
    scene.name = 'Scene'
    scene.add(triangleMesh('Body', 'Body'))
    const metadata = metadataFor(
      [],
      [{
        ...materialMetadata(0, 'Body', [0.5, 0.25, 0.125, 1], null),
        metallicFactor: 0.9,
        roughnessFactor: 0.25,
      }],
    )
    const result = await importScene(scene, metadata, 'import-physical')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.materials).toHaveLength(1)
    expect(result.materials[0]).toMatchObject({ metallic: 0.9, roughness: 0.25 })
  })

  it('glTF default factors (metallic 1, roughness 1) store metallic only', async () => {
    const scene = new Group()
    scene.name = 'Scene'
    scene.add(triangleMesh('Body', 'Body'))
    const metadata = metadataFor(
      [],
      [materialMetadata(0, 'Body', [0.5, 0.25, 0.125, 1], null)],
    )
    const result = await importScene(scene, metadata, 'import-physical-default')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.materials[0]).toMatchObject({ metallic: 1 })
    expect(result.materials[0]).not.toHaveProperty('roughness')
  })
})

describe('emissive strength import inverse (M06)', () => {
  it('extension strength folds back to record emissiveStrength; absent extension stores none', async () => {
    const scene = new Group()
    scene.name = 'Scene'
    scene.add(triangleMesh('Body', 'Body'))
    const metadata = metadataFor(
      [],
      [{
        ...materialMetadata(0, 'Body', [0.5, 0.25, 0.125, 1], null),
        emissiveFactor: [0.25, 0.5, 1],
        emissiveStrength: 3,
      }],
    )
    const result = await importScene(scene, metadata, 'import-strength')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.materials[0]).toMatchObject({ emissive: [0.25, 0.5, 1], emissiveStrength: 3 })

    const plain = await importScene(scene, metadataFor(
      [],
      [materialMetadata(0, 'Body', [0.5, 0.25, 0.125, 1], null)],
    ), 'import-strength-plain')
    expect(plain.ok).toBe(true)
    if (!plain.ok) return
    expect(plain.materials[0]).not.toHaveProperty('emissiveStrength')
  })

  it('unlit source materials do not store strength (M05 combo preserved)', async () => {
    const scene = new Group()
    scene.name = 'Scene'
    scene.add(triangleMesh('Body', 'Body'))
    const metadata = metadataFor(
      [],
      [{
        ...materialMetadata(0, 'Body', [0.5, 0.25, 0.125, 1], null),
        unlit: true,
        emissiveStrength: 3,
      }],
    )
    const result = await importScene(scene, metadata, 'import-strength-unlit')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.materials[0]).toMatchObject({ unlit: true })
    expect(result.materials[0]).not.toHaveProperty('emissiveStrength')
  })
})
