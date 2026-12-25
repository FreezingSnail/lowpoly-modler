import { useMemo, useState } from 'react'
import type { ProjectDocument } from '../editor/document'
import { ANIMATION_FPS } from '../editor/animationTypes'
import { tryResolveClipFps } from '../editor/clipClock'
import {
  mixedFamilyConfigFromDocument, planMixedFamilyDelivery, type MixedFamilyConfig,
} from '../export/familyDelivery'

export interface FamilyDeliveryPanelProps {
  document: ProjectDocument | null
  onClose: () => void
  onStatus?: (message: string) => void
}

/**
 * V2 editor entry: previews the SAME mixed-family plan the CLI
 * publishes (`planMixedFamilyDelivery`). The browser cannot write a
 * multi-file package directory, so Publish downloads the CLI config
 * JSON (real Blob download) and shows the exact CLI command — no
 * fabricated write.
 */
export default function FamilyDeliveryPanel({ document, onClose, onStatus }: FamilyDeliveryPanelProps) {
  const [familyId, setFamilyId] = useState('mixed-family')
  const [consolidate, setConsolidate] = useState(false)
  const [includeLod, setIncludeLod] = useState(false)

  // 1.12: the mixed-family CLI config carries one document-wide fps; use the
  // authored rate of the first clip (legacy 24 when omitted) instead of a
  // constant 24, and disclose mixed-rate documents honestly.
  const authoredFps = useMemo(() => {
    if (!document) return ANIMATION_FPS
    return tryResolveClipFps(document.clips[0] ?? {}) ?? ANIMATION_FPS
  }, [document])
  const mixedClipRates = useMemo(() => {
    if (!document) return false
    return document.clips.some((clip) => (tryResolveClipFps(clip) ?? ANIMATION_FPS) !== authoredFps)
  }, [document, authoredFps])

  const config = useMemo<MixedFamilyConfig | null>(() => {
    if (!document) return null
    const skeletal = document.sharedRig?.profile === 'skin-v1'
    return mixedFamilyConfigFromDocument({
      familyId, profile: skeletal ? 'skeletal' : 'rigid', clips: document.clips,
      fps: authoredFps, consolidateRigid: consolidate, includeLod,
    })
  }, [document, familyId, authoredFps, consolidate, includeLod])

  const plan = useMemo(() => (config ? planMixedFamilyDelivery(config, new Set(['base'])) : null), [config])

  const downloadConfig = () => {
    if (!config) return
    const payload = { ...config, sources: { base: 'base.lowpoly' } }
    const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = documentRefCreateAnchor(url)
    a.click()
    URL.revokeObjectURL(url)
    onStatus?.(`mixed-family config downloaded; publish with: node scripts/stage-model/main.mjs --mixed mixed-family.json --out <dir>`)
  }

  return (
    <div role="dialog" aria-label="Publish mixed family" style={{ display: 'grid', gap: 8, padding: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <strong>Publish mixed family (V2)</strong>
        <button type="button" onClick={onClose} aria-label="Close family delivery panel">✕</button>
      </div>
      {!document && <p>No open document. Open a project to preview a mixed-family plan.</p>}
      {document && plan && (
        <>
          <label>
            Family ID{' '}
            <input aria-label="Family ID" value={familyId} onChange={(e) => setFamilyId(e.target.value)} />
          </label>
          <label>
            <input type="checkbox" checked={consolidate} onChange={(e) => setConsolidate(e.target.checked)} />{' '}
            Consolidate rigid geometry (O1 opt-in)
          </label>
          <label>
            <input type="checkbox" checked={includeLod} onChange={(e) => setIncludeLod(e.target.checked)} />{' '}
            Show LOD entry (qualified-only; excluded until measured)
          </label>
          <ul aria-label="Mixed family plan">
            {plan.artifacts.map((a) => (
              <li key={a.destination}>{a.destination} ({a.role}/{a.profile ?? 'n/a'})</li>
            ))}
            {plan.sources.map((s) => <li key={s.destination}>{s.destination} (source)</li>)}
            {plan.excluded.map((e) => <li key={e.id}>excluded: {e.id} — {e.reason}</li>)}
          </ul>
          {mixedClipRates && (
            <p role="note">
              Mixed clip rates: the mixed-family config uses one fps ({authoredFps}); per-clip rates are not represented.
            </p>
          )}
          {plan.issues.map((i) => <p key={`${i.code}-${i.message}`} role="alert">{i.message}</p>)}
          {plan.ok && <p>Plan valid. Engine/importer verification runs in the CLI Godot fixture; this panel never claims verified.</p>}
          <p>
            Publish command:{' '}
            <code>node scripts/stage-model/main.mjs --mixed mixed-family.json --out &lt;dir&gt; --require-verified</code>
          </p>
          <button type="button" onClick={downloadConfig} disabled={!plan.ok}>
            Download CLI config (browser cannot write package dirs)
          </button>
        </>
      )}
    </div>
  )
}

function documentRefCreateAnchor(href: string): HTMLAnchorElement {
  const a = document.createElement('a')
  a.href = href
  a.download = 'mixed-family.json'
  return a
}
