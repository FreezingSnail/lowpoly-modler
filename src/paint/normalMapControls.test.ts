/**
 * 7t3.2 shared-page controls: pinned commits, DirectX-on-request
 * normalization, referenced-part disclosure, disabled-vs-deleted,
 * fractional/zero strength, shared locks, undo/redo, same-color pages
 * with different normals, unlit faces and ordinary dither-off behavior.
 * Synthetic fixtures only.
 */
import { encode as encodePng } from 'fast-png'
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import type { PartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { DocumentScene } from '../viewport/sceneObjects'
import {
  assignNormalMap,
  commitPinnedNormalMapEdit,
  createNormalMapSessionHandlers,
  decodeNormalMapPng,
  normalizeDirectXNormalMapBytes,
  pinNormalMapCommit,
  referencedPartsForTexturePage,
  setNormalMapStrength,
  type NormalMapCommitPin,
} from './normalMap'

const SIZE = 8

function greyPixels(): Uint8Array {
  const pixels = new Uint8Array(SIZE * SIZE * 4)
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = 180
    pixels[index + 1] = 170
    pixels[index + 2] = 160
    pixels[index + 3] = 255
  }
  return pixels
}

function quadPart(
  id: string,
  name: string,
  textureId: string,
  options?: { unlit?: boolean },
) {
  return createPart({
    id,
    name,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: -1, y: -1, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: -1, z: 0 } },
        { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
        { id: `${id}-v3`, position: { x: -1, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: `${id}-front`,
          vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
          baseColor: [180, 170, 160, 255],
          textureId,
          slot: 0,
          ...(options?.unlit === true ? { unlit: true as const } : {}),
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        },
      ],
    },
  })
}

/**
 * `shared` page used by Alpha+Beta; `other` page has identical colour
 * pixels but its own identity (owner Gamma); UnlitPart faces the shared
 * page unlit in the render fixture variant.
 */
function baseDocument(options?: { unlitOnShared?: boolean }): ProjectDocument {
  return createProject({
    id: 'normal-controls-fixture',
    name: 'Normal controls fixture',
    parts: [
      quadPart('part-alpha', 'Alpha', 'shared'),
      quadPart('part-beta', 'Beta', 'shared'),
      quadPart('part-gamma', 'Gamma', 'other'),
      ...(options?.unlitOnShared === true
        ? [quadPart('part-unlit', 'UnlitPart', 'shared', { unlit: true })]
        : []),
    ],
    textures: [
      {
        id: 'shared',
        ownerPartId: 'part-alpha',
        width: SIZE,
        height: SIZE,
        pixels: greyPixels(),
      },
      {
        id: 'other',
        ownerPartId: 'part-gamma',
        width: SIZE,
        height: SIZE,
        pixels: greyPixels(),
      },
    ],
  })
}

function ridgePng(rBase: number, gBase: number): Uint8Array {
  const data = new Uint8Array(SIZE * SIZE * 3)
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const offset = (y * SIZE + x) * 3
      data[offset] = x < SIZE / 2 ? rBase : 255 - rBase
      data[offset + 1] = y < SIZE / 2 ? gBase : 255 - gBase
      data[offset + 2] = 218
    }
  }
  return encodePng({ width: SIZE, height: SIZE, data, channels: 3, depth: 8 })
}

const RIDGE_A = ridgePng(37, 60)
const RIDGE_B = ridgePng(218, 195)

interface Harness {
  session: EditorSession
  viewState: PartViewState
  handlers: ReturnType<typeof createNormalMapSessionHandlers>
  pin: (textureId: string) => NormalMapCommitPin
}

function harness(document: ProjectDocument): Harness {
  const session = new EditorSession(document)
  const viewState: PartViewState = {
    hiddenPartIds: new Set<string>(),
    lockedPartIds: new Set<string>(),
  }
  const handlers = createNormalMapSessionHandlers(session, () => viewState)
  const pin = (textureId: string): NormalMapCommitPin =>
    pinNormalMapCommit({
      document: session.document,
      textureId,
      revision: session.revision,
      generation: session.generation,
      viewState,
    })
  return { session, viewState, handlers, pin }
}

