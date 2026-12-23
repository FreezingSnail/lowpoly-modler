import { useState, useMemo, useEffect, useLayoutEffect } from 'react'
import { axes, resizePins, testBend, curvedChain, bodyFit, bonePlan, straightChain, type BoneAxis } from '../editor/autoBone'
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

function Chain({fit,apply,viewport,doc,preview}: Props & {fit: ReturnType<typeof bodyFit>}) {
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
    {bend && <p role="status">{bend} · Apply uses the rest pose.
      <button type="button" onClick={()=>{preview(null);setBend(null)}}>Reset test</button>
    </p>}
    <button type="button" disabled={invalid || (!layout && !chain.some(b => b.members.length))} onClick={() => apply(chain)}>Apply rig</button>
  </>
}
