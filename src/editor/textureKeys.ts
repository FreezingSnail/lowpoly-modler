import type { AnimationClip, TextureKey } from './animationTypes'
import type { ProjectDocument, TextureRecord } from './document'
import type { DocumentEdit } from './session'

/** All replacements read original paint, so tracks never cascade. */
export function evaluateTextureKeys(
  document: ProjectDocument, clip: AnimationClip | null | undefined, frame: number,
): ProjectDocument {
  if (!clip?.textureKeys?.length) return document
  const active = new Map<string, TextureKey>()
  for (const key of clip.textureKeys) {
    if (key.frame <= frame && key.frame > (active.get(key.textureId)?.frame ?? -1)) {
      active.set(key.textureId, key)
    }
  }
  const pages = new Map(document.textures.map((texture) => [texture.id, texture]))
  let changed = false
  const textures = document.textures.map((page) => {
    const variant = active.get(page.id)?.variantId
    const source = variant ? pages.get(variant) : undefined
    if (!source || source === page || source.width !== page.width || source.height !== page.height) return page
    changed = true
    return { ...page, pixels: source.pixels }
  })
  return changed ? { ...document, textures } : document
}

/** Keep a copy of the current paint while the original page remains editable. */
export function captureTextureVariant(textureId: string, id: string): DocumentEdit {
  return (document) => {
    const page = document.textures.find((t) => t.id === textureId)
    if (!page || !id.trim() || document.textures.some((t) => t.id === id)) {
      throw new Error('Choose an existing paint page and an unused variant ID')
    }
    const variant: TextureRecord = {
      id, ownerPartId: page.ownerPartId, width: page.width, height: page.height,
      pixels: page.pixels.slice(),
    }
    return { ...document, textures: [...document.textures, variant] }
  }
}

export function editTextureKey(clipId: string, key: TextureKey, remove = false): DocumentEdit {
  return (document) => {
    const clip = document.clips.find((item) => item.id === clipId)
    if (!clip || !Number.isSafeInteger(key.frame) || key.frame < 0 || key.frame > clip.endFrame) {
      throw new Error('Select a frame in the active clip')
    }
    const page = document.textures.find((t) => t.id === key.textureId)
    const variant = document.textures.find((t) => t.id === key.variantId)
    if (!page || (key.variantId !== null && (!variant || page.width !== variant.width || page.height !== variant.height))) {
      throw new Error('Texture variants must match the original page dimensions')
    }
    const { textureKeys = [], ...rest } = clip
    const next = textureKeys.filter((k) => k.textureId !== key.textureId || k.frame !== key.frame)
    if (!remove) next.push({ ...key })
    next.sort((a, b) => a.frame - b.frame)
    const updated = next.length ? { ...rest, textureKeys: next } : rest
    return { ...document, clips: document.clips.map((c) => c === clip ? updated : c) }
  }
}
