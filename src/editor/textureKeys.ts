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

/**
 * Per-consumer bounded resolver over {@link evaluateTextureKeys}.
 *
 * The pure evaluator allocates a new document on every call while a
 * replacement is active, which forces structural viewport syncs on each
 * fractional tick. This resolver retains only the last resolved view and
 * returns it (strict identity) while the effective replacements are
 * unchanged, so a hold spanning many fractional frames costs pose syncs only.
 * It returns the original document object when no replacement is effective.
 *
 * Cache key: source document identity, clip identity, and the effective
 * (page, source page) record pairs at the requested frame. Page edits and
 * clip replacement produce new records/objects and therefore miss. Reads
 * always come from the original textures (first-matching tie wins, exactly
 * as the oracle), so replacements never cascade. Expose one stable resolver
 * per consumer (App holds one for the viewport and other animated
 * consumers); F2 can subscribe consumers to this same stable view.
 *
 * Precondition: the session immutability invariant in
 * `src/editor/session.ts` — "Documents are treated as immutable… committed
 * snapshots are never mutated in place. Texture edits therefore replace the
 * affected texture record and its `pixels` buffer." Identity-keyed caching
 * relies on edits always producing new document/record objects; mutating a
 * retained record in place would not be detected.
 */
interface TextureKeyEffectiveEntry { page: TextureRecord; source: TextureRecord }

export class TextureKeyResolver {
  private last: {
    source: ProjectDocument
    clip: AnimationClip | null | undefined
    entries: TextureKeyEffectiveEntry[]
    view: ProjectDocument
  } | null = null

  /** Number of retained views: at most one, by design. */
  get retainedViewCount(): number { return this.last ? 1 : 0 }

  invalidate(): void { this.last = null }

  resolve(document: ProjectDocument, clip: AnimationClip | null | undefined, frame: number): ProjectDocument {
    const entries = effectiveTextureKeyEntries(document, clip, frame)
    const last = this.last
    if (last && last.source === document && last.clip === clip
      && last.entries.length === entries.length
      && last.entries.every((entry, i) => entry.page === entries[i].page && entry.source === entries[i].source)) {
      return last.view
    }
    let view = document
    if (entries.length) {
      // Keyed by page record identity, not page.id: with duplicate texture
      // ids each record must mirror the oracle per-record (a wrong-size
      // duplicate sharing the id gets no replacement).
      const replacement = new Map(entries.map((entry) => [entry.page, entry.source]))
      view = {
        ...document,
        textures: document.textures.map((page) => {
          const source = replacement.get(page)
          return source ? { ...page, pixels: source.pixels } : page
        }),
      }
    }
    this.last = { source: document, clip, entries, view }
    return view
  }
}

export function createTextureKeyResolver(): TextureKeyResolver {
  return new TextureKeyResolver()
}

/** Effective (page ← source page) replacements at `frame`, oracle semantics. */
function effectiveTextureKeyEntries(
  document: ProjectDocument, clip: AnimationClip | null | undefined, frame: number,
): TextureKeyEffectiveEntry[] {
  if (!clip?.textureKeys?.length) return []
  const active = new Map<string, TextureKey>()
  for (const key of clip.textureKeys) {
    if (key.frame <= frame && key.frame > (active.get(key.textureId)?.frame ?? -1)) {
      active.set(key.textureId, key)
    }
  }
  if (!active.size) return []
  const pages = new Map(document.textures.map((texture) => [texture.id, texture]))
  const entries: TextureKeyEffectiveEntry[] = []
  for (const page of document.textures) {
    const variant = active.get(page.id)?.variantId
    const source = variant ? pages.get(variant) : undefined
    if (source && source !== page && source.width === page.width && source.height === page.height) {
      entries.push({ page, source })
    }
  }
  return entries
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
