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
  inspectAsync?: LiveEditorApi['inspectDetailsAsync']
  renderSheet?: LiveEditorApi['renderScene']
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

export default function GeometryReview({ parts, clip, selected, inspect, inspectAsync, renderSheet, jump, disabled }: Props) {
  const [result, setResult] = useState<MotionAnalysisInspectionResult>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef<number | undefined>(undefined)
  const operation = useRef<AbortController | undefined>(undefined)
  const [sheet, setSheet] = useState<{ image: string; caption: string }>()
  function cancel() {
    operation.current?.abort()
    setSheet(undefined)
    window.clearTimeout(pending.current)
    setBusy(false)
    setMessage('')
    setResult(undefined)
  }
  useEffect(() => () => {
    window.clearTimeout(pending.current)
    operation.current?.abort()
  }, [])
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
      {inspectAsync && <button type="button" disabled={busy || disabled} onClick={async event => {
        cancel()
        const fields = new FormData(event.currentTarget.form!)
        const targetIds = selected.length >= 2 ? [...selected] : parts.map(part => part.id)
        if (targetIds.length < 2 || targetIds.length > 16) {
          setMessage('Select 2 to 16 parts to scan together.')
          return
        }
        const { signal } = operation.current = new AbortController()
        setBusy(true)
        try {
          const scan = await inspectAsync({ kind: 'motion-analysis', clipId: clip.id, targetIds, autoPairs: true,
            frameRange: { start: Number(fields.get('start')), end: Number(fields.get('end')), step: 1 },
          }, { signal })
          if (!signal.aborted && scan.kind === 'motion-analysis') setResult(scan)
        } catch (error) {
          if (!signal.aborted) setMessage(error instanceof Error ? error.message : 'Review failed.')
        } finally { if (!signal.aborted) setBusy(false) }
      }}>Scan pairs</button>}
      {(busy || result) && <button type="button" onClick={cancel}>{busy ? 'Cancel' : 'Clear'}</button>}
    </form>
    <div role="status">{message}
      {result?.automatic && <>
        <p>{result.automatic.sampledFrameCount} frames scanned · {result.automatic.pairs.filter(p => p.sheet).length} intersecting pairs
          {result.automatic.partial && ' · incomplete coverage'}</p>
        {result.automatic.pairs.map(({ partIds, worstFrame, sheet: request }) => {
          if (!request || worstFrame === null) return null
          const label = partIds.join(' / ')
          return <div key={JSON.stringify(partIds)}>
            <button disabled={busy || disabled} onClick={() => jump(partIds, worstFrame)}>{label} · frame {worstFrame}</button>
            {renderSheet && <button disabled={busy || disabled} onClick={async () => {
              const { signal } = operation.current = new AbortController()
              setSheet(undefined)
              setMessage('')
              setBusy(true)
              try {
                const rendered = await renderSheet(request, { signal })
                if (signal.aborted) return
                if (!rendered.ok) setMessage(rendered.message)
                else setSheet({ image: 'data:image/png;base64,' + rendered.png, caption: label + ' · frames ' + request.frames.join(', ') })
              } catch (error) {
                if (!signal.aborted) setMessage(error instanceof Error ? error.message : 'Sheet failed.')
              } finally { if (!signal.aborted) setBusy(false) }
            }}>View sheet</button>}
          </div>
        })}
        {sheet && <figure><img style={{ maxWidth: '100%' }} src={sheet.image} alt={sheet.caption} /><figcaption>{sheet.caption}</figcaption></figure>}
        <p>Surface crossings at integer frames only. Enclosed volumes are untested.</p>
      </>}
      {result && !result.automatic && <>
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
