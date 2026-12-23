import { useState, useMemo } from 'react'
import { axes, bodyFit, bonePlan, straightChain, type BoneAxis } from '../editor/autoBone'
import type { ProjectDocument } from '../editor/document'
import type { CatalogJointDefinition } from '../editor/propCatalogRigs'

interface Props {
  doc: ProjectDocument
  ids: string[]
  blocked: string | null
  apply: (plan: CatalogJointDefinition[]) => void
}

export default function AutoBone(props: Props) {
  const {doc,ids,blocked} = props
  const fit = useMemo(() => {
    try { return bodyFit(doc, ids) }
    catch (error) { return String(error) }
  },[doc,ids])
  const [editing,setEditing] = useState(false)
  if (!editing) return <button type="button" onClick={() => setEditing(true)}>Auto Bone</button>
  return <fieldset>
    <legend>Auto Bone</legend>
    {blocked || typeof fit === 'string' ? <p role="status">{blocked ?? String(fit)}</p> :
      <Chain {...props} fit={fit} />}
    <button type="button" onClick={() => setEditing(false)}>Cancel</button>
  </fieldset>
}

function Chain({fit,apply}: Props & {fit: ReturnType<typeof bodyFit>}) {
  const [layout,setLayout] = useState(false)
  const [count,setCount] = useState(Math.min(12,fit.units.length))
  const [reverse,setReverse] = useState(false)
  const [axis,setAxis] = useState<BoneAxis>(fit.axis)
  const [owners,setOwners] = useState(new Map<string,string>())
  const points = straightChain(fit,count,reverse,axis)
  const chain = bonePlan(fit,points)
  if (layout) for (const bone of chain) bone.members = []
  for (const [id,owner] of owners) {
    for (const b of chain) b.members = b.members.filter(member => member !== id)
    const bone = chain.find(b => b.id === owner)
    if (bone) bone.members = [...bone.members,id]
  }
  return <>
    {fit.units.length === 1 && <>
      <p>A continuous mesh has no skin weights. It cannot bend with these bones.</p>
      <label>Single piece
        <select value={layout ? 'layout' : 'rigid'} onChange={e => {
          setLayout(e.target.value === 'layout')
          setCount(e.target.value === 'layout' ? 4 : 1)
        }}>
          <option value="rigid">Move as one</option>
          <option value="layout">Create bones only</option>
        </select>
      </label>
      {layout && <p>The mesh stays in place. Attach separate parts to these pivots in Rig.</p>}
    </>}
    <label>Direction <select value={axis} onChange={e => { setOwners(new Map()); setAxis(e.target.value as BoneAxis) }}>
      {axes.map(a => <option key={a} disabled={fit.bounds.size[a]<1e-6}>{a}</option>)}
    </select></label>
    <label>Segments <input type="number" min={1} max={32} disabled={!layout && fit.units.length===1}
      value={count} onChange={e => { setOwners(new Map()); setCount(Math.min(32,Math.max(1,Math.round(Number(e.target.value))))) }} /></label>
    <button type="button" aria-pressed={reverse} onClick={() => { setReverse(!reverse); setOwners(new Map()) }}>Reverse</button>
    <ol>{chain.map(b => <li key={b.id}>{b.name} · {b.members.map(id => fit.units.find(u=>u.id===id)?.name).join(', ') || 'Empty'}</li>)}</ol>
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
    <button type="button" disabled={!layout && !chain.some(b => b.members.length)} onClick={() => apply(chain)}>Apply rig</button>
  </>
}
