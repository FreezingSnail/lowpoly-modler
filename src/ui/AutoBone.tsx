import { useState, useMemo, useEffect, useLayoutEffect } from 'react'
import { axes, resizePins, testBend, curvedChain, bodyFit, bonePlan, straightChain, type BoneAxis } from '../editor/autoBone'
import {
  applyChainPreset, browserChainPresetStorage, captureChainPreset, loadChainPresets,
  mirrorChainDraft, reassignMirroredDraft, saveChainPreset, type MirrorChainDraft,
} from '../editor/chainPreset'
import type { ProjectDocument } from '../editor/document'
import type { CatalogJointDefinition } from '../editor/propCatalogRigs'

import { BonePins } from './BonePins'
import type { ViewportHandle } from '../viewport/Viewport'
import type { Vec3 } from '../editor/document'

interface Props {
  preview: (doc:ProjectDocument|null)=>void
  viewport: ViewportHandle | null
  doc: ProjectDocument
  ids: string[]
  assembly?: string | null
  blocked: string | null
  apply: (plan: CatalogJointDefinition[]) => void
  /** Commit source + mirrored chains as ONE undo step (single session edit). */
  applyBoth?: (source: CatalogJointDefinition[], mirror: CatalogJointDefinition[]) => void
}

export default function AutoBone(props: Props) {
  const {doc,ids,blocked,assembly} = props
  const [editing,setEditing] = useState(false)
  const [expanded,setExpanded] = useState(false)
  const members = useMemo(()=>assembly && expanded
    ? doc.parts.filter(p=>p.parentGroupId===assembly).map(p=>p.id) : ids,[assembly,expanded,doc,ids])
  const fit = useMemo(() => {
    if (!editing || blocked) return ''
    if (assembly && !expanded) return 'Expand this group to fit a chain to its parts.'
    try { return bodyFit(doc, members) }
    catch (error) { return error instanceof Error ? error.message : String(error) }
  },[doc,members,assembly,expanded,editing,blocked])
  useEffect(() => {
    if (!editing) return
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); setEditing(false) }
    }
    window.addEventListener('keydown',escape,true)
    return () => window.removeEventListener('keydown',escape,true)
  },[editing])
  if (!editing) return <button type="button" onClick={() => setEditing(true)}>Auto Bone</button>
  return <fieldset className="auto-bone">
    <legend>Auto Bone</legend>
    {assembly && !expanded && <button type="button" onClick={()=>setExpanded(true)}>Use assembly parts</button>}
    {blocked || typeof fit === 'string' ? <p role="status">{blocked ?? String(fit)}</p> :
      <Chain {...props} fit={fit} />}
    <button type="button" onClick={() => setEditing(false)}>Cancel</button>
  </fieldset>
}

