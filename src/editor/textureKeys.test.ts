import { expect, it } from 'vitest'
import { createPart, createProject, validateProjectDocument } from './document'
import { EditorSession } from './session'
import { createClip, setClipLength } from './animationEdits'
import { TextureKeyResolver, captureTextureVariant, createTextureKeyResolver, editTextureKey, evaluateTextureKeys } from './textureKeys'
import type { AnimationClip } from './animationTypes'
import type { ProjectDocument } from './document'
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

const px = (value: number, w = 2, h = 2) => new Uint8Array(w * h * 4).fill(value)

/** Two independent pages (a, b) plus variants; clip on `a` at 2, repeat at 6, switch at 10, reset at 14. */
function resolverFixture(textureKeys: AnimationClip['textureKeys']): ProjectDocument {
  const clip: AnimationClip = {
    id: 'c', name: 'c', endFrame: 20, loop: true, tracks: [],
    textureKeys,
  }
  return createProject({
    parts: [createPart({ id: 'a', name: 'a' }), createPart({ id: 'b', name: 'b' })],
    textures: [
      { id: 'a', ownerPartId: 'a', width: 2, height: 2, pixels: px(10) },
      { id: 'a2', ownerPartId: 'a', width: 2, height: 2, pixels: px(20) },
      { id: 'a3', ownerPartId: 'a', width: 2, height: 2, pixels: px(30) },
      { id: 'b', ownerPartId: 'b', width: 2, height: 2, pixels: px(40) },
      { id: 'b2', ownerPartId: 'b', width: 2, height: 2, pixels: px(50) },
      { id: 'wide', ownerPartId: 'a', width: 4, height: 2, pixels: px(60, 4) },
    ],
    clips: [clip],
  })
}

function expectOracleParity(resolver: TextureKeyResolver, doc: ProjectDocument, frames: number[]) {
  const clip = doc.clips[0]
  for (const frame of frames) {
    const view = resolver.resolve(doc, clip, frame)
    const oracle = evaluateTextureKeys(doc, clip, frame)
    expect(view.textures.map((t) => [...t.pixels])).toEqual(oracle.textures.map((t) => [...t.pixels]))
    if (oracle === doc) expect(view).toBe(doc)
    expect(view.parts).toBe(doc.parts)
  }
}

it('T1 first failing case: identity held across fractional ticks, real switch changes pixels', () => {
  const doc = resolverFixture([
    { textureId: 'a', variantId: 'a2', frame: 0 },
    { textureId: 'a', variantId: 'a2', frame: 6 }, // repeated key, same variant
    { textureId: 'a', variantId: 'a3', frame: 10 }, // real switch
    { textureId: 'a', variantId: null, frame: 14 }, // reset
  ])
  const resolver = createTextureKeyResolver()
  const clip = doc.clips[0]
  // Poses advance (frames differ) while the evaluated document is identical.
  const held = [0, 0.5, 1, 5.5, 6, 9.5].map((f) => resolver.resolve(doc, clip, f))
  for (const view of held) expect(view).toBe(held[0])
  expect(held[0].textures[0].pixels[0]).toBe(20)
  const switched = resolver.resolve(doc, clip, 10)
  expect(switched).not.toBe(held[0])
  expect(switched.textures[0].pixels[0]).toBe(30)
  expect(resolver.resolve(doc, clip, 13.5)).toBe(switched)
  expect(resolver.resolve(doc, clip, 14)).toBe(doc) // reset: original object
  expect(resolver.retainedViewCount).toBe(1)
  expectOracleParity(resolver, doc, [0, 0.5, 2, 6, 9.5, 10, 13, 14, 20])
})

it('T1 independent pages hold and switch separately', () => {
  const doc = resolverFixture([
    { textureId: 'a', variantId: 'a2', frame: 2 },
    { textureId: 'b', variantId: 'b2', frame: 8 },
    { textureId: 'b', variantId: null, frame: 12 },
  ])
  const resolver = new TextureKeyResolver()
  const clip = doc.clips[0]
  expect(resolver.resolve(doc, clip, 0)).toBe(doc)
  const aOnly = resolver.resolve(doc, clip, 2.5)
  expect(resolver.resolve(doc, clip, 7.5)).toBe(aOnly)
  expect(aOnly.textures.map((t) => t.pixels[0])).toEqual([20, 20, 30, 40, 50, 60])
  const both = resolver.resolve(doc, clip, 8)
  expect(both).not.toBe(aOnly)
  expect(both.textures.map((t) => t.pixels[0])).toEqual([20, 20, 30, 50, 50, 60])
  const aReset = resolver.resolve(doc, clip, 12)
  expect(aReset.textures.map((t) => t.pixels[0])).toEqual([20, 20, 30, 40, 50, 60])
  expectOracleParity(resolver, doc, [0, 2, 7.5, 8, 11.5, 12, 20])
})

