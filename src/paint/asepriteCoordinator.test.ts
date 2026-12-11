import { describe, expect, it } from 'vitest'
import {
  createProject,
  type MappedFace,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { createPartViewState, type PartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { createAsepriteLinkTarget } from './asepriteLink'
import {
  createAsepriteCoordinator,
  type AsepriteCoordinator,
} from './asepriteCoordinator'
import { packTextureSheet } from './packTextureSheet'

function replacePixels(
  document: ProjectDocument,
  textureId: string,
  pixels: Uint8Array,
): ProjectDocument {
  return {
    ...document,
    textures: document.textures.map((texture) =>
      texture.id === textureId ? { ...texture, pixels } : texture,
    ),
  }
}

function frame(
  texture: TextureRecord,
  pixels: number[] | Uint8Array,
  seq: number,
) {
  return {
    seq,
    width: texture.width,
    height: texture.height,
    pixels: Uint8Array.from(pixels),
  }
}

function mappedFace(face: MappedFace, textureId: string): MappedFace {
  return {
    ...face,
    textureId,
    slot: 0,
    uvs: [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ],
  }
}

/** Two pages; `part-sign` and `part-wall` share the first one. */
function sharedPageDocument(): ProjectDocument {
  const base = createSampleDocument()
  const second: TextureRecord = {
    ...base.textures[0],
    id: 'texture-second',
    ownerPartId: 'part-sign',
    pixels: Uint8Array.from(new Array(16).fill(9)),
  }
  return {
    ...base,
    textures: [base.textures[0], second],
    parts: base.parts.map((part) => {
      if (part.id === 'part-wall') {
        return part
      }
      return {
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) =>
            face.textureId === null
              ? mappedFace(face as unknown as MappedFace, 'texture-sign')
              : face,
          ),
        },
      }
    }),
  }
}

function multiPageDocument(): ProjectDocument {
  const base = createSampleDocument()
  const second: TextureRecord = {
    ...base.textures[0],
    id: 'texture-second',
    ownerPartId: 'part-sign',
    pixels: Uint8Array.from(new Array(16).fill(9)),
  }
  return {
    ...base,
    textures: [base.textures[0], second],
    parts: base.parts.map((part) =>
      part.id === 'part-sign'
        ? {
            ...part,
            mesh: {
              ...part.mesh,
              faces: part.mesh.faces.map((face) =>
                mappedFace(face as unknown as MappedFace, 'texture-second'),
              ),
            },
          }
        : part,
    ),
  }
}

function setup(document: ProjectDocument = createSampleDocument()) {
  const texture = document.textures[0]
  const session = new EditorSession(document)
  let generation = 3
  let protectedParts = new Set<string>()
  let viewState: PartViewState | null = null
  const target = createAsepriteLinkTarget(document, texture, generation)
  const coordinator: AsepriteCoordinator = createAsepriteCoordinator({
    getDocument: () => session.committedDocument,
    getGeneration: () => generation,
    commit: (next) => session.apply(() => next),
    getProtectedPartIds: () => protectedParts,
    getPartViewState: () => viewState,
    getIsEditing: () => session.isEditing,
  })
  coordinator.link(target)
  return {
    document,
    texture,
    session,
    coordinator,
    target,
    setGeneration: (value: number) => {
      generation = value
    },
    setProtectedParts: (parts: string[]) => {
      protectedParts = new Set(parts)
    },
    setViewState: (next: PartViewState | null) => {
      viewState = next
    },
  }
}