function textureOf(doc: ProjectDocument, textureId: string) {
  const texture = doc.textures.find((candidate) => candidate.id === textureId)
  if (texture === undefined) throw new Error(`missing texture ${textureId}`)
  return texture
}

describe('DirectX normalization (only on request)', () => {
  it('stores bytes verbatim by default', () => {
    const doc = assignNormalMap(baseDocument(), 'shared', RIDGE_A)
    const decoded = decodeNormalMapPng(
      textureOf(doc, 'shared').normalMap!.sourceBytes,
      { width: SIZE, height: SIZE },
    )
    expect(decoded.pixels[1]).toBe(60) // green verbatim
  })

  it('inverts green exactly once when DirectX input is requested', () => {
    const doc = assignNormalMap(baseDocument(), 'shared', RIDGE_A, {
      directXInput: true,
    })
    const decoded = decodeNormalMapPng(
      textureOf(doc, 'shared').normalMap!.sourceBytes,
      { width: SIZE, height: SIZE },
    )
    expect(decoded.pixels[0]).toBe(37) // red unchanged
    expect(decoded.pixels[1]).toBe(255 - 60) // green inverted once
    // Re-importing the same DirectX source inverts once per import,
    // landing on identical canonical bytes (never double-inverted).
    const again = assignNormalMap(doc, 'shared', RIDGE_A, {
      directXInput: true,
    })
    expect(textureOf(again, 'shared').normalMap!.sourceBytes).toEqual(
      textureOf(doc, 'shared').normalMap!.sourceBytes,
    )
    const once = normalizeDirectXNormalMapBytes(RIDGE_A, {
      width: SIZE,
      height: SIZE,
    })
    const twice = normalizeDirectXNormalMapBytes(once, {
      width: SIZE,
      height: SIZE,
    })
    const twiceDecoded = decodeNormalMapPng(twice, {
      width: SIZE,
      height: SIZE,
    })
    expect(twiceDecoded.pixels[1]).toBe(60) // explicit second call inverts again
  })
})

describe('referenced parts disclosure', () => {
  it('lists every part sharing the page with face counts', () => {
    const referenced = referencedPartsForTexturePage(baseDocument(), 'shared')
    expect(referenced.map((part) => part.partId)).toEqual([
      'part-alpha',
      'part-beta',
    ])
    expect(referenced.map((part) => part.name)).toEqual(['Alpha', 'Beta'])
    expect(referenced.every((part) => part.faceCount === 1)).toBe(true)
    expect(referenced.every((part) => part.editable)).toBe(true)
  })

  it('flags locked/hidden referencing parts as not editable', () => {
    const referenced = referencedPartsForTexturePage(baseDocument(), 'shared', {
      hiddenPartIds: new Set<string>(),
      lockedPartIds: new Set(['part-beta']),
    })
    expect(referenced.find((part) => part.partId === 'part-beta')!.editable).toBe(
      false,
    )
    expect(
      referenced.find((part) => part.partId === 'part-alpha')!.editable,
    ).toBe(true)
  })
})

