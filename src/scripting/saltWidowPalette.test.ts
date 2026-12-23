import { expect, it } from 'vitest'
import { createPart, createProject, type Rgba } from '../editor/document'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from './liveEditorApi'

it('remaps 4,360 of 5,141 generated sail faces with 48 simultaneous mappings and one undo', () => {
  const mappings = Array.from({ length: 48 }, (_, i) => {
    const red = Math.round((i + 16) * 1.32 + 19)
    return {
      from: [16 + i, 22 + i, 31 + i, 255] as Rgba,
      to: (i < 46 ? [red, red + 6, red + 15, 255] : [red, red - 6, red - 15, 255]) as Rgba,
    }
  })
  const trim: Rgba = [90, 42, 22, 255]
  const parts = [2570, 2571].map((count, side) => {
    const id = 'sail-' + side
    const vertices = Array.from({ length: 2 * (count + 1) }, (_, i) => ({
      id: id + '-v' + i, position: { x: Math.floor(i / 2), y: i % 2, z: side },
    }))
    const faces = Array.from({ length: count }, (_, i) => ({
      id: id + '-f' + i,
      vertexIds: (side ? [1, 3, 2, 0] : [0, 2, 3, 1]).map(j => vertices[2 * i + j].id),
      baseColor: i < 2180 ? mappings[i % 48].from : trim,
      textureId: null, slot: null, uvs: null,
    }))
    return createPart({ id, name: id, mesh: { vertices, faces } })
  })
  const session = new EditorSession(createProject({ id: 'cloth', name: 'Cloth', parts }))
  const before = JSON.stringify(session.document)
  const api = createLiveEditorApi({ session })
  const result = api.execute({
    dslVersion: 1, baseRevision: 0,
    commands: parts.map(({ id }) => ({ type: 'remap-solid-palette', selector: { partId: id }, mappings })),
  })
  if (!result.ok) throw new Error(JSON.stringify(result).slice(0, 500))
  expect(result.revision).toBe(1)
  expect(result.affected.faceIds).toHaveLength(4360)
  expect(result.affected.paletteSkips?.missingSource).toBe(781)
  for (const part of session.document.parts) {
    expect(part.mesh.faces.map(face => face.baseColor)).toEqual(
      part.mesh.faces.map((_, i) => i < 2180 ? mappings[i % 48].to : trim),
    )
  }
  const after = JSON.stringify(session.document)
  expect(session.undo()).toBe(true)
  expect(JSON.stringify(session.document) === before).toBe(true)
  expect(session.redo()).toBe(true)
  expect(JSON.stringify(session.document) === after).toBe(true)
}, 20_000)

it('pages color and part rows under the byte limit even for a shared swatch', () => {
  const parts = Array.from({ length: 110 }, (_, i) => {
    const id = 'cloth-' + i
    const vertices = [0, 1, 2].map(n => ({
      id: id + '-v' + n, position: { x: Number(n === 1), y: Number(n === 2), z: i },
    }))
    return createPart({ id, name: id, mesh: { vertices, faces: [{
      id: id + '-face', vertexIds: vertices.map(v => v.id), textureId: null, slot: null, uvs: null,
      baseColor: [31, 35, 43, 255],
    }] } })
  })
  const session = new EditorSession(createProject({ id: 'cloth', name: 'Cloth', parts }))
  const api = createLiveEditorApi({ session })
  const ids: string[] = []
  let cursor: { revision: number; offset: number } | undefined
  do {
    const page = api.inspectDetails({ kind: 'solid-palette', ...(cursor ? { cursor } : {}) })
    if (page.kind !== 'solid-palette') throw new Error('expected palette')
    expect(new TextEncoder().encode(JSON.stringify(page)).length).toBeLessThanOrEqual(4000)
    if (!cursor) expect(page.colors[0]).toMatchObject({ eligibleFaceCount: 110, omittedPartCount: 102 })
    ids.push(...page.partTotals.map(row => row.partId))
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  expect(ids).toEqual(parts.map(p => p.id))
  expect(() => api.inspectDetails({ kind: 'solid-palette', cursor: { revision: 1, offset: 1 } })).toThrow(/revision/)
})