it('T1 null, self, missing and wrong-size variants are no-ops returning the original', () => {
  const cases: AnimationClip['textureKeys'][] = [
    [{ textureId: 'a', variantId: null, frame: 0 }],
    [{ textureId: 'a', variantId: 'a', frame: 0 }],
    [{ textureId: 'a', variantId: 'missing', frame: 0 }],
    [{ textureId: 'a', variantId: 'wide', frame: 0 }],
    [{ textureId: 'absent', variantId: 'a2', frame: 0 }],
    undefined,
  ]
  for (const textureKeys of cases) {
    const doc = resolverFixture(textureKeys)
    const resolver = createTextureKeyResolver()
    for (const frame of [0, 0.5, 5, 20]) {
      expect(resolver.resolve(doc, doc.clips[0], frame)).toBe(doc)
      expect(resolver.resolve(doc, null, frame)).toBe(doc)
    }
  }
  const noClipKeys = resolverFixture(undefined)
  expect(new TextureKeyResolver().resolve(noClipKeys, undefined, 3)).toBe(noClipKeys)
})

it('T1 reads originals only: replacements never cascade; first tie wins', () => {
  const doc = resolverFixture([
    { textureId: 'a', variantId: 'b', frame: 0 }, // a ← original b (40)
    { textureId: 'b', variantId: 'b2', frame: 0 }, // b ← b2 (50); a must NOT become 50
    { textureId: 'a', variantId: 'a3', frame: 4 }, // tie loser (later in list at same frame below)
    { textureId: 'a', variantId: 'a2', frame: 4 },
  ])
  const resolver = createTextureKeyResolver()
  const at0 = resolver.resolve(doc, doc.clips[0], 0)
  expect(at0.textures.map((t) => t.pixels[0])).toEqual([40, 20, 30, 50, 50, 60])
  const at4 = resolver.resolve(doc, doc.clips[0], 4)
  // First key at frame 4 in list order (a3) wins the tie, matching the oracle.
  expect(at4.textures[0].pixels[0]).toBe(30)
  expectOracleParity(resolver, doc, [0, 3.5, 4, 20])
})

it('T1 reverse seek and loop wrap match the oracle at every sampled frame', () => {
  const doc = resolverFixture([
    { textureId: 'a', variantId: 'a2', frame: 2 },
    { textureId: 'a', variantId: 'a3', frame: 10 },
  ])
  const resolver = createTextureKeyResolver()
  const sequence = [18, 10.5, 10, 9.5, 2, 1.5, 0, 2.5, 20, 0.5, 10, 2] // reverse, wrap to 0, forward again
  const views = sequence.map((f) => resolver.resolve(doc, doc.clips[0], f))
  expectOracleParity(createTextureKeyResolver(), doc,
    Array.from({ length: 41 }, (_, i) => i / 2))
  // Only the last view is retained: consecutive same-variant frames still
  // share identity after an excursion, but revisiting is a fresh (equal) view.
  const revisit = resolver.resolve(doc, doc.clips[0], 18)
  expect(resolver.resolve(doc, doc.clips[0], 19.5)).toBe(revisit)
  expect(revisit).not.toBe(views[0])
  expect(revisit.textures.map((t) => [...t.pixels])).toEqual(views[0].textures.map((t) => [...t.pixels]))
  expect(views[6]).toBe(doc) // wrapped before first key
})

