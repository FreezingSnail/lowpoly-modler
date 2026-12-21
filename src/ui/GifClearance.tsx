import { useEffect, useState } from 'react'
import type { ProjectDocument } from '../editor/document'
import type { GifExportPlan } from '../export/gifPlan'
import type { ShotSource } from '../export/shotResolution'
import { scanShotClearance, type ShotClearanceReport } from '../export/shotClearance'

interface Props {
  document: ProjectDocument
  hiddenPartIds?: ReadonlySet<string>
  plan: GifExportPlan
  source: ShotSource
  disabled: boolean
  jump: (value: string) => void
}

export function GifClearance({ document, hiddenPartIds, plan, source, disabled, jump }: Props) {
  const [subjects, setSubjects] = useState<string[]>([])
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<ShotClearanceReport | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    setResult(null)
    setError('')
    setRunning(false)
  }, [document, hiddenPartIds, plan, source, subjects])
  useEffect(() => {
    if (!running) return
    const { clip, schedule, width, height } = plan
    const scan = scanShotClearance({ document, hiddenPartIds, clip, schedule, width, height,
      source, subjectIds: subjects })
    let timer: number
    function advance() {
      try {
        const deadline = performance.now() + 8
        do {
          const step = scan.next()
          if (step.done) {
            setResult(step.value)
            setRunning(false)
            return
          }
        } while (performance.now() < deadline)
        timer = window.setTimeout(advance, 0)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Cannot check shot.')
        setRunning(false)
      }
    }
    timer = window.setTimeout(advance, 0)
    return () => window.clearTimeout(timer)
  }, [running, document, hiddenPartIds, plan, source, subjects])

  return <details className="turntable-presets" data-gif-clearance="">
    <summary>Subject clearance</summary>
    <p>Select the figure and any separate props. Exclude scenery. Checks geometry against the 5% inset, including transparent surfaces.</p>
    <select multiple size={4} value={subjects} aria-label="Shot subjects"
      disabled={disabled || running} style={{width: '100%'}}
      onChange={event => setSubjects(Array.from(event.target.selectedOptions, option => option.value))}>
      {document.groups.map(g => <option key={g.id} value={g.id}>Group · {g.name}</option>)}
      {document.parts.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
    <button type="button" disabled={disabled || !subjects.length}
      onClick={() => { setError(''); setResult(null); setRunning(!running) }}>
      {running ? 'Cancel check' : 'Check displayed frames'}
    </button>
    {error && <p role="alert">{error}</p>}
    {result && <div role="status">
      <p>{result.status} · {result.examined}/{result.scheduled} samples. {result.incompleteReasons.join(' ')}</p>
      {result.firstFailure && <button type="button" disabled={disabled}
        onClick={() => jump(String(result.firstFailure?.outputIndex))}>
        First {result.firstFailure.reason} · {result.firstFailure.nodeId} · frame {result.firstFailure.sourceFrame}
      </button>}
      {Object.entries(result.worst).map(([edge, item]) => item && <button key={edge}
        type="button" disabled={disabled} onClick={() => jump(String(item.outputIndex))}>
        {edge} {item.marginPx.toFixed(1)} px · {item.nodeId} · frame {item.sourceFrame}
      </button>)}
    </div>}
  </details>
}
