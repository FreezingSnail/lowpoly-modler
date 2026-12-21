import { useState } from 'react'
import type { AnimationClip } from '../editor/animationTypes'
import type { ProjectDocument, Vec3 } from '../editor/document'
import { planChainBake } from '../editor/chainBake'

export type ChainPreview = ReturnType<typeof planChainBake>
const v = (x: number, y: number, z: number): Vec3 => ({ x, y, z })
const listNodes = (doc: ProjectDocument) => [...doc.groups, ...doc.parts]
export interface TwoBoneTargetPreviewProps {
  document: ProjectDocument
  clip: AnimationClip | null
  frame: number
  selectedNodeId: string | null
  revision: number
  disabled: boolean
  preview: ChainPreview | null
  onPreview: (plan: ChainPreview | null) => void
  onCommit: (plan: ChainPreview) => void
}

/** Chain and offset controls resolve actual nodes and remain read-only until Commit. */
export default function TwoBoneTargetPreview({ document, clip, frame, selectedNodeId, revision, disabled, preview, onPreview, onCommit }: TwoBoneTargetPreviewProps) {
  const nodes = listNodes(document)
  const initial = selectedNodeId ?? nodes[0]?.id ?? ''
  const [rootId, setRootId] = useState(initial)
  const [jointId, setJointId] = useState(nodes.find((n) => n.parentGroupId === initial)?.id ?? nodes[1]?.id ?? '')
  const [tipId, setTipId] = useState(nodes.find((n) => n.parentGroupId === jointId)?.id ?? nodes[2]?.id ?? '')
  const [target, setTarget] = useState<Vec3>(v(1, 1, 0))
  const [pole, setPole] = useState<Vec3>(v(0, 1, 0))
  const [startFrame, setStartFrame] = useState(frame)
  const [endFrame, setEndFrame] = useState(frame)
  const [localPoint, setLocalPoint] = useState<Vec3>(v(0, 0, 0))
  const [localAxis, setLocalAxis] = useState<Vec3>(v(1, 0, 0))
  const [desiredAxis, setDesiredAxis] = useState<Vec3>(v(1, 0, 0))
  const [useAxis, setUseAxis] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [plant, setPlant] = useState(false)
  const option = (value: string, setter: (v: string) => void, label: string) => <label>{label}<select value={value} onChange={(event) => setter(event.target.value)}>{nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}</select></label>
  const vector = (label: string, value: Vec3, setter: (v: Vec3) => void) => <fieldset className="rig-target-vector"><legend>{label}</legend>{(['x', 'y', 'z'] as const).map((axis) => <label key={axis}>{axis}<input aria-label={`${label} ${axis}`} type="number" step="0.1" value={value[axis]} onChange={(event) => setter({ ...value, [axis]: Number(event.target.value) })} /></label>)}</fieldset>
  const compute = () => {
    if (!clip) return
    setError(null)
    try {
      onPreview(planChainBake(document, revision, {
        clipId: clip.id, rootId, jointId, tipId, startFrame, endFrame,
        target: plant ? null : target, pole, offset: localPoint,
        ...(useAxis && { aim: { axis: localAxis, direction: desiredAxis } }),
      }))
    } catch (caught) {
      onPreview(null)
      setError(caught instanceof Error ? caught.message : 'Could not preview targets')
    }
  }
  return <details className="rig-target-preview" data-rig-target-preview=""
    onChange={() => { onPreview(null); setError(null) }}
    onToggle={(event) => { if (!event.currentTarget.open) onPreview(null) }}>
    <summary>IK and target constraints</summary>
    <button onClick={() => { setStartFrame(frame); setEndFrame(frame); onPreview(null) }}>Use playhead ({frame})</button>
    <label>Start frame<input type="number" min="0" value={startFrame} onChange={(event) => setStartFrame(Number(event.target.value))} /></label>
    <label>End frame<input type="number" min="0" value={endFrame} onChange={(event) => setEndFrame(Number(event.target.value))} /></label>
    {option(rootId, setRootId, 'Root')}{option(jointId, setJointId, 'Joint')}{option(tipId, setTipId, 'Tip / attached node')}
    <label><input type="checkbox" checked={plant} onChange={(e) => setPlant(e.target.checked)} /> Hold start point over range</label>
    {!plant && vector('World target', target, setTarget)}
    {vector('Bend toward world point', pole, setPole)}
    {vector('Local offset from tip pivot', localPoint, setLocalPoint)}
    <label><input type="checkbox" checked={useAxis} onChange={(e) => setUseAxis(e.target.checked)} /> Constrain local axis</label>
    {useAxis && <>{vector('Local axis', localAxis, setLocalAxis)}{vector('World direction', desiredAxis, setDesiredAxis)}</>}
    <div className="rig-actions">
      <button onClick={compute} disabled={!clip || disabled}>Preview range</button>
      <button onClick={() => preview && onCommit(preview)} disabled={!preview || disabled}>Commit keys</button>
      <button onClick={() => onPreview(null)} disabled={!preview}>Cancel</button>
    </div>
    {preview && <output role="status">{preview.keys.length} keys on {preview.affectedNodeIds.join(', ')} · {preview.replacedKeyCount} replacements · maximum error {preview.pointError.toFixed(5)} m / {preview.angleError.toFixed(3)}°</output>}
    {error && <p role="alert">{error}</p>}
  </details>
}