describe('Aseprite update coordinator', () => {
  it('seeds cleanly and reports an identical composite without history', () => {
    const { texture, session, coordinator } = setup()
    const result = coordinator.accept(frame(texture, texture.pixels, 1))
    expect(result).toEqual({ status: 'unchanged', seq: 1, coalesced: false })
    expect(session.canUndo).toBe(false)
    expect(session.document.textures[0].pixels).toEqual(texture.pixels)
    expect(coordinator.lastAcceptedSeq).toBe(1)
  })

  it('rejects duplicate sequences and identical frames without mutation', () => {
    const { texture, session, coordinator } = setup()
    const first = coordinator.accept(frame(texture, new Array(16).fill(4), 1))
    expect(first).toMatchObject({ status: 'applied', seq: 1 })
    expect(session.canUndo).toBe(true)
    const afterApply = session.document

    expect(coordinator.accept(frame(texture, new Array(16).fill(5), 1))).toEqual(
      { status: 'stale', seq: 1 },
    )
    expect(session.document).toBe(afterApply)
    expect(session.canUndo).toBe(true)

    const nextTexture = session.document.textures[0]
    expect(coordinator.accept(frame(nextTexture, nextTexture.pixels, 2))).toEqual(
      { status: 'unchanged', seq: 2, coalesced: false },
    )
    expect(session.document).toBe(afterApply)
    expect(session.canUndo).toBe(true)
  })

  it('coalesces gesture frames to the newest sequence as one undo step', () => {
    const { texture, session, coordinator } = setup()
    session.begin()
    expect(coordinator.accept(frame(texture, new Array(16).fill(2), 1))).toEqual(
      { status: 'deferred', seq: 1 },
    )
    expect(coordinator.accept(frame(texture, new Array(16).fill(3), 2))).toEqual(
      { status: 'deferred', seq: 2 },
    )
    expect(coordinator.accept(frame(texture, new Array(16).fill(4), 3))).toEqual(
      { status: 'deferred', seq: 3 },
    )
    // A lower sequence must not displace the newest pending snapshot.
    expect(coordinator.accept(frame(texture, new Array(16).fill(1), 2))).toEqual(
      { status: 'deferred', seq: 2 },
    )
    expect(coordinator.settle()).toBeNull()
    expect(session.isEditing).toBe(true)
    // The gesture ends with no document emission; settle() is the retry.
    expect(session.commit()).toBe(false)
    const settled = coordinator.settle()
    expect(settled).toMatchObject({
      status: 'applied',
      seq: 3,
      coalesced: true,
    })
    expect(session.document.textures[0].pixels).toEqual(
      new Uint8Array(16).fill(4),
    )
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.textures[0].pixels).toEqual(texture.pixels)
    expect(session.canUndo).toBe(false)
  })

  it('pauses on a competing local edit of the same page and keeps history', () => {
    const { texture, session, coordinator } = setup()
    coordinator.accept(frame(texture, new Array(16).fill(5), 1))
    const local = Uint8Array.from(new Array(16).fill(8))
    expect(
      session.apply(() => replacePixels(session.document, 'texture-sign', local)),
    ).toBe(true)
    const historyAfterLocal = session.canUndo

    const paused = coordinator.accept(
      frame(texture, new Array(16).fill(7), 2),
    )
    expect(paused).toMatchObject({ status: 'paused', reason: 'local-edit' })
    expect(session.document.textures[0].pixels).toEqual(local)
    expect(session.canUndo).toBe(historyAfterLocal)
    expect(coordinator.accept(frame(texture, new Array(16).fill(7), 3))).toEqual(
      { status: 'paused', reason: 'local-edit', seq: 3 },
    )
  })

  it('keeps the link alive when only another page is edited locally', () => {
    const { session, coordinator, target, setGeneration } = setup(
      multiPageDocument(),
    )
    expect(target.textureId).toBe('texture-sign')
    session.apply(() =>
      replacePixels(
        session.document,
        'texture-second',
        Uint8Array.from(new Array(16).fill(6)),
      ),
    )
    // Keep the generation stable so only the unrelated page changed.
    setGeneration(3)
    expect(coordinator.observe()).toBeNull()
    const texture = session.document.textures[0]
    const result = coordinator.accept(frame(texture, new Array(16).fill(7), 1))
    expect(result).toMatchObject({ status: 'applied', seq: 1 })
    expect(session.document.textures[1].pixels).toEqual(
      new Uint8Array(16).fill(6),
    )
  })

  it('pauses after a local undo of the frame it applied', () => {
    const { texture, session, coordinator } = setup()
    coordinator.accept(frame(texture, new Array(16).fill(5), 1))
    expect(session.undo()).toBe(true)
    expect(session.document.textures[0].pixels).toEqual(texture.pixels)
    expect(coordinator.accept(frame(texture, new Array(16).fill(9), 2))).toEqual(
      { status: 'paused', reason: 'local-edit', seq: 2 },
    )
    expect(session.document.textures[0].pixels).toEqual(texture.pixels)
  })

  it('protects a shared page when any referencing part is hidden or locked', () => {
    const { session, coordinator, setProtectedParts } = setup(
      sharedPageDocument(),
    )
    expect(coordinator.target?.referencingPartIds).toEqual([
      'part-sign',
      'part-wall',
    ])
    setProtectedParts(['part-sign'])
    const texture = session.document.textures[0]
    expect(
      coordinator.accept(frame(texture, new Array(16).fill(4), 1)),
    ).toEqual({ status: 'paused', reason: 'protected-part', seq: 1 })
    expect(session.canUndo).toBe(false)
    expect(session.document.textures[0].pixels).toEqual(texture.pixels)
  })

  it('demo: a locked mapped part pauses a pinned shared-page update until unlocked', () => {
    const { session, coordinator, target, setViewState } = setup(
      sharedPageDocument(),
    )
    expect(target.referencingPartIds).toEqual(['part-sign', 'part-wall'])
    const texture = session.document.textures[0]

    // Locked mapped part: the whole-page replacement is refused and
    // neither pixels nor history move.
    setViewState(createPartViewState({ lockedPartIds: ['part-sign'] }))
    expect(
      coordinator.accept(frame(texture, new Array(16).fill(4), 1)),
    ).toEqual({ status: 'paused', reason: 'protected-part', seq: 1 })
    expect(session.document.textures[0].pixels).toEqual(texture.pixels)
    expect(session.canUndo).toBe(false)

    // Unlock and re-link (a pause ends the link): the same pinned
    // target now applies as exactly one undo step.
    setViewState(createPartViewState())
    coordinator.link(target)
    const applied = coordinator.accept(
      frame(texture, new Array(16).fill(4), 1),
    )
    expect(applied).toMatchObject({ status: 'applied', seq: 1 })
    expect(session.document.textures[0].pixels).toEqual(
      new Uint8Array(16).fill(4),
    )
    expect(session.undo()).toBe(true)
    expect(session.document.textures[0].pixels).toEqual(texture.pixels)
    expect(session.canUndo).toBe(false)
  })

  it('does not let hidden mapped parts block through the lock policy', () => {
    const { session, coordinator, setViewState } = setup(sharedPageDocument())
    setViewState(createPartViewState({ hiddenPartIds: ['part-wall'] }))
    const texture = session.document.textures[0]

    const applied = coordinator.accept(
      frame(texture, new Array(16).fill(6), 1),
    )
    expect(applied).toMatchObject({ status: 'applied', seq: 1 })
    expect(session.undo()).toBe(true)
    expect(session.document.textures[0].pixels).toEqual(texture.pixels)
  })

  it('invalidates on a real atlas repack that removes the linked page', () => {
    const base = createSampleDocument()
    const packed = packTextureSheet(base, ['part-wall', 'part-sign'])
    expect(packed.ok).toBe(true)
    if (!packed.ok) return
    const { session, coordinator } = setup(base)
    session.replaceDocument(packed.document)
    expect(packed.report.removedTextureIds).toContain('texture-sign')
    expect(coordinator.observe()).toEqual({
      status: 'disconnected',
      reason: 'texture-missing',
    })
    expect(session.document.textures.some((texture) => texture.id === 'texture-sign')).toBe(
      false,
    )
  })

  it('invalidates when the linked page moves or changes dimensions', () => {
    const { document, session, coordinator } = setup()
    const uvChanged: ProjectDocument = {
      ...document,
      parts: document.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) =>
            face.textureId === 'texture-sign'
              ? {
                  ...face,
                  uvs: face.uvs?.map((uv) => ({ u: uv.u, v: uv.v + 0.5 })) ??
                    null,
                }
              : face,
          ),
        },
      })),
    }
    session.replaceDocument(uvChanged)
    expect(coordinator.observe()).toMatchObject({
      status: 'disconnected',
      reason: 'uv-changed',
    })

    const resizedBase = createSampleDocument()
    const resizedTexture: TextureRecord = {
      ...resizedBase.textures[0],
      width: 4,
      height: 4,
      pixels: Uint8Array.from(new Array(64).fill(1)),
    }
    const resized = createProject({
      ...resizedBase,
      textures: [resizedTexture],
    })
    const second = setup()
    second.session.replaceDocument(resized)
    expect(second.coordinator.observe()).toMatchObject({
      status: 'disconnected',
      reason: 'texture-resized',
    })
  })

  it('pauses a wrong-size or truncated Aseprite canvas and keeps pixels', () => {
    const { texture, session, coordinator } = setup()
    expect(
      coordinator.accept({
        seq: 1,
        width: texture.width + 1,
        height: texture.height,
        pixels: texture.pixels,
      }),
    ).toEqual({ status: 'paused', reason: 'wrong-size', seq: 1 })
    expect(session.canUndo).toBe(false)
    expect(coordinator.accept(frame(texture, new Array(8).fill(1), 2))).toEqual({
      status: 'paused',
      reason: 'wrong-size',
      seq: 2,
    })
    expect(session.document.textures[0].pixels).toEqual(texture.pixels)
  })

  it('invalidates on project generation changes and document replacement', () => {
    const first = setup()
    first.setGeneration(4)
    expect(
      first.coordinator.accept(frame(first.texture, new Array(16).fill(2), 1)),
    ).toMatchObject({ status: 'disconnected', reason: 'project-replaced' })
    expect(first.session.canUndo).toBe(false)

    const second = setup()
    const replacement = createProject({
      ...createSampleDocument(),
      id: 'project-replacement',
    })
    second.session.replaceDocument(replacement)
    expect(
      second.coordinator.accept(
        frame(second.texture, new Array(16).fill(2), 1),
      ),
    ).toMatchObject({ status: 'disconnected', reason: 'project-replaced' })
    expect(second.session.canUndo).toBe(false)
    expect(second.session.document.textures[0].pixels).toEqual(
      second.texture.pixels,
    )
  })

  it('targets one page of a multi-page project without touching other pages', () => {
    const { session, coordinator, target } = setup(multiPageDocument())
    const linked = session.document.textures.find(
      (texture) => texture.id === target.textureId,
    )
    if (linked === undefined) throw new Error('missing linked texture')
    const result = coordinator.accept(frame(linked, new Array(16).fill(3), 1))
    expect(result).toMatchObject({ status: 'applied', seq: 1 })
    expect(session.document.textures[0].pixels).toEqual(
      new Uint8Array(16).fill(3),
    )
    expect(session.document.textures[1].pixels).toEqual(
      new Uint8Array(16).fill(9),
    )
  })

  it('preserves hidden transparent RGB while applying real erases', () => {
    const base = createSampleDocument()
    const texture: TextureRecord = {
      ...base.textures[0],
      pixels: Uint8Array.of(
        10, 20, 30, 0,
        1, 2, 3, 255,
        4, 5, 6, 255,
        7, 8, 9, 255,
      ),
    }
    const document = createProject({ ...base, textures: [texture] })
    const { session, coordinator } = setup(document)
    const incoming = new Uint8Array(16)
    incoming.set([200, 210, 220, 0], 4)
    const result = coordinator.accept({
      seq: 1,
      width: 2,
      height: 2,
      pixels: incoming,
    })
    expect(result).toMatchObject({ status: 'applied', seq: 1 })
    expect([...session.document.textures[0].pixels.slice(0, 4)]).toEqual([
      10, 20, 30, 0,
    ])
    expect([...session.document.textures[0].pixels.slice(4, 8)]).toEqual([
      200, 210, 220, 0,
    ])
  })

  it('drops queued work on disconnect without applying it', () => {
    const { texture, session, coordinator } = setup()
    session.begin()
    expect(coordinator.accept(frame(texture, new Array(16).fill(5), 1))).toEqual(
      { status: 'deferred', seq: 1 },
    )
    expect(coordinator.hasPending()).toBe(true)
    coordinator.disconnect()
    expect(coordinator.hasPending()).toBe(false)
    expect(coordinator.settle()).toBeNull()
    expect(coordinator.accept(frame(texture, new Array(16).fill(5), 2))).toEqual(
      { status: 'disconnected', reason: 'unlinked', seq: 2 },
    )
    session.cancel()
    expect(session.document.textures[0].pixels).toEqual(texture.pixels)
  })

  it('does not pause on its own commit callback', () => {
    const { texture, session, coordinator } = setup()
    expect(
      coordinator.accept(frame(texture, new Array(16).fill(6), 1)),
    ).toMatchObject({ status: 'applied' })
    expect(coordinator.observe()).toBeNull()
    expect(session.canUndo).toBe(true)
  })

  it('retains one full texture buffer per applied undo step', () => {
    const { texture, session, coordinator } = setup()
    const byteLength = texture.width * texture.height * 4
    const snapshots: ProjectDocument[] = [session.document]
    for (let step = 1; step <= 4; step += 1) {
      const pixels = Uint8Array.from(new Array(16).fill(step))
      const result = coordinator.accept(frame(texture, pixels, step))
      expect(result).toMatchObject({ status: 'applied', seq: step })
      snapshots.push(session.document)
    }
    const unique = new Map<Uint8Array, number>()
    for (const snapshot of snapshots) {
      for (const record of snapshot.textures) {
        unique.set(record.pixels, record.pixels.byteLength)
      }
    }
    const retainedBytes = [...unique.values()].reduce(
      (total, bytes) => total + bytes,
      0,
    )
    // Four applies retain five immutable pixel buffers: the seed plus one per
    // undo step. Non-texture document data is shared between snapshots.
    expect(unique.size).toBe(5)
    expect(retainedBytes).toBe(5 * byteLength)
  })
})
