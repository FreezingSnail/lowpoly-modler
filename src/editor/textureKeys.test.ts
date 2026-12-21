import { expect, it } from 'vitest'
import { createPart, createProject, validateProjectDocument } from './document'
import { EditorSession } from './session'
import { createClip, setClipLength } from './animationEdits'
import { captureTextureVariant, editTextureKey, evaluateTextureKeys } from './textureKeys'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'

it.each(['face', 'sign'])('steps %s paint without changing the mesh or source', (id) => {
  const part = createPart({ id, name: id })
  const pixels = new Uint8Array(16 * 16 * 4).fill(100)
  const session = new EditorSession(createClip(createProject({
    parts: [part], textures: [{ id, ownerPartId: id, pixels, width: 16, height: 16 }],
  }), { id: 'c', name: 'Change paint' }))
  session.apply(captureTextureVariant(id, 'alt'))
  session.apply((d) => ({ ...d, textures: d.textures.map((t) => t.id === id ? t : { ...t, pixels: pixels.slice().fill(200) }) }))
  session.apply(editTextureKey('c', { textureId: id, variantId: 'alt', frame: 5 }))
  session.apply(editTextureKey('c', { textureId: id, variantId: null, frame: 9 }))
  const saved = session.document
  expect(validateProjectDocument(saved)).toEqual([])
  const reopened = decodeProjectArchive(encodeProjectArchive(saved))
  const at = (frame: number) => evaluateTextureKeys(reopened, reopened.clips[0], frame)
  expect([4, 5, 8, 9, 6, 0].map((frame) => at(frame).textures[0].pixels[0])).toEqual([100, 200, 200, 100, 200, 100])
  expect(at(5).parts).toBe(reopened.parts)
  expect(at(4)).toBe(reopened)
  expect(() => setClipLength(saved, 'c', 8)).toThrow()
  session.undo()
  expect(session.document.clips[0].textureKeys).toHaveLength(1)
  expect(() => editTextureKey('c', { textureId: id, variantId: 'unknown', frame: 0 })(saved)).toThrow()
})
