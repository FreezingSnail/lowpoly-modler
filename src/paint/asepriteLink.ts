/**
 * Aseprite link target and frame application.
 *
 * The transport delivers compact RGBA snapshots. This module owns the pure,
 * testable part of applying one: pin the project identity, texture record and
 * UV assignments, reject stale or protected targets, preserve transparent
 * bytes that Aseprite normalizes, and replace only the texture record so all
 * other document state and one undo step are untouched.
 */

import type {
  MappedFace,
  ProjectDocument,
  TextureRecord,
} from '../editor/document'

/** Reason a frame cannot be applied. Pixels and history stay untouched. */
export type AsepriteRejectCode =
  | 'project-replaced'
  | 'texture-missing'
  | 'wrong-dimensions'
  | 'uv-changed'
  | 'protected-part'
  | 'wrong-byte-length'
  | 'stale-sequence'

export interface AsepriteLinkTarget {
  /** Stable project document id captured when pairing started. */
  projectId: string
  /** Replacement-boundary generation from the desktop shell. */
  projectGeneration: number
  textureId: string
  width: number
  height: number
  /** Sorted face id + UV fingerprint for every face mapped into the texture. */
  uvSignature: string
  /** Parts that reference this texture at link time. */
  referencingPartIds: string[]
}

export interface AsepriteFrame {
  seq: number
  width: number
  height: number
  pixels: Uint8Array
}

export interface AsepriteApplyOptions {
  /** Current desktop replacement generation, rechecked before every frame. */
  projectGeneration?: number
  /** Parts that must reject paint because of locks or hidden state. */
  protectedPartIds?: ReadonlySet<string>
  /** Last accepted sequence for this link, if any. */
  lastAcceptedSeq?: number
}

export type AsepriteApplyResult =
  | { status: 'apply'; document: ProjectDocument; changedBytes: number }
  | { status: 'unchanged'; document: ProjectDocument; reason: 'identical' }
  | { status: 'reject'; code: AsepriteRejectCode; message: string }

export type AsepritePlanResult =
  | AsepriteApplyResult
  | { status: 'defer'; reason: 'modler-gesture' }

/**
 * Decide whether an incoming frame may apply now. A Modler gesture defers the
 * newest snapshot instead of touching the transaction; the caller pauses the
 * link and retries when the gesture commits or cancels.
 */
export function planAsepriteUpdate(
  document: ProjectDocument,
  target: AsepriteLinkTarget,
  frame: AsepriteFrame,
  options: AsepriteApplyOptions & { isEditing?: boolean } = {},
): AsepritePlanResult {
  if (options.isEditing === true) {
    return { status: 'defer', reason: 'modler-gesture' }
  }
  return applyAsepriteFrame(document, target, frame, options)
}

function roundUv(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

/** Stable identity of every face assignment and UV corner in one texture. */
export function textureUvSignature(
  document: ProjectDocument,
  textureId: string,
): string {
  const entries: string[] = []
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== textureId) {
        continue
      }
      const corners = face.uvs
        .map((uv) => `${roundUv(uv.u)},${roundUv(uv.v)}`)
        .join(';')
      entries.push(`${part.id}/${face.id}/${face.slot}:${corners}`)
    }
  }
  entries.sort()
  return entries.join('|')
}

/** Part ids with at least one face mapped into the texture. */
export function textureReferencingParts(
  document: ProjectDocument,
  textureId: string,
): string[] {
  const parts = new Set<string>()
  for (const part of document.parts) {
    if (
      part.mesh.faces.some(
        (face): face is MappedFace => face.textureId === textureId,
      )
    ) {
      parts.add(part.id)
    }
  }
  return [...parts].sort()
}

