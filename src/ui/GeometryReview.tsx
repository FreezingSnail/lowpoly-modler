import { useEffect, useRef, useState } from 'react'
import type { AnimationClip } from '../editor/animationTypes'
import type { PartRecord } from '../editor/document'
import type { LiveEditorApi } from '../scripting/liveEditorApi'
import type { MotionAnalysisInspectionResult } from '../scripting/editDsl'

type Pair = [string, string]
interface Props {
  parts: readonly PartRecord[]
  clip: AnimationClip
  selected: readonly string[]
  inspect: LiveEditorApi['inspectDetails']
  jump: (ids: Pair, frame: number) => void
  disabled: boolean
}

export function geometryFindings(result: MotionAnalysisInspectionResult) {
  const pair = result.pairs[0]
  return [
    { label: 'First surface intersection', frame: pair?.surfaceIntersection?.frame },
    { label: 'Below clearance', frame: pair?.clearanceViolation?.frame },
    { label: 'Bounds overlap only a candidate', frame: pair?.penetration?.frame },
    { label: 'Minimum gap', frame: pair?.worstFrame },
  ].flatMap(({ label, frame }) => frame == null ? [] : [{ label, frame }])
}

export default function GeometryReview({ parts, clip, selected, inspect, jump, disabled }: Props) {
  const [result, setResult] = useState<MotionAnalysisInspectionResult>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef<number | undefined>(undefined)
  function cancel() {
    window.clearTimeout(pending.current)
    setBusy(false)
    setMessage('')
    setResult(undefined)
  }
  useEffect(() => () => window.clearTimeout(pending.current), [])
  useEffect(() => { if (disabled) cancel() }, [disabled])
  const pair = result?.pairs[0]
  return <details className="timeline-camera-cuts">
    <summary>Geometry review</summary>
    <form className="timeline-cut-track" onChange={cancel} onSubmit={(event) => {
      event.preventDefault()
      cancel()
      const fields = new FormData(event.currentTarget)
      const ids = [String(fields.get('first')), String(fields.get('second'))]
      const start = Number(fields.get('start')), end = Number(fields.get('end'))
      if (ids[0] === ids[1] || start > end) {
        setMessage('Choose two different parts and an ordered frame range.')
        return
      }
      setBusy(true)
      pending.current = window.setTimeout(() => {
        try {
          const scan = inspect({
            kind: 'motion-analysis', clipId: clip.id, targetIds: ids,
            pairs: [{ partIds: ids, clearance: Number(fields.get('gap')) }],
            frameRange: { start, end, step: 1 },
          })
          if (scan.kind === 'motion-analysis') setResult(scan)
        } catch (error) {
          setMessage(error instanceof Error ? error.message : 'Unable to measure selection.')
        } finally { setBusy(false) }
      }, 0)
    }}>
      {['first', 'second'].map((name, i) => <label key={name}>{i ? 'Part B' : 'Part A'}
        <select name={name} required defaultValue={selected[i] ?? parts[i]?.id}>
          {parts.map((part) => <option key={part.id} value={part.id}>{part.name} · {part.id}</option>)}
        </select>
      </label>)}
      {['start', 'end'].map((name, i) => <label key={name}>{i ? 'End' : 'Start'}
        <input name={name} type="number" required min={0} max={clip.endFrame} defaultValue={i ? clip.endFrame : 0} />
      </label>)}
      <label>Clearance (m)<input name="gap" type="number" min={0} step="any" required defaultValue={0} /></label>
      <button disabled={busy || disabled || parts.length < 2}>Check frames</button>
      {(busy || result) && <button type="button" onClick={cancel}>{busy ? 'Cancel' : 'Clear'}</button>}
    </form>
    <div role="status">{message}
      {result && <>
        <p>{pair?.measuredFrameCount ?? 0} of {result.requestedFrameCount} frames measured
          {result.status === 'partial' || !pair?.measured ? ' · incomplete coverage' : ''}
          {pair?.minGapM != null && ` · minimum gap ${pair.minGapM.toPrecision(4)} m`}</p>
        {pair && geometryFindings(result).map(({ label, frame }) =>
          <button key={label} onClick={() => jump(pair.partIds, frame)}>{label} · {frame}</button>)}
        <p>Integer samples only. Enclosed volumes and motion between frames are untested.</p>
      </>}
    </div>
  </details>
}
