/**
 * Asset-only glTF binary export.
 *
 * Builds a fresh Three.js scene from the project document, then hands it to
 * `GLTFExporter` with `binary: true`. The scene contains only authored groups
 * and parts: no viewport camera, grid, selection helpers, or transform
 * controls. Group and part nodes keep their document-local matrices, including
 * the saved pivot, so the exported hierarchy matches the rendered arrangement.
 *
 * Geometry comes from the viewport triangle derivation so positions, winding
 * and flat face normals stay identical. UVs are rewritten to glTF image-space
 * coordinates (upper-left origin) instead of the viewport's lower-left Three.js
 * coordinates. Texture pixels stay in document row order and the DataTexture's
 * `flipY` is off, which makes the embedded PNG top-row-first with matching
 * `v` values.
 *
 * One document unit is one metre, matching the glTF unit convention. No root
 * scale is applied.
 */

import * as THREE from 'three'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import type {
  GroupRecord,
  PartRecord,
  ProjectDocument,
  TextureRecord,
} from '../editor/document'
import {
  createNodeLocalMatrix,
  derivePartGeometry,
  type DerivedMaterialInfo,
  type DerivedPartGeometry,
} from '../viewport/meshGeometry'

/** A scene built for export plus the resources that must be released. */
export interface ExportScene {
  scene: THREE.Scene
  dispose(): void
}

function createExportTexture(record: TextureRecord): THREE.DataTexture {
  const texture = new THREE.DataTexture(
    record.pixels,
    record.width,
    record.height,
    THREE.RGBAFormat,
  )
  texture.name = record.id
  texture.colorSpace = THREE.SRGBColorSpace
  texture.magFilter = THREE.NearestFilter
  texture.minFilter = THREE.NearestFilter
  texture.generateMipmaps = false
  // Pixels are stored top-row-first. glTF UVs also start at the image top, so
  // neither the image nor the UVs need a Y flip.
  texture.flipY = false
  texture.needsUpdate = true
  return texture
}

function createExportMaterial(
  info: DerivedMaterialInfo,
  textureFor: (textureId: string) => THREE.Texture | null,
): THREE.MeshStandardMaterial {
  const texture = info.textureId === null ? null : textureFor(info.textureId)
  const alpha = info.baseColor[3] / 255
  const color =
    texture === null
      ? new THREE.Color(
          info.baseColor[0] / 255,
          info.baseColor[1] / 255,
          info.baseColor[2] / 255,
        )
      : new THREE.Color(1, 1, 1)

  const material = new THREE.MeshStandardMaterial({
    color,
    map: texture,
    roughness: 1,
    metalness: 0,
    flatShading: true,
  })
  material.name = info.key

  if (alpha < 1) {
    material.transparent = true
    material.opacity = alpha
  }

  return material
}

/**
 * Replace viewport lower-left UVs with the document's exact upper-left image
 * UVs. The triangle order and per-corner pairing are unchanged.
 */
function writeDocumentUvs(
  part: PartRecord,
  derived: DerivedPartGeometry,
): void {
  const facesById = new Map(part.mesh.faces.map((face) => [face.id, face]))
  const uv = derived.geometry.getAttribute('uv') as THREE.BufferAttribute

  derived.triangles.forEach((triangle, triangleIndex) => {
    if (triangle.imageUvs === null) {
      return
    }

    const face = facesById.get(triangle.faceId)
    if (face === undefined || face.textureId === null) {
      return
    }

    triangle.cornerIndices.forEach((corner, cornerIndex) => {
      const imageUv = face.uvs[corner]
      uv.setXY(triangleIndex * 3 + cornerIndex, imageUv.u, imageUv.v)
    })
  })

  uv.needsUpdate = true
}