function Chain({fit,apply,applyBoth,viewport,doc,preview}: Props & {fit: ReturnType<typeof bodyFit>}) {
  const [pinWarning,setPinWarning] = useState(false)
  const [bend,setBend] = useState<string | null>(null)
  const [layout,setLayout] = useState(false)
  const [count,setCount] = useState(Math.min(12,fit.units.length))
  const [reverse,setReverse] = useState(false)
  const [axis,setAxis] = useState<BoneAxis>(fit.axis)
  const [owners,setOwners] = useState(new Map<string,string>())
  const [pins,setPins] = useState(new Map<number,Vec3>())
  const [constraint,setConstraint] = useState<BoneAxis | ''>('')
  const [curve,setCurve] = useState(false)
  const [presetName,setPresetName] = useState('')
  const [presets,setPresets] = useState(()=>loadChainPresets(browserChainPresetStorage()))
  const [presetMsg,setPresetMsg] = useState('')
  const [mirrorAxis,setMirrorAxis] = useState<BoneAxis>('x')
  const [mirrorAt,setMirrorAt] = useState(String(fit.bounds.center.x))
  const [mirrorDraft,setMirrorDraft] = useState<MirrorChainDraft | null>(null)
  const fitted = useMemo(()=>curvedChain(fit,count,axis),[fit,count,axis])
  const path = curve ? fitted.points : straightChain(fit,count,false,axis)
  const points = (reverse ? [...path].reverse() : path).map((p,i)=>pins.get(i) ?? p)
  function pin(i:number,point:Vec3) {
    setPins(new Map(pins).set(i, constraint ? {...points[i],[constraint]:point[constraint]} : point))
  }
  const invalid = points.some((p,i)=> i>0 && Math.hypot(...axes.map(a=>p[a]-points[i-1][a])) < 1e-6)

  const chain = bonePlan(fit,points)
  if (layout) for (const bone of chain) bone.members = []
  for (const [id,owner] of owners) {
    for (const b of chain) b.members = b.members.filter(member => member !== id)
    const bone = chain.find(b => b.id === owner)
    if (bone) bone.members = [...bone.members,id]
  }
  useLayoutEffect(()=>{
    preview(null)
    setBend(null)
    return ()=>preview(null)
  },[preview,pins,count,reverse,curve,axis,owners,layout,doc])
  return <>
    {!bend && <BonePins viewport={viewport} points={points} pin={pin} />}
    <details><summary>Adjust joints ({pins.size} pinned)</summary>
      <label>Drag along <select value={constraint} onChange={e=>setConstraint(e.target.value as BoneAxis | '')}>
        <option value="">View plane</option>{axes.map(a=><option key={a}>{a}</option>)}
      </select></label>
      {points.map((p,i)=><fieldset key={i}><legend>Joint {i+1}</legend>
        {axes.map(a=><label key={a}>{a}<input type="number" step="0.01" value={p[a]}
          onChange={e=>{if(Number.isFinite(e.target.valueAsNumber))setPins(new Map(pins).set(i,{...p,[a]:e.target.valueAsNumber}))}}/></label>)}
      </fieldset>)}
      <button type="button" onClick={()=>setPins(new Map())}>Clear pins</button>
    </details>
    {pinWarning && pins.size > 0 && <p role="status">Clear interior pins before reducing the segment count.</p>}
    {invalid && <p role="alert">Separate overlapping joints.</p>}
    {fit.units.length === 1 && <>
      <p>A continuous mesh has no skin weights. It cannot bend with these bones.</p>
      <label>Single piece
        <select value={layout ? 'layout' : 'rigid'} onChange={e => {
          setLayout(e.target.value === 'layout')
          setPins(new Map()); setCount(e.target.value === 'layout' ? 4 : 1)
        }}>
          <option value="rigid">Move as one</option>
          <option value="layout">Create bones only</option>
        </select>
      </label>
      {layout && <p>The mesh stays in place. Attach separate parts to these pivots in Rig.</p>}
    </>}
    {fit.units.length > 1 && <label><input type="checkbox" checked={curve}
      onChange={e=>setCurve(e.target.checked)}/>Follow curve</label>}
    {curve && fitted.uncertain && <p role="status">Check for gaps or separate limbs. Adjust joints or select a single branch.</p>}
    <label>Direction <select value={axis} onChange={e => { setOwners(new Map()); setAxis(e.target.value as BoneAxis) }}>
      {axes.map(a => <option key={a} disabled={fit.bounds.size[a]<1e-6}>{a}</option>)}
    </select></label>
    <label>Segments <input type="number" min={1} max={32} disabled={!layout && fit.units.length===1}
      value={count} onChange={e => { const n=Math.min(32,Math.max(1,Math.round(Number(e.target.value))))
        const next=resizePins(pins,count,n)
        setPinWarning(!next)
        if (!next) return
        setPins(next); setOwners(new Map()); setCount(n) }} /></label>
    <button type="button" aria-pressed={reverse} onClick={() => { setPins(new Map([...pins].map(([i,p])=>[count-i,p]))); setReverse(!reverse); setOwners(new Map()) }}>Reverse</button>
    <ol>{chain.map(b => <li key={b.id}><strong>{b.name}</strong> {!layout && <button type="button" disabled={invalid}
      onClick={()=>{
        try {
          preview(testBend(doc,chain,Number(b.id)-1,axis))
          setBend(b.name+' moves '+chain.slice(Number(b.id)-1).flatMap(bone=>bone.members).length+' parts')
        } catch(error) { preview(null); setBend(String(error)) }
      }}>Test bend</button>} · {b.members.map(id => fit.units.find(u=>u.id===id)?.name).join(', ') || 'Empty'}</li>)}</ol>
    {fit.units.length > 1 && <details>
      <summary>Assign parts</summary>
      <p>Changing count, direction or order resets assignments.</p>
      {fit.units.map(unit => <label key={unit.id}>{unit.name}
        <select value={chain.find(b => b.members.includes(unit.id))?.id ?? ''}
          onChange={e => setOwners(new Map(owners).set(unit.id,e.target.value))}>
          <option value="">Leave outside rig</option>
          {chain.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>
      </label>)}
      <button type="button" onClick={() => setOwners(new Map())}>Reset assignments</button>
    </details>}
    <details>
      <summary>Chain preset &amp; mirror (trial)</summary>
      <p>One chain at a time. A preset stores count, axis, curve, landmarks and assignment roles from this fit; applying refits it to the current selection. Mirror previews a reflected chain for existing parts on the other side — it never recognizes a whole body or skins a mesh.</p>
      <label>Preset name <input value={presetName} onChange={e=>setPresetName(e.target.value)} placeholder="e.g. tail-4" /></label>
      <button type="button" onClick={() => {
        try {
          const preset = captureChainPreset({ name: presetName || 'Chain preset', fit, points, chain, axis, curve })
          const saved = saveChainPreset(browserChainPresetStorage(), preset)
          if (saved.error) setPresetMsg(saved.error); else { setPresets(saved.presets); setPresetMsg(`Saved preset ${preset.name}.${saved.evicted ? ` ${saved.evicted} oldest preset(s) evicted at the 32-preset limit.` : ''}`) }
        } catch (error) { setPresetMsg(String(error)) }
      }}>Save current chain as preset</button>
      {presets.map(preset => <span key={preset.name}>
        <button type="button" onClick={() => {
          let applied: ReturnType<typeof applyChainPreset>
          try { applied = applyChainPreset(doc, fit.units.map(u => u.id), preset) }
          catch (error) { setPresetMsg(`preset-invalid: ${String(error)}`); return }
          if (!applied.chain || applied.status === 'rejected' || !applied.points) {
            setPresetMsg(applied.reasons.join(' ') || 'Preset could not be applied.'); return
          }
          setCount(applied.count ?? preset.count); setAxis(applied.axis ?? preset.axis)
          setCurve(preset.curve); setReverse(false)
          setPins(new Map(applied.points.map((p,i) => [i,p])))
          const nextOwners = new Map<string,string>()
          for (const bone of applied.chain) for (const id of bone.members) nextOwners.set(id, bone.id)
          setOwners(nextOwners)
          setPresetMsg(`Applied ${preset.name} (${applied.status})${applied.reasons.length ? ' · ' + applied.reasons.join(' ') : ''}`)
        }}>Apply {preset.name}</button>
      </span>)}
      {presetMsg && <p role="status">{presetMsg}</p>}
      <label>Mirror plane
        <select value={mirrorAxis} onChange={e=>{ const a=e.target.value as BoneAxis; setMirrorAxis(a); setMirrorAt(String(fit.bounds.center[a])) }}>
          {axes.map(a=><option key={a}>{a}</option>)}
        </select>
        <input type="number" step="0.01" value={mirrorAt} aria-label="Mirror plane coordinate"
          onChange={e=>setMirrorAt(e.target.value)} />
      </label>
      <button type="button" onClick={() => {
        const sourceParent = doc.parts.find(p=>p.id===fit.units[0]?.id)?.parentGroupId
        const candidates = doc.parts.filter(p => !fit.units.some(u=>u.id===p.id)
          && p.parentGroupId === sourceParent
          && !doc.clips.some(c=>c.tracks.some(t=>t.nodeId===p.id && t.keys.length))).map(p=>p.id)
        setMirrorDraft(mirrorChainDraft({
          doc, sourceChain: chain, sourcePoints: points,
          plane: { axis: mirrorAxis, at: mirrorAt.trim() === '' ? NaN : Number(mirrorAt) }, candidateIds: candidates,
        }))
      }}>Preview mirrored chain</button>
      {mirrorDraft && <>
        <p role={mirrorDraft.status === 'rejected' ? 'alert' : 'status'}>
          Mirror draft: {mirrorDraft.status}{mirrorDraft.reasons.length ? ' · ' + mirrorDraft.reasons.join(' ') : ''}
        </p>
        <ol>{(mirrorDraft.chain ?? []).map((bone) => <li key={bone.id}><strong>{bone.name}</strong> · {bone.members.join(', ') || 'Empty'}</li>)}</ol>
        {mirrorDraft.chain && mirrorDraft.targetUnitIds.map(id =>
          <label key={id}>{doc.parts.find(p=>p.id===id)?.name ?? id}
            <select value={mirrorDraft.chain!.findIndex(b=>b.members.includes(id)) >= 0 ? String(mirrorDraft.chain!.findIndex(b=>b.members.includes(id))) : ""}
              onChange={e=>{ const i=Number(e.target.value); if (i>=0) setMirrorDraft(reassignMirroredDraft(mirrorDraft, id, i)) }}>
              <option value="" disabled>Choose bone…</option>
              {mirrorDraft.chain!.map((b,i)=><option key={b.id} value={i}>{b.name}</option>)}
            </select>
          </label>)}
        {applyBoth && <button type="button" disabled={mirrorDraft.status === 'rejected' || !mirrorDraft.chain}
          onClick={() => { if (mirrorDraft.chain) applyBoth(chain, mirrorDraft.chain) }}>Apply both chains (one undo)</button>}
        <button type="button" disabled={mirrorDraft.status === 'rejected' || !mirrorDraft.chain}
          onClick={() => { if (mirrorDraft.chain) { apply(mirrorDraft.chain); setMirrorDraft(null) } }}>Apply mirrored chain only</button>
        <p>Applying one side closes this editor and discards the other draft; Apply both commits source and mirror as one undo step.</p>
        <button type="button" onClick={() => setMirrorDraft(null)}>Reject mirror side</button>
      </>}
    </details>
    {bend && <p role="status">{bend} · Apply uses the rest pose.
      <button type="button" onClick={()=>{preview(null);setBend(null)}}>Reset test</button>
    </p>}
    <button type="button" disabled={invalid || (!layout && !chain.some(b => b.members.length))} onClick={() => apply(chain)}>Apply rig</button>
  </>
}
