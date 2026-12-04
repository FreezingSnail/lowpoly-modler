import { describe, expect, it, vi } from 'vitest'
import {
  createPart,
  createProject,
  type PartRecord,
  type TextureRecord,
} from '../editor/document'
import { createBoxMesh, createPlaneMesh } from '../editor/primitives'
import { createPartWorldMatrix } from './meshGeometry'
import {
  DocumentScene,
  TextureCache,
  createPartObject,
} from './sceneObjects'

function boxPart(id = 'part-box'): PartRecord {
  return createPart({
    id,
    name: 'Box',
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function planePart(id = 'part-plane'): PartRecord {
  return createPart({
    id,
    name: 'Plane',
    mesh: createPlaneMesh({ idPrefix: id }),
  })
}

function textureRecord(): TextureRecord {
  // Two rows: red then green. Document order is top-row-first.
  return {
    id: 'texture-test',
    ownerPartId: 'part-box',
    width: 1,
    height: 2,
    pixels: Uint8Array.of(
      255,
      0,
      0,
      255,
      0,
      255,
      0,
      255,
    ),
  }
}

describe('createPartObject', () => {
  it('groups derived triangles by face material and applies the world matrix', () => {
    const part = boxPart()
    const document = createProject({ parts: [part] })
    const object = createPartObject(part, { document })

    expect(object.object.matrixAutoUpdate).toBe(false)
    expect(object.transformKey).toBe(
      createPartWorldMatrix(part, document).elements.join(','),
    )
    expect(object.derived.geometry.groups).toHaveLength(
      object.derived.faceSpans.length,
    )
    expect(object.object.userData.partId).toBe('part-box')
  })

  it('disposes geometry and materials once when released', () => {
    const object = createPartObject(boxPart())
    const geometryDispose = vi.spyOn(object.derived.geometry, 'dispose')
    const materialDispose = vi.spyOn(object.materials[0], 'dispose')

    object.dispose()
    object.dispose()

    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).toHaveBeenCalledTimes(1)
  })
})

describe('TextureCache', () => {
  it('flips rows so lower-left UVs sample the document top row', () => {
    const cache = new TextureCache()
    cache.sync([textureRecord()])
    const texture = cache.get('texture-test')

    expect(texture).not.toBeNull()
    const data = texture!.image.data as Uint8Array
    // GL row 0 is document bottom (green); GL row 1 is document top (red).
    expect([...data.slice(0, 4)]).toEqual([0, 255, 0, 255])
    expect([...data.slice(4, 8)]).toEqual([255, 0, 0, 255])

    cache.dispose()
  })

  it('replaces and disposes a texture when its record changes', () => {
    const cache = new TextureCache()
    const first = textureRecord()
    cache.sync([first])
    const firstTexture = cache.get('texture-test')!
    const dispose = vi.spyOn(firstTexture, 'dispose')

    const second: TextureRecord = {
      ...first,
      pixels: new Uint8Array(first.pixels),
    }
    expect(cache.sync([second])).toBe(true)
    expect(dispose).toHaveBeenCalled()
    expect(cache.get('texture-test')).not.toBe(firstTexture)

    cache.dispose()
  })
})

describe('DocumentScene', () => {
  it('reuses unchanged parts and disposes removed part resources', () => {
    const scene = new DocumentScene()
    const box = boxPart()
    const plane = planePart()
    scene.sync(createProject({ parts: [box, plane] }))

    const boxObject = scene.getPartObject(box.id)!
    const planeObject = scene.getPartObject(plane.id)!
    const geometryDispose = vi.spyOn(planeObject.derived.geometry, 'dispose')
    const materialDispose = vi.spyOn(planeObject.materials[0], 'dispose')

    expect(scene.root.children).toHaveLength(2)

    scene.sync(createProject({ parts: [box] }))

    expect(scene.getPartObject(box.id)).toBe(boxObject)
    expect(scene.getPartObject(plane.id)).toBeUndefined()
    expect(scene.root.children).not.toContain(planeObject.object)
    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).toHaveBeenCalledTimes(1)

    scene.dispose()
  })

  it('replaces a part when its transform changes', () => {
    const scene = new DocumentScene()
    const box = boxPart()
    scene.sync(createProject({ parts: [box] }))
    const first = scene.getPartObject(box.id)!
    const geometryDispose = vi.spyOn(first.derived.geometry, 'dispose')

    const moved: PartRecord = {
      ...box,
      position: { x: 3, y: 0, z: 0 },
    }
    scene.sync(createProject({ parts: [moved] }))

    expect(scene.getPartObject(box.id)).not.toBe(first)
    expect(scene.getPartObject(box.id)!.object.matrix.elements[12]).toBe(3)
    expect(geometryDispose).toHaveBeenCalledTimes(1)

    scene.dispose()
  })
})
