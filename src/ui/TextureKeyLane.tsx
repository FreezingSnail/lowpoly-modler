import { useState } from 'react'
import type { TextureRecord } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import type { DocumentEdit } from '../editor/session'
import { captureTextureVariant, editTextureKey } from '../editor/textureKeys'

interface Props {
  pages: readonly TextureRecord[]
  clip: AnimationClip
  frame: number
  disabled: boolean
  apply: (edit: DocumentEdit) => void
  scrub: (frame: number) => void
}

export default function TextureKeyLane({ pages, clip, frame, disabled, apply, scrub }: Props) {
  const [pageId, setPage] = useState('')
  const [variantId, setVariant] = useState('')
  const [name, setName] = useState('')
  const base = pages.find((t) => t.id === pageId) ?? pages[0]
  if (!base) return null
  const variants = pages.filter((t) => t !== base && t.width === base.width && t.height === base.height)
  const chosen = variants.find((t) => t.id === variantId)?.id ?? null
  const keys = clip.textureKeys?.filter((k) => k.textureId === base.id) ?? []
  return <details className="timeline-camera-cuts">
    <summary>Texture changes ({keys.length})</summary>
    <p>Save a copy of the base paint before repainting. Each key holds until the next and affects every face using the page.</p>
    <fieldset disabled={disabled} className="timeline-cut-track">
      <label>Base page <select value={base.id} onChange={(e) => { setPage(e.target.value); setVariant('') }}>
        {pages.map((t) => <option key={t.id} value={t.id}>{t.id}</option>)}
      </select></label>
      <input placeholder="New paint copy ID" aria-label="New paint copy ID" value={name} onChange={(e) => setName(e.target.value)} />
      <button disabled={!name.trim() || pages.some((t) => t.id === name.trim())} onClick={() => {
        apply(captureTextureVariant(base.id, name.trim()))
        setVariant(name.trim())
        setName('')
      }}>Copy base paint</button>
      <label>Show <select value={chosen ?? ''} onChange={(e) => setVariant(e.target.value)}>
        <option value="">Base paint</option>
        {variants.map((t) => <option key={t.id} value={t.id}>{t.id}</option>)}
      </select></label>
      <button onClick={() => apply(editTextureKey(clip.id, { textureId: base.id, variantId: chosen, frame }))}>Key at {frame}</button>
      {keys.map((key) => <span key={key.frame}>
        <button onClick={() => scrub(key.frame)}>{key.frame} · {key.variantId ?? 'Base paint'}</button>
        <button aria-label={`Remove texture key at ${key.frame}`} onClick={() => apply(editTextureKey(clip.id, key, true))}>×</button>
      </span>)}
    </fieldset>
  </details>
}
