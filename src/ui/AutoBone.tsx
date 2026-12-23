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
  const [count,setCount] = useState(Math.min(12,fit.units.length))
  const [reverse,setReverse] = useState(false)
  const [axis,setAxis] = useState<BoneAxis>(fit.axis)
  const points = straightChain(fit,count,reverse,axis)
  const chain = bonePlan(fit,points)
  return <>
    {fit.units.length === 1 && <p>One piece moves as a rigid body. Split it into parts to bend it.</p>}
    <label>Direction <select value={axis} onChange={e => setAxis(e.target.value as BoneAxis)}>
      {axes.map(a => <option key={a} disabled={fit.bounds.size[a]<1e-6}>{a}</option>)}
    </select></label>
    <label>Segments <input type="number" min={1} max={32} disabled={fit.units.length===1}
      value={count} onChange={e => setCount(Math.min(32,Math.max(1,Math.round(Number(e.target.value)))))} /></label>
    <button type="button" aria-pressed={reverse} onClick={() => setReverse(!reverse)}>Reverse</button>
    <ol>{chain.map(b => <li key={b.id}>{b.name} · {b.members.map(id => fit.units.find(u=>u.id===id)?.name).join(', ') || 'Empty'}</li>)}</ol>
    <button type="button" onClick={() => apply(chain)}>Apply rig</button>
  </>
}