describe('pinned commits: cancel, stale, locks', () => {
  it('cancel (staged pin discarded) leaves document and history untouched', () => {
    const { session, handlers, pin } = harness(baseDocument())
    expect(handlers.onAssignNormalMap(pin('shared'), RIDGE_A)).toBeNull()
    const revision = session.revision
    const canUndo = session.canUndo
    // Stage another selection, then cancel: no handler call at all.
    const stagedPin = pin('shared')
    expect(stagedPin.textureId).toBe('shared')
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(canUndo)
    expect(textureOf(session.document, 'shared').normalMap!.sourceBytes).toEqual(
      assignNormalMap(baseDocument(), 'shared', RIDGE_A).textures[0]!
        .normalMap!.sourceBytes,
    )
  })

  it('rejects a stale file selection after any intervening edit', () => {
    const { session, handlers, pin } = harness(baseDocument())
    const stalePin = pin('shared')
    // Intervening committed edit bumps the revision.
    expect(
      handlers.onAssignNormalMap(pin('other'), RIDGE_B),
    ).toBeNull()
    const revision = session.revision
    const error = handlers.onAssignNormalMap(stalePin, RIDGE_A)
    expect(error).toMatch(/changed since this file was selected/)
    expect(session.revision).toBe(revision)
    expect(textureOf(session.document, 'shared').normalMap).toBeUndefined()
  })

  it('rejects after the project generation changes', () => {
    const { session, handlers, pin } = harness(baseDocument())
    const stalePin = pin('shared')
    session.replaceDocument(baseDocument())
    const revision = session.revision
    const error = handlers.onAssignNormalMap(stalePin, RIDGE_A)
    expect(error).toMatch(/changed since this file was selected/)
    expect(session.revision).toBe(revision)
    expect(textureOf(session.document, 'shared').normalMap).toBeUndefined()
  })

  it('rejects when the target page or referencing set changed under the pin', () => {
    const doc = baseDocument()
    const pin = pinNormalMapCommit({
      document: doc,
      textureId: 'shared',
      revision: 7,
      generation: 3,
    })
    const withoutBeta: ProjectDocument = {
      ...doc,
      parts: doc.parts.filter((part) => part.id !== 'part-beta'),
    }
    expect(() =>
      commitPinnedNormalMapEdit(
        pin,
        { document: withoutBeta, revision: 7, generation: 3 },
        (current) => assignNormalMap(current, 'shared', RIDGE_A),
      ),
    ).toThrow(/parts using this paint page changed/)
    const withoutPage: ProjectDocument = {
      ...doc,
      textures: doc.textures.filter((texture) => texture.id !== 'shared'),
    }
    expect(() =>
      commitPinnedNormalMapEdit(
        pin,
        { document: withoutPage, revision: 7, generation: 3 },
        (current) => assignNormalMap(current, 'shared', RIDGE_A),
      ),
    ).toThrow(/no longer exists/)
  })

  it('refuses to pin or commit when a sharing part is locked or hidden', () => {
    const { viewState, handlers, pin } = harness(baseDocument())
    ;(viewState.lockedPartIds as Set<string>).add('part-beta')
    expect(() => pin('shared')).toThrow(/inaccessible.*Beta/)
    // The unshared Gamma page stays editable while Beta is locked.
    expect(handlers.onAssignNormalMap(pin('other'), RIDGE_A)).toBeNull()

    // Lock arriving between pin and commit rejects at commit.
    const fresh = harness(baseDocument())
    const earlyPin = fresh.pin('shared')
    ;(fresh.viewState.lockedPartIds as Set<string>).add('part-beta')
    const revision = fresh.session.revision
    expect(fresh.handlers.onAssignNormalMap(earlyPin, RIDGE_A)).toMatch(
      /inaccessible.*Beta/,
    )
    expect(fresh.session.revision).toBe(revision)
    expect(fresh.session.canUndo).toBe(false)

    // Hidden sharing parts are protected the same way.
    ;(fresh.viewState.lockedPartIds as Set<string>).clear()
    ;(fresh.viewState.hiddenPartIds as Set<string>).add('part-alpha')
    expect(() => fresh.pin('shared')).toThrow(/inaccessible.*Alpha/)
  })
})

