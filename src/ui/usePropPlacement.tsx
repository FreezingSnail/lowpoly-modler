import { useEffect, useMemo, useState, type RefObject } from 'react'
import type { ViewportHandle } from '../viewport/Viewport'
import { positionProp, type PlacementHit } from '../viewport/propPlacement'
import type { EditorSession } from '../editor/session'
import type { PropInsertPlan } from '../editor/propInsert'
import { applyPropSocketAttachToPlan, applyPropSocketAttachment, findPropSocketAttachments, propSocketPlacementNotes } from '../viewport/propPlacementSockets'
import { isShiftOrbitTarget } from '../viewport/cameraGesture'

interface Draft {
  plan: PropInsertPlan
  revision: number
  hit: PlacementHit | null
  degrees: number
  align: boolean
  excluded: Set<string>
  targetSocketId: string | null
}

export function usePropPlacement(session: EditorSession, enabled: boolean,
  viewport: RefObject<ViewportHandle | null>, commit: (plan: PropInsertPlan) => void,
  hidden: ReadonlySet<string>, locked: ReadonlySet<string> = new Set()) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const active = enabled && draft && draft.plan.base === session.committedDocument &&
    draft.revision === session.revision && !session.isEditing ? draft : null
  const placed = useMemo(() => active?.hit
    ? positionProp(active.plan, active.hit, active.degrees, active.align) : null, [active])
  const socketResult = useMemo(() => active ? findPropSocketAttachments(active.plan, locked) : null, [active, locked])
  const socketOptions = socketResult?.attachments ?? []
  const selectedSocketOption = active?.targetSocketId
    ? socketOptions.find(option => option.targetSocketId === active.targetSocketId) ?? null
    : null
  const attached = active && selectedSocketOption
    ? applyPropSocketAttachment(active.plan, selectedSocketOption)
    : null
  const preview = attached ?? placed
  // X10: Align above is one-time; Attach also parents under the target
  // socket group so the prop follows its later posing (one commit).
  const attachOption = useMemo(() => {
    if (!active || !selectedSocketOption) return null
    return applyPropSocketAttachToPlan(active.plan, {
      movingSocketId: selectedSocketOption.movingSocketId,
      targetSocketId: selectedSocketOption.targetSocketId,
    }, locked)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.plan, selectedSocketOption, locked])
  const socketNotes = active && socketResult
    ? propSocketPlacementNotes(
        socketResult,
        active.targetSocketId,
        selectedSocketOption && attachOption && !attachOption.ok
          ? attachOption.message
          : null,
      )
    : []
  const ghost = useMemo(() => preview && ({
    ...preview!.document,
    parts: preview!.document.parts.map((part, index) => index < preview!.base.parts.length ? part : ({
      ...part, mesh: {...part.mesh, faces: part.mesh.faces.map(face => ({
        ...face, materialId: null, baseColor: [60, 205, 246, 150] as const,
      }))},
    })),
  }), [preview])

  function start(plan: PropInsertPlan, pointer?: {x: number; y: number}) {
    const excluded = new Set([...hidden, ...plan.document.parts.slice(plan.base.parts.length).map(p => p.id)])
    const target = viewport.current?.getCameraState()?.target
    const hit = pointer ? viewport.current?.placementHit?.(pointer.x, pointer.y, excluded) ?? null :
      {point: {x:target?.x ?? 0, y:0, z:target?.z ?? 0}, normal:{x:0, y:1, z:0}}
    setDraft({plan, revision:session.revision, hit, degrees:0, align:false, excluded, targetSocketId:null})
  }
  const cancel = () => setDraft(null)
  function confirm() {
    if (preview) { cancel(); commit(preview) }
  }
  useEffect(() => {
    if (!active) { if (draft) cancel(); return }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancel()
      else if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) confirm()
      else return
      event.preventDefault()
      event.stopPropagation()
    }
    const point = (event: PointerEvent) => {
      if (!(event.target instanceof HTMLCanvasElement) || !event.target.closest('[data-workspace-stage]')) return
      if (isShiftOrbitTarget(event.composedPath(), event.shiftKey, event.button)) return
      if (event.buttons > 0 && event.type === 'pointermove') return
      if (event.type === 'pointerdown' && (event.button !== 0 || event.altKey)) return
      const hit = viewport.current?.placementHit?.(event.clientX, event.clientY, active.excluded) ?? null
      if (event.type === 'pointerdown') {
        event.stopPropagation()
        event.preventDefault()
        if (hit) { cancel(); commit(positionProp(active.plan, hit, active.degrees, active.align)) }
      } else setDraft({...active, hit})
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointermove', point, true)
    window.addEventListener('pointerdown', point, true)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointermove', point, true)
      window.removeEventListener('pointerdown', point, true)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', cancel)
    }
  })
  // X5 LOW-1: draft-active independent of `ghost` (ghost is null while the
  // pointer is off-surface / hit is null, but the draft + its capture-phase
  // Escape handler are still live) so the host Escape router can defer.
  const placementActive = active !== null
  return { start, ghost, placementActive, controls: active && <div className="prop-placement" role="group" aria-label="Place prop">
    <label>Rotate ° <input type="number" step={15} value={active.degrees}
      onChange={e => setDraft({...active, degrees:Number(e.target.value)})} /></label>
    <label><input type="checkbox" checked={active.align}
      onChange={e => setDraft({...active, align:e.target.checked})} /> Align to surface</label>
    {active.hit && (['x','y','z'] as const).map(axis => <label key={axis}>{axis.toUpperCase()}
      <input type="number" step={.1} value={Number(active.hit!.point[axis].toFixed(3))}
        onChange={e => setDraft({...active, hit:{...active.hit!, point:{...active.hit!.point, [axis]:Number(e.target.value)}}})} />
    </label>)}
    {socketOptions.length > 0 && <label>Attach point<select aria-label="Attach point" value={active.targetSocketId ?? ''}
      onChange={event => setDraft({...active, targetSocketId:event.target.value || null})}>
      <option value="">Choose a compatible point</option>
      {socketOptions.map(option => <option key={option.targetSocketId} value={option.targetSocketId}>{option.targetName} · {option.fit}</option>)}
    </select></label>}
    <button type="button" disabled={!placed} onClick={() => {if(placed){cancel();commit(placed)}}}>Place freely</button>
    {selectedSocketOption && <button type="button" onClick={confirm}>Align to {selectedSocketOption.targetName} (one-time)</button>}
    {selectedSocketOption && attachOption?.ok && attachOption.plan && <button type="button" onClick={() => {cancel();commit(attachOption.plan!)}}>Attach · follow {selectedSocketOption.targetName}</button>}
    {selectedSocketOption && attachOption && !attachOption.ok && <button type="button" disabled title={attachOption.message}>Attach · follow {selectedSocketOption.targetName}</button>}
    {socketNotes.map(note => <span key={note} className="panel-hint" data-prop-socket-note="">{note}</span>)}
    <button type="button" onClick={cancel}>Cancel</button>
  </div>}
}