function createPartMesh(
  part: PartRecord,
  textureFor: (textureId: string) => THREE.Texture | null,
  resources: {
    geometries: THREE.BufferGeometry[]
    materials: THREE.Material[]
  },
): THREE.Mesh {
  const derived = derivePartGeometry(part)
  writeDocumentUvs(part, derived)

  const materials = derived.materials.map((info) =>
    createExportMaterial(info, textureFor),
  )
  const materialIndexByKey = new Map(
    derived.materials.map((info, index) => [info.key, index]),
  )

  if (materials.length === 0) {
    materials.push(new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 }))
  }

  for (const span of derived.faceSpans) {
    const materialIndex = materialIndexByKey.get(span.materialKey)
    if (materialIndex !== undefined) {
      derived.geometry.addGroup(span.start * 3, span.count * 3, materialIndex)
    }
  }

  const mesh = new THREE.Mesh(derived.geometry, materials)
  mesh.name = part.name
  mesh.matrixAutoUpdate = false
  mesh.matrix.copy(createNodeLocalMatrix(part))

  resources.geometries.push(derived.geometry)
  resources.materials.push(...materials)
  return mesh
}

function createGroupObject(group: GroupRecord): THREE.Group {
  const object = new THREE.Group()
  object.name = group.name
  object.matrixAutoUpdate = false
  object.matrix.copy(createNodeLocalMatrix(group))
  return object
}

/**
 * Build the asset-only scene. Call `dispose` once the export has completed.
 */
export function createExportScene(document: ProjectDocument): ExportScene {
  const scene = new THREE.Scene()
  scene.name = document.name

  const resources = {
    geometries: [] as THREE.BufferGeometry[],
    materials: [] as THREE.Material[],
    textures: [] as THREE.DataTexture[],
  }
  const texturesById = new Map<string, THREE.DataTexture>()

  const textureFor = (textureId: string): THREE.Texture | null => {
    const existing = texturesById.get(textureId)
    if (existing !== undefined) {
      return existing
    }

    const record = document.textures.find(
      (texture) => texture.id === textureId,
    )
    if (record === undefined) {
      return null
    }

    const texture = createExportTexture(record)
    texturesById.set(textureId, texture)
    resources.textures.push(texture)
    return texture
  }

  const groupObjects = new Map<string, THREE.Group>()
  for (const group of document.groups) {
    groupObjects.set(group.id, createGroupObject(group))
  }

  const partObjects = new Map<string, THREE.Mesh>()
  for (const part of document.parts) {
    partObjects.set(
      part.id,
      createPartMesh(part, textureFor, resources),
    )
  }

  for (const group of document.groups) {
    const object = groupObjects.get(group.id)!
    const parent =
      group.parentGroupId === null
        ? null
        : groupObjects.get(group.parentGroupId) ?? null
    if (parent === null) {
      scene.add(object)
    } else {
      parent.add(object)
    }
  }

  for (const part of document.parts) {
    const object = partObjects.get(part.id)!
    const parent =
      part.parentGroupId === null
        ? null
        : groupObjects.get(part.parentGroupId) ?? null
    if (parent === null) {
      scene.add(object)
    } else {
      parent.add(object)
    }
  }

  scene.updateMatrixWorld(true)

  let disposed = false
  return {
    scene,
    dispose(): void {
      if (disposed) {
        return
      }
      disposed = true
      for (const geometry of resources.geometries) {
        geometry.dispose()
      }
      for (const material of resources.materials) {
        material.dispose()
      }
      for (const texture of resources.textures) {
        texture.dispose()
      }
    },
  }
}

/**
 * Export the whole project as one self-contained binary glTF asset.
 *
 * The returned buffer is a complete `.glb` with geometry, hierarchy, and
 * embedded PNG images. It contains no editor-only scene objects.
 */
export async function exportProjectGlb(
  document: ProjectDocument,
): Promise<ArrayBuffer> {
  const built = createExportScene(document)

  try {
    const result: unknown = await new GLTFExporter().parseAsync(built.scene, {
      binary: true,
    })
    if (!(result instanceof ArrayBuffer)) {
      throw new Error('GLB export did not produce a binary ArrayBuffer')
    }
    return result
  } finally {
    built.dispose()
  }
}