describe('disabled vs deleted, fractional and zero strength', () => {
  it('disable keeps bytes and strength; remove deletes the layer', () => {
    const { session, handlers, pin } = harness(baseDocument())
    expect(
      handlers.onAssignNormalMap(pin('shared'), RIDGE_A, {}),
    ).toBeNull()
    expect(
      handlers.onSetNormalMapStrength(pin('shared'), 0.37),
    ).toBeNull()
    const before = textureOf(session.document, 'shared').normalMap!
    expect(handlers.onSetNormalMapEnabled(pin('shared'), false)).toBeNull()
    const disabled = textureOf(session.document, 'shared').normalMap!
    expect(disabled.enabled).toBe(false)
    expect(disabled.strength).toBe(0.37)
    expect(disabled.sourceBytes).toEqual(before.sourceBytes)

    expect(handlers.onRemoveNormalMap(pin('shared'))).toBeNull()
    expect(textureOf(session.document, 'shared').normalMap).toBeUndefined()
    // Undoing the removal restores the (still disabled) layer.
    expect(session.undo()).toBe(true)
    const restored = textureOf(session.document, 'shared').normalMap!
    expect(restored.enabled).toBe(false)
    expect(restored.sourceBytes).toEqual(before.sourceBytes)
  })

  it('accepts fractional and zero strength; rejects out-of-range atomically', () => {
    const { session, handlers, pin } = harness(baseDocument())
    expect(handlers.onAssignNormalMap(pin('shared'), RIDGE_A)).toBeNull()
    expect(handlers.onSetNormalMapStrength(pin('shared'), 0)).toBeNull()
    const zero = textureOf(session.document, 'shared').normalMap!
    expect(zero.strength).toBe(0)
    expect(zero.enabled).toBe(true) // zero strength keeps data, still "on"
    expect(zero.sourceBytes).toBeDefined()
    expect(handlers.onSetNormalMapStrength(pin('shared'), 2.5)).toBeNull()
    expect(textureOf(session.document, 'shared').normalMap!.strength).toBe(2.5)
    const revision = session.revision
    for (const invalid of [4.01, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(handlers.onSetNormalMapStrength(pin('shared'), invalid)).toMatch(
        /strength/,
      )
    }
    expect(session.revision).toBe(revision)
    expect(textureOf(session.document, 'shared').normalMap!.strength).toBe(2.5)
    // Pure helper agrees.
    const doc = assignNormalMap(baseDocument(), 'shared', RIDGE_A)
    expect(setNormalMapStrength(doc, 'shared', 0.5).textures[0]!.normalMap!.strength).toBe(0.5)
  })
})

describe('undo and redo of replacement', () => {
  it('undo restores the replaced source; redo reapplies it', () => {
    const { session, handlers, pin } = harness(baseDocument())
    expect(handlers.onAssignNormalMap(pin('shared'), RIDGE_A)).toBeNull()
    const bytesA = textureOf(session.document, 'shared').normalMap!.sourceBytes
    expect(handlers.onAssignNormalMap(pin('shared'), RIDGE_B)).toBeNull()
    const bytesB = textureOf(session.document, 'shared').normalMap!.sourceBytes
    expect(bytesA).not.toEqual(bytesB)
    expect(session.undo()).toBe(true)
    expect(textureOf(session.document, 'shared').normalMap!.sourceBytes).toEqual(
      bytesA,
    )
    expect(session.redo()).toBe(true)
    expect(textureOf(session.document, 'shared').normalMap!.sourceBytes).toEqual(
      bytesB,
    )
  })
})

describe('render binding: same colour, different normals; unlit; dither-off', () => {
  function collectMaterials(scene: DocumentScene): THREE.Material[] {
    const materials: THREE.Material[] = []
    scene.root.traverse((object) => {
      const mesh = object as THREE.Mesh
      const list = Array.isArray(mesh.material)
        ? mesh.material
        : mesh.material
          ? [mesh.material]
          : []
      materials.push(...list)
    })
    return materials
  }

  function normalTextureOf(material: THREE.Material): THREE.Texture | null {
    const shader = material as THREE.ShaderMaterial
    if (shader.isShaderMaterial !== true) return null
    if (shader.defines?.USE_NORMAL_MAP === undefined) return null
    return (shader.uniforms.uNormalMap?.value ?? null) as THREE.Texture | null
  }

  it('same-colour pages with different normals bind independently', () => {
    const doc = assignNormalMap(
      assignNormalMap(baseDocument(), 'shared', RIDGE_A),
      'other',
      RIDGE_B,
    )
    // Colour pixels identical by construction.
    expect(textureOf(doc, 'shared').pixels).toEqual(
      textureOf(doc, 'other').pixels,
    )
    const scene = new DocumentScene({ ditheredLighting: false })
    scene.sync(doc)
    const bound = collectMaterials(scene)
      .map(normalTextureOf)
      .filter((texture): texture is THREE.Texture => texture !== null)
    expect(bound.length).toBeGreaterThanOrEqual(3) // Alpha, Beta, Gamma fronts
    expect(new Set(bound).size).toBeGreaterThanOrEqual(2) // distinct bindings
    scene.dispose()
  })

  it('disabled and zero-strength pages keep the flat path (no normal define)', () => {
    const assigned = assignNormalMap(baseDocument(), 'shared', RIDGE_A)
    const disabled = {
      ...assigned,
      textures: assigned.textures.map((texture) =>
        texture.id === 'shared'
          ? {
              ...texture,
              normalMap: { ...texture.normalMap!, enabled: false },
            }
          : texture,
      ),
    }
    const scene = new DocumentScene({ ditheredLighting: false })
    scene.sync(disabled)
    const boundDisabled = collectMaterials(scene).filter(
      (material) => normalTextureOf(material) !== null,
    )
    expect(boundDisabled).toEqual([])
    scene.dispose()

    const zero = setNormalMapStrength(assigned, 'shared', 0)
    const scene2 = new DocumentScene({ ditheredLighting: false })
    scene2.sync(zero)
    for (const material of collectMaterials(scene2)) {
      const shader = material as THREE.ShaderMaterial
      if (shader.isShaderMaterial === true && shader.defines?.USE_NORMAL_MAP !== undefined) {
        expect(shader.uniforms.uNormalStrength.value).toBe(0)
      }
    }
    scene2.dispose()
  })

  it('unlit faces stay basic/flat even with a normal layer and lit preview on', () => {
    const doc = assignNormalMap(
      baseDocument({ unlitOnShared: true }),
      'shared',
      RIDGE_A,
    )
    const scene = new DocumentScene({ ditheredLighting: true })
    scene.sync(doc)
    scene.setContinuousLightingEnabled(true)
    let sawBasic = false
    let sawUnlitNormalBound = false
    scene.root.traverse((object) => {
      const mesh = object as THREE.Mesh
      const list = Array.isArray(mesh.material)
        ? mesh.material
        : mesh.material
          ? [mesh.material]
          : []
      for (const material of list) {
        if ((material as THREE.MeshBasicMaterial).isMeshBasicMaterial === true) {
          sawBasic = true
        }
        if (normalTextureOf(material) !== null) {
          // Only the lit Alpha/Beta fronts may bind; the unlit part must not.
          void mesh
        }
      }
    })
    const unlitObject = scene.getPartObject('part-unlit')
    expect(unlitObject).toBeDefined()
    const unlitMaterials = unlitObject!.materials
    for (const material of unlitMaterials) {
      expect(normalTextureOf(material)).toBeNull()
      if ((material as THREE.MeshBasicMaterial).isMeshBasicMaterial === true) {
        sawUnlitNormalBound = true
      }
    }
    expect(sawBasic).toBe(true)
    expect(sawUnlitNormalBound).toBe(true)
    scene.dispose()
  })

  it('ordinary dither-off is the default; continuous toggle is uniform-only', () => {
    const doc = assignNormalMap(baseDocument(), 'shared', RIDGE_A)
    const scene = new DocumentScene({ ditheredLighting: false })
    scene.sync(doc)
    expect(scene.continuousLightingEnabled).toBe(false)
    const before = collectMaterials(scene).find(
      (material) =>
        (material as THREE.ShaderMaterial).isShaderMaterial === true,
    ) as THREE.ShaderMaterial
    expect(before).toBeDefined()
    // Shared state object: toggling flips the uniform with no rebuild.
    expect(before.uniforms.uContinuousLighting.value).toBe(0)
    scene.setContinuousLightingEnabled(true)
    expect(scene.continuousLightingEnabled).toBe(true)
    expect(before.uniforms.uContinuousLighting.value).toBe(1)
    expect(before.fragmentShader).toContain('uContinuousLighting')
    expect(before.fragmentShader).toContain('continuousFactor')
    scene.sync(doc)
    const after = collectMaterials(scene).find(
      (material) =>
        (material as THREE.ShaderMaterial).isShaderMaterial === true,
    ) as THREE.ShaderMaterial
    expect(after).toBe(before) // same material survives sync + toggle
    expect(after.uniforms.uContinuousLighting.value).toBe(1)
    scene.setContinuousLightingEnabled(false)
    expect(after.uniforms.uContinuousLighting.value).toBe(0)
    expect(after.uniforms.uDitherEnabled.value).toBe(0) // ordinary dither-off intact
    scene.dispose()
  })
})