it('T1 invalidates on page edit, clip replacement, undo (old doc) and explicit invalidate', () => {
  const doc = resolverFixture([{ textureId: 'a', variantId: 'a2', frame: 0 }])
  const clip = doc.clips[0]
  const resolver = createTextureKeyResolver()
  const before = resolver.resolve(doc, clip, 1)
  expect(before.textures[0].pixels[0]).toBe(20)
  // Page edit: variant pixels change under a new document/record.
  const edited: ProjectDocument = {
    ...doc, textures: doc.textures.map((t) => t.id === 'a2' ? { ...t, pixels: px(99) } : t),
  }
  const afterEdit = resolver.resolve(edited, edited.clips[0], 1)
  expect(afterEdit).not.toBe(before)
  expect(afterEdit.textures[0].pixels[0]).toBe(99)
  expect(resolver.resolve(edited, edited.clips[0], 1.5)).toBe(afterEdit)
  // Clip replacement (new clip object, same keys) forces one refresh.
  const reclip: ProjectDocument = { ...edited, clips: [{ ...clip }] }
  const afterClip = resolver.resolve(reclip, reclip.clips[0], 1)
  expect(afterClip).not.toBe(afterEdit)
  expect(afterClip.textures[0].pixels).toEqual(afterEdit.textures[0].pixels)
  // Undo: resolving the previous document object restores its pixels.
  const afterUndo = resolver.resolve(doc, clip, 1)
  expect(afterUndo.textures[0].pixels[0]).toBe(20)
  expectOracleParity(resolver, doc, [0, 1, 20])
  // Explicit invalidation (leaving animation) forces recomputation.
  resolver.invalidate()
  expect(resolver.retainedViewCount).toBe(0)
  const recomputed = resolver.resolve(doc, clip, 1)
  expect(recomputed).not.toBe(afterUndo)
  expect(recomputed.textures[0].pixels).toEqual(afterUndo.textures[0].pixels)
  // Source document was never mutated.
  expect(doc.textures[0].pixels[0]).toBe(10)
  expect(doc.textures[1].pixels[0]).toBe(20)
})

it('T1 Low-2 isolation: unrelated edit during a hold forces a fresh view (source-identity guard)', () => {
  const doc = resolverFixture([{ textureId: 'a', variantId: 'a2', frame: 0 }])
  const clip = doc.clips[0]
  const resolver = createTextureKeyResolver()
  const held = resolver.resolve(doc, clip, 1)
  expect(held).not.toBe(doc) // effective replacement active
  expect(resolver.resolve(doc, clip, 1.5)).toBe(held) // stable within the hold
  // Edit ONLY an unrelated page (new record, new document object). Clip
  // identity and the keyed page's effective entry (a ← a2 records) are
  // unchanged, so only the last.source === document guard can miss.
  const edited: ProjectDocument = {
    ...doc,
    textures: doc.textures.map((t) => t.id === 'b' ? { ...t, pixels: px(41) } : t),
  }
  expect(edited.clips[0]).toBe(clip)
  const fresh = resolver.resolve(edited, clip, 1)
  expect(fresh).not.toBe(held) // actual edits are never relaxed to the held view
  expect(fresh.textures.map((t) => [...t.pixels]))
    .toEqual(evaluateTextureKeys(edited, clip, 1).textures.map((t) => [...t.pixels]))
  expect(fresh.textures[3].pixels[0]).toBe(41) // unrelated edit present
  expect(fresh.textures).not.toBe(held.textures)
  // The fresh view is now the retained one for this source document.
  expect(resolver.resolve(edited, clip, 1.5)).toBe(fresh)
})

it('T1 Low-3 duplicate texture ids: wrong-size duplicate withheld, matching the oracle per record', () => {
  const base = resolverFixture([{ textureId: 'a', variantId: 'a2', frame: 0 }])
  // Duplicate id 'a': one wrong-size record (oracle withholds replacement),
  // one same-size record (oracle replaces). Keying by page.id would wrongly
  // apply a2 pixels to the wrong-size duplicate too.
  const doc: ProjectDocument = {
    ...base,
    textures: [
      ...base.textures,
      { id: 'a', ownerPartId: 'a', width: 4, height: 2, pixels: px(7, 4) },
      { id: 'a', ownerPartId: 'a', width: 2, height: 2, pixels: px(8) },
    ],
  }
  const clip = doc.clips[0]
  const resolver = createTextureKeyResolver()
  const view = resolver.resolve(doc, clip, 1)
  const oracle = evaluateTextureKeys(doc, clip, 1)
  expect(view.textures.map((t) => [...t.pixels])).toEqual(oracle.textures.map((t) => [...t.pixels]))
  expect(view.textures[0].pixels[0]).toBe(20) // original 'a' ← a2
  expect(view.textures[6].pixels[0]).toBe(7) // wrong-size duplicate: original pixels retained
  expect(view.textures[6]).toBe(doc.textures[6]) // record itself untouched
  expect(view.textures[7].pixels[0]).toBe(20) // same-size duplicate ← a2
  expect(resolver.resolve(doc, clip, 2)).toBe(view)
})