export function createAsepriteLinkTarget(
  document: ProjectDocument,
  texture: TextureRecord,
  projectGeneration: number,
): AsepriteLinkTarget {
  return {
    projectId: document.id,
    projectGeneration,
    textureId: texture.id,
    width: texture.width,
    height: texture.height,
    uvSignature: textureUvSignature(document, texture.id),
    referencingPartIds: textureReferencingParts(document, texture.id),
  }
}

function reject(
  code: AsepriteRejectCode,
  message: string,
): AsepriteApplyResult {
  return { status: 'reject', code, message }
}

/**
 * Validate a frame against a pinned target and produce the replacement
 * document without mutating the input.
 */
export function applyAsepriteFrame(
  document: ProjectDocument,
  target: AsepriteLinkTarget,
  frame: AsepriteFrame,
  options: AsepriteApplyOptions = {},
): AsepriteApplyResult {
  if (document.id !== target.projectId) {
    return reject(
      'project-replaced',
      'The project was replaced; pair Aseprite again.',
    )
  }

  if (
    options.projectGeneration !== undefined &&
    options.projectGeneration !== target.projectGeneration
  ) {
    return reject(
      'project-replaced',
      'The project was replaced; pair Aseprite again.',
    )
  }

  if (frame.seq <= (options.lastAcceptedSeq ?? 0)) {
    return reject(
      'stale-sequence',
      'The frame sequence is not newer than the last accepted update.',
    )
  }

  const texture = document.textures.find(
    (candidate) => candidate.id === target.textureId,
  )
  if (texture === undefined) {
    return reject(
      'texture-missing',
      'The linked texture is no longer part of this project.',
    )
  }

  if (
    frame.width !== target.width ||
    frame.height !== target.height ||
    texture.width !== target.width ||
    texture.height !== target.height
  ) {
    return reject(
      'wrong-dimensions',
      'The Aseprite canvas does not match the linked texture.',
    )
  }

  if (frame.pixels.length !== texture.width * texture.height * 4) {
    return reject(
      'wrong-byte-length',
      'The Aseprite frame byte length does not match the linked texture.',
    )
  }

  if (textureUvSignature(document, target.textureId) !== target.uvSignature) {
    return reject(
      'uv-changed',
      'UV assignments changed since pairing; pair Aseprite again.',
    )
  }

  const protectedParts = options.protectedPartIds
  if (protectedParts !== undefined) {
    for (const partId of target.referencingPartIds) {
      if (protectedParts.has(partId)) {
        return reject(
          'protected-part',
          'The linked texture is used by a locked or hidden part.',
        )
      }
    }
  }

  const current = texture.pixels
  const next = new Uint8Array(current.length)
  let changedBytes = 0
  for (let index = 0; index < next.length; index += 4) {
    const incomingAlpha = frame.pixels[index + 3]
    // Aseprite composites fully transparent pixels as zeroed RGBA. Keep the
    // existing hidden colour only when the existing pixel was transparent too;
    // a real erase (incoming alpha zero over painted pixels) must land.
    if (incomingAlpha === 0 && current[index + 3] === 0) {
      next[index] = current[index]
      next[index + 1] = current[index + 1]
      next[index + 2] = current[index + 2]
      next[index + 3] = current[index + 3]
      continue
    }
    const red = frame.pixels[index]
    const green = frame.pixels[index + 1]
    const blue = frame.pixels[index + 2]
    next[index] = red
    next[index + 1] = green
    next[index + 2] = blue
    next[index + 3] = incomingAlpha
    if (
      red !== current[index] ||
      green !== current[index + 1] ||
      blue !== current[index + 2] ||
      incomingAlpha !== current[index + 3]
    ) {
      changedBytes += 1
    }
  }

  if (changedBytes === 0) {
    return { status: 'unchanged', document, reason: 'identical' }
  }

  return {
    status: 'apply',
    document: {
      ...document,
      textures: document.textures.map((candidate) =>
        candidate.id === target.textureId
          ? { ...candidate, pixels: next }
          : candidate,
      ),
    },
    changedBytes,
  }
}
