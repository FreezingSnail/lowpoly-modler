import { useEffect, useMemo, useState, type KeyboardEvent, type ReactElement } from 'react'
import { evaluateLoopClosure, resolveClipTracks } from '../editor/animationPose'
import type { ProjectDocument } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'

export interface AnimationTimelineRepeatProps {
  readonly document: ProjectDocument
  readonly source: AnimationClip
  readonly selectedNodeIds: readonly string[]
  readonly playing: boolean
  readonly onApply: (sourceClipId: string, targetName: string, cycles: number, nodeIds: readonly string[]) => string | null
}

function parentTrackIds(document: ProjectDocument, clip: AnimationClip, selected: ReadonlySet<string>): string[] {
  const groupById = new Map(document.groups.map(group => [group.id, group]))
  const animated = new Set(clip.tracks.map(track => track.nodeId))
  const parents = new Set<string>()
  for (const nodeId of selected) {
    const part = document.parts.find(candidate => candidate.id === nodeId)
    let parentId = part?.parentGroupId ?? groupById.get(nodeId)?.parentGroupId
    while (parentId) {
      if (animated.has(parentId) && !selected.has(parentId)) parents.add(parentId)
      parentId = groupById.get(parentId)?.parentGroupId
    }
  }
  return [...parents].sort()
}

export default function AnimationTimelineRepeat({ document, source, selectedNodeIds, playing, onApply }: AnimationTimelineRepeatProps): ReactElement {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState(`${source.name} Repeat`)
  const [cycles, setCycles] = useState('4')
  const [nodeIds, setNodeIds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const selectionKey = selectedNodeIds.join('\u0000')
  useEffect(() => {
    setOpen(false)
    setName(`${source.name} Repeat`)
    setNodeIds(source.tracks.map(track => track.nodeId).filter(id => selectedNodeIds.includes(id)))
    setError(null)
  }, [document, source, selectionKey])
  const parents = useMemo(() => parentTrackIds(document, source, new Set(nodeIds)), [document, source, nodeIds])
  const cycleCount = Number(cycles)
  const targetEnd = source.endFrame * cycleCount
  const resolved = useMemo(() => open ? new Map(resolveClipTracks(document, source).map(track => [track.nodeId, track])) : new Map(), [open, document, source])
  const generated = nodeIds.reduce((sum, id) => sum + cycleCount * ((resolved.get(id)?.keys.length ?? 0) - 1) + 1, 0)
  const closureIssues = open ? nodeIds.filter(id => {
    const track = source.tracks.find(item => item.nodeId === id)
    return !source.loop || !track || !evaluateLoopClosure(document, { ...source, tracks: [track], cameraTracks: undefined, cameraCuts: undefined, markers: undefined, textureKeys: undefined }).closed
  }) : []
  const ready = !playing && source.loop && name.trim().length > 0 && Number.isSafeInteger(cycleCount) && cycleCount >= 2 && cycleCount <= 32 && Number.isSafeInteger(targetEnd) && nodeIds.length > 0 && nodeIds.length <= 32 && generated <= 8192 && nodeIds.every(id => cycleCount * ((resolved.get(id)?.keys.length ?? 0) - 1) + 1 <= 2048) && closureIssues.length === 0
  const toggleNode = (id: string): void => {
    setNodeIds(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id])
    setError(null)
  }
  const apply = (): void => {
    if (!ready || playing) return
    const message = onApply(source.id, name.trim(), cycleCount, nodeIds)
    if (message) setError(message)
    else setOpen(false)
  }
  const cancel = (): void => { setOpen(false); setError(null) }
  const handleDraftKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') { event.preventDefault(); cancel() }
    if (event.key === 'Enter') { event.preventDefault(); apply() }
  }
  return <section className="timeline-repeat" data-animation-repeat-panel="">
    {!open ? <button type="button" data-animation-repeat-open="" disabled={!source.loop || playing} onClick={() => setOpen(true)}>Repeat Tracks…</button> : <>
      <header><strong>Repeat tracks from {source.name}</strong><button type="button" data-animation-repeat-cancel="" onClick={cancel}>Cancel</button></header>
      <div className="timeline-repeat-fields">
        <label>New clip <input aria-label="Repeat destination clip name" data-animation-repeat-name="" value={name} onChange={event => setName(event.target.value)} onKeyDown={handleDraftKey} /></label>
        <label>Cycles <input aria-label="Repeat cycle count" data-animation-repeat-cycles="" type="number" min={2} max={32} step={1} value={cycles} onChange={event => setCycles(event.target.value)} onKeyDown={handleDraftKey} /></label>
      </div>
      {!source.loop && <p role="alert">The source clip must loop.</p>}
      {playing && <p role="status">Pause playback to repeat tracks.</p>}
      <div className="timeline-repeat-node-list" role="group" aria-label="Tracks to repeat">
        {source.tracks.map(track => <label key={track.nodeId}><input type="checkbox" checked={nodeIds.includes(track.nodeId)} onChange={() => toggleNode(track.nodeId)} />{track.nodeId} · {track.keys.length} keys</label>)}
      </div>
      {parents.length > 0 && <p data-animation-repeat-parent-warning="">Selected child motion is local. Animated parent tracks are excluded: {parents.join(', ')}. Include a parent track by selecting it above.</p>}
      <dl className="timeline-repeat-counts">
        <div><dt>Selected tracks</dt><dd>{nodeIds.length} / 32</dd></div>
        <div><dt>Omitted model tracks</dt><dd>{source.tracks.length - nodeIds.length}</dd></div>
        <div><dt>Generated pose keys</dt><dd>{Number.isSafeInteger(generated) ? generated : 'Unsafe range'} / 8,192</dd></div>
        <div><dt>Target duration</dt><dd>{Number.isSafeInteger(targetEnd) ? targetEnd : 'Unsafe range'} frames</dd></div>
        <div><dt>Omitted lanes</dt><dd>{source.cameraTracks?.length ?? 0} cameras · {source.cameraCuts?.length ?? 0} cuts · {source.markers?.length ?? 0} markers · {source.textureKeys?.length ?? 0} texture keys</dd></div>
      </dl>
      {closureIssues.length > 0 && <p role="alert">Open source seam: {closureIssues.join(', ')}. Close these tracks before repeating.</p>}
      {nodeIds.some(id => cycleCount * ((resolved.get(id)?.keys.length ?? 0) - 1) + 1 > 2048) && <p role="alert">A repeated track exceeds the 2,048 key limit.</p>}
      {generated > 8192 && <p role="alert">This selection exceeds the 8,192 generated key limit.</p>}
      {error && <p role="alert" data-animation-repeat-error="">{error}</p>}
      <button type="button" data-animation-repeat-apply="" disabled={!ready} onClick={apply}>Preview and Repeat</button>
    </>}
  </section>
}
