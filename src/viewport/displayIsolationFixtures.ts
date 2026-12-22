/**
 * Deterministic display-isolation fixtures (lowpoly-modler-vxdf.20).
 *
 * Each fixture wraps the shared rig-display documents with one painted face
 * (4x4 RGBA texture) and one named-material face, so project archives, GLB
 * images/materials and live viewport materials all have real content to
 * compare. Every builder returns a fresh document; mutating one result never
 * affects another call.
 */

import type {
  Face,
  MappedFace,
  MaterialRecord,
  ProjectDocument,
  TextureRecord,
} from '../editor/document'
import {
  createRigDisplayBranchingCharacterDocument,
  createRigDisplayMechanicalArmDocument,
  createRigDisplayUnriggedDocument,
} from './rigDisplayFixtures'

const TEXTURE_SIZE = 4

export type DisplayIsolationFixtureId =
  | 'unrigged'
  | 'branching-character'
  | 'mechanical-chain'

export interface DisplayIsolationFixture {
  readonly id: DisplayIsolationFixtureId
  readonly rigged: boolean
  readonly clipId: string | null
  /** Directly animated node id used to prove posed display visibility. */
  readonly animatedNodeId: string | null
  /** Part id whose posed mesh/edge transform must change during playback. */
  readonly animatedPartId: string
  readonly textureId: string
  readonly materialId: string
  readonly createDocument: () => ProjectDocument
}

function fixturePixels(seed: number): Uint8Array {
  const pixels = new Uint8Array(TEXTURE_SIZE * TEXTURE_SIZE * 4)
  for (let row = 0; row < TEXTURE_SIZE; row += 1) {
    for (let column = 0; column < TEXTURE_SIZE; column += 1) {
      const offset = (row * TEXTURE_SIZE + column) * 4
      pixels[offset] = (seed * 17 + column * 41 + row * 7) & 0xff
      pixels[offset + 1] = (seed * 29 + row * 53 + column * 5) & 0xff
      pixels[offset + 2] = (seed * 43 + column * 11 + row * 23) & 0xff
      pixels[offset + 3] = 255
    }
  }
  // Asymmetric mark so flips or swizzles cannot round-trip silently.
  pixels.set([seed & 0xff, 12, 34, 255], 0)
  return pixels
}

function mapFaceToTexture(face: Face, textureId: string): MappedFace {
  const uvs = face.vertexIds.map((_, index) => {
    switch (index % 4) {
      case 0:
        return { u: 0, v: 0 }
      case 1:
        return { u: 1, v: 0 }
      case 2:
        return { u: 1, v: 1 }
      default:
        return { u: 0, v: 1 }
    }
  })
  return {
    ...face,
    textureId,
    slot: 0,
    uvs,
  }
}

function assignMaterial(face: Face, materialId: string): Face {
  return { ...face, materialId }
}

function withIsolationAssets(
  base: ProjectDocument,
  ownerPartId: string,
  textureId: string,
  materialId: string,
  seed: number,
): ProjectDocument {
  const owner = base.parts.find((part) => part.id === ownerPartId)
  if (owner === undefined) {
    throw new Error(`fixture owner part "${ownerPartId}" is missing`)
  }
  const texture: TextureRecord = {
    id: textureId,
    ownerPartId,
    width: TEXTURE_SIZE,
    height: TEXTURE_SIZE,
    pixels: fixturePixels(seed),
  }
  const material: MaterialRecord = {
    id: materialId,
    name: `Isolation material ${seed}`,
    color: [120 + seed * 10, 140, 160, 255],
    roughness: 0.75,
    metallic: 0.1,
  }
  const faces = owner.mesh.faces.map((face) => {
    if (face.id.endsWith('-face-front')) {
      return mapFaceToTexture(face, textureId)
    }
    if (face.id.endsWith('-face-top')) {
      return assignMaterial(face, materialId)
    }
    return face
  })
  return {
    ...base,
    parts: base.parts.map((part) =>
      part.id === ownerPartId
        ? { ...part, mesh: { ...part.mesh, faces } }
        : part,
    ),
    textures: [texture],
    materials: [material],
  }
}

export function createDisplayIsolationUnriggedDocument(): ProjectDocument {
  return withIsolationAssets(
    createRigDisplayUnriggedDocument(),
    'prop-block-a',
    'isolation-texture-unrigged',
    'isolation-material-unrigged',
    1,
  )
}

export function createDisplayIsolationBranchingCharacterDocument(): ProjectDocument {
  return withIsolationAssets(
    createRigDisplayBranchingCharacterDocument(),
    'character-torso-mesh',
    'isolation-texture-character',
    'isolation-material-character',
    2,
  )
}

export function createDisplayIsolationMechanicalChainDocument(): ProjectDocument {
  return withIsolationAssets(
    createRigDisplayMechanicalArmDocument(),
    'arm-pedestal',
    'isolation-texture-arm',
    'isolation-material-arm',
    3,
  )
}

export const DISPLAY_ISOLATION_FIXTURES: readonly DisplayIsolationFixture[] = [
  {
    id: 'unrigged',
    rigged: false,
    clipId: null,
    animatedNodeId: null,
    animatedPartId: 'prop-block-a',
    textureId: 'isolation-texture-unrigged',
    materialId: 'isolation-material-unrigged',
    createDocument: createDisplayIsolationUnriggedDocument,
  },
  {
    id: 'branching-character',
    rigged: true,
    clipId: 'character-wave',
    animatedNodeId: 'character-hand-mesh-right',
    animatedPartId: 'character-hand-mesh-right',
    textureId: 'isolation-texture-character',
    materialId: 'isolation-material-character',
    createDocument: createDisplayIsolationBranchingCharacterDocument,
  },
  {
    id: 'mechanical-chain',
    rigged: true,
    clipId: 'arm-reach',
    animatedNodeId: 'arm-tool-tip',
    animatedPartId: 'arm-tool-tip',
    textureId: 'isolation-texture-arm',
    materialId: 'isolation-material-arm',
    createDocument: createDisplayIsolationMechanicalChainDocument,
  },
]
