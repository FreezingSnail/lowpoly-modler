import assert from 'node:assert/strict'
import { createPart, createProject } from '../../../src/editor/document.ts'
import { EditorSession } from '../../../src/editor/session.ts'
import { drawShapesPixels } from '../../../src/paint/shapes.ts'
import { createLiveEditorApi } from '../../../src/scripting/liveEditorApi.ts'

// Exercise the production command limit and actual 512-square texture writes.
// The expected image is constructed independently from the two-pixel segments.
export function paintWorkload() {
  const width = 512
  const pixels = new Uint8Array(width * width * 4)
  const expected = pixels.slice()
  const points = [[0, 0], [1, 0], [1, 1], [0, 1]]
  const vertices = points.map(([x, y], i) => ({ id: 'v' + i, position: { x, y, z: 0 } }))
  const face = {
    id: 'quad', vertexIds: vertices.map(v => v.id), baseColor: [255, 255, 255, 255],
    textureId: 'page', slot: 0, uvs: points.map(([u, v]) => ({ u, v })),
  }
  const texture = { id: 'page', ownerPartId: 'panel', width, height: width, pixels }
  const doc = createProject({
    parts: [createPart({ id: 'panel', name: 'Panel', mesh: { vertices, faces: [face] } })],
    textures: [texture],
  })
  const shapes = Array.from({ length: 6734 }, (_, i) => {
    const x = (17 * i) % 500
    const y = (29 * i) % 500
    const color = [i % 256, (i * 3) % 256, (i * 7) % 256, 255]
    expected.set([...color, ...color], (width * y + x) * 4)
    return { kind: 'line', start: { x, y }, end: { x: x + 1, y }, color }
  })
  const commands = Array.from({ length: 27 }, (_, i) => ({
    type: 'draw-face-shapes', faceId: face.id, shapes: shapes.slice(i * 250, (i + 1) * 250),
  }))

  // Count full-buffer copies in the rasterizer without patching global prototypes.
  let copies = 0
  class CountedPixels extends Uint8Array {
    slice(...args) {
      const result = super.slice(...args)
      if (result.length === pixels.length) copies++
      return result
    }
  }
  let counted = new CountedPixels(pixels)
  for (const command of commands) {
    counted = drawShapesPixels({ ...texture, pixels: counted }, face, command.shapes).pixels
  }
  assert.deepEqual(new Uint8Array(counted), expected)
  assert.equal(copies, commands.length)
  return {
    counts: { width, shapes: shapes.length, commands: commands.length, rasterCopies: copies },
    run(time) {
      const session = new EditorSession(doc)
      const api = createLiveEditorApi({ session })
      const before = session.document
      const preflight = time('paint.preflight', () =>
        api.inspectDetails({ kind: 'edit-batch-preflight', baseRevision: 0, commands }))
      assert.equal(preflight.ok, true, JSON.stringify(preflight.issues))
      assert.equal(session.document, before)
      const result = time('paint.apply', () => api.execute({ dslVersion: 1, baseRevision: 0, commands }))
      assert.equal(result.ok, true, JSON.stringify(result.issues))
      assert.deepEqual(session.document.textures[0].pixels, expected)
      session.undo()
      assert.deepEqual(session.document.textures[0].pixels, pixels)
    },
  }
}
