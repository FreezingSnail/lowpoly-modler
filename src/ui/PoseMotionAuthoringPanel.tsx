/**
 * A1 pose-motion authoring surface: timeline-adjacent preview/bake/review
 * for solved poses. Renders the pure view-model from
 * `poseMotionAuthoringModel`; baking is one undoable edit handed to the host
 * via `onBake` (App wiring is deferred to the integration specialist).
 *
 * App integration contract:
 *   <PoseMotionAuthoringPanel
 *     document={session.document} revision={session.revision}
 *     activeClipId={activeClipId} selectedNodeId={selectedNodeId}
 *     lockedNodeIds={lockedPartIds}
 *     onBake={(edit, label) => session.apply(edit, label)}
 *   />
 * `onBake` receives a revision-guarded DocumentEdit from
 * `buildPoseMotionBakeEdit`; applying it through the session is the single
 * undo step. Omit `onBake` for a read-only preview.
 */
import { useMemo, useState } from 'react'
import type { ProjectDocument, Vec3 } from '../editor/document'
import type { DocumentEdit } from '../editor/session'
import {
  buildPoseMotionBakeEdit, buildPoseMotionViewModel, type PoseMotionMode,
} from './poseMotionAuthoringModel'

export interface PoseMotionAuthoringPanelProps {
  document: ProjectDocument
  /** Session revision pinned into the bake edit. */
  revision?: number
  activeClipId?: string | null
  selectedNodeId?: string | null
  lockedNodeIds?: readonly string[]
  /** Host-applied single undoable edit; omit for preview-only. */
  onBake?: (edit: DocumentEdit, label: string) => void
  disabledReason?: string
}

const fmt = (n: number) => n.toFixed(4)
const fmtVec = (v: Vec3 | null) => (v ? `${fmt(v.x)}, ${fmt(v.y)}, ${fmt(v.z)}` : '—')

function VecFields({ label, value, onChange }: { label: string; value: Vec3 | null; onChange: (v: Vec3) => void }) {
  const [text, setText] = useState('')
  return (
    <span>
      <label>
        {label}{' '}
        <input aria-label={label} value={text || (value ? `${fmtVec(value)}` : '')}
          placeholder={value ? fmtVec(value) : 'x, y, z'}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => {
            const parts = text.split(',').map((s) => Number(s.trim()))
            if (parts.length === 3 && parts.every(Number.isFinite)) onChange({ x: parts[0]!, y: parts[1]!, z: parts[2]! })
            setText('')
          }} />
      </label>
    </span>
  )
}

export default function PoseMotionAuthoringPanel(props: PoseMotionAuthoringPanelProps) {
  const [mode, setMode] = useState<PoseMotionMode>('two-bone')
  const [target, setTarget] = useState<Vec3 | null>(null)
  const [pole, setPole] = useState<Vec3 | null>(null)
  const [hz, setHz] = useState(60)
  const [overwrite, setOverwrite] = useState(false)
  const [startFrame, setStartFrame] = useState<number | undefined>(undefined)
  const [endFrame, setEndFrame] = useState<number | undefined>(undefined)

  const vm = useMemo(() => buildPoseMotionViewModel({
    document: props.document, activeClipId: props.activeClipId, selectedNodeId: props.selectedNodeId,
    mode, ...(target ? { target } : {}), ...(pole ? { pole } : {}), hz, overwrite,
    lockedNodeIds: props.lockedNodeIds, disabledReason: props.disabledReason,
    baseRevision: props.revision ?? 0,
    ...(startFrame !== undefined ? { startFrame } : {}), ...(endFrame !== undefined ? { endFrame } : {}),
  }), [props.document, props.activeClipId, props.selectedNodeId, props.lockedNodeIds, props.disabledReason, props.revision, mode, target, pole, hz, overwrite, startFrame, endFrame])

  const bake = () => {
    if (!props.onBake || !vm.canBake) return
    const { edit, label } = buildPoseMotionBakeEdit(vm, props.revision ?? 0)
    props.onBake(edit, label)
  }

  return (
    <section aria-label="Pose motion authoring" data-pose-motion-authoring>
      <h2>Pose motion</h2>
      <label>
        Mode{' '}
        <select aria-label="Pose motion mode" value={mode} onChange={(e) => setMode(e.target.value as PoseMotionMode)}>
          <option value="two-bone">Two-bone target</option>
          <option value="planted">Planted point</option>
        </select>
      </label>{' '}
      <label>
        Presentation rate{' '}
        <select aria-label="Presentation rate Hz" value={hz} onChange={(e) => setHz(Number(e.target.value))}>
          {[24, 30, 60, 120].map((r) => <option key={r} value={r}>{r} Hz</option>)}
        </select>
      </label>{' '}
      <label>
        Start frame{' '}
        <input aria-label="Start frame" type="number" value={startFrame ?? ''} placeholder={String(vm.startFrame)}
          onChange={(e) => setStartFrame(e.target.value === '' ? undefined : Number(e.target.value))} />
      </label>{' '}
      <label>
        End frame{' '}
        <input aria-label="End frame" type="number" value={endFrame ?? ''} placeholder={String(vm.endFrame)}
          onChange={(e) => setEndFrame(e.target.value === '' ? undefined : Number(e.target.value))} />
      </label>
      <div>
        <VecFields label="Target / planted point" value={vm.target} onChange={setTarget} />
        {mode === 'two-bone' && <VecFields label="Pole" value={vm.pole} onChange={setPole} />}
      </div>
      {vm.error && <p role="alert" data-pose-motion-error>{vm.error}</p>}
      {vm.disabledReason && !vm.error && <p data-pose-motion-disabled>{vm.disabledReason}</p>}
      {vm.plan && (
        <dl>
          <div><dt>Reachability</dt><dd data-pose-motion-reachability>
            {vm.reachableCount}/{vm.diagnostics.length} reachable, {vm.unreachableCount} unreachable, max error {fmt(vm.maxTargetError)} m
          </dd></div>
          <div><dt>Poles</dt><dd data-pose-motion-poles>
            {vm.diagnostics.slice(0, 5).map((d) => `f${d.frame} (${fmtVec(d.pole)})`).join(' · ') || '—'}
          </dd></div>
          <div><dt>Motion arcs</dt><dd data-pose-motion-arcs>
            {vm.motionArcs.map((a) => `${a.nodeId}: ${fmt(a.arcLength)} m over ${a.pointCount} pts`).join('; ') || '—'}
          </dd></div>
          <div><dt>Replaced keys</dt><dd data-pose-motion-replaced>{vm.replacedKeyCount}</dd></div>
          <div><dt>Markers</dt><dd data-pose-motion-markers>
            {vm.markerTimesSeconds.map((m) => `${m.name} @ ${fmt(m.second)}s (f${m.frame})`).join('; ') || '—'}
          </dd></div>
          <div><dt>Loop closure</dt><dd data-pose-motion-loop>
            {vm.loopClosed ? 'closed' : `open (${vm.loopMismatchNodeIds.join(', ') || 'mismatch'})`}
          </dd></div>
          <div><dt>Root displacement</dt><dd data-pose-motion-root>
            {vm.rootDisplacement ?? '—'}{vm.rootDisplacementDistance !== null ? ` (${fmt(vm.rootDisplacementDistance)} m)` : ''}
          </dd></div>
          <div><dt>Duration / intervals</dt><dd data-pose-motion-timing>
            {vm.durationSeconds !== null ? `${fmt(vm.durationSeconds)}s` : '—'} ·{' '}
            {Object.entries(vm.intervalsByHz).map(([rate, n]) => `${rate}Hz=${n}`).join(' ')}
          </dd></div>
          <div><dt>Planted contact drift</dt><dd data-pose-motion-planted>
            {vm.plantedByHz.map((p) => `${p.hz}Hz: ${fmt(p.maxDrift)}m (${p.sampleCount} samples, ${fmt(p.startSecond)}–${fmt(p.endSecond)}s)`)
              .join('; ') || '—'}
          </dd></div>
        </dl>
      )}
      <label>
        <input type="checkbox" aria-label="Overwrite existing keys" checked={overwrite}
          disabled={vm.replacedKeyCount === 0} onChange={(e) => setOverwrite(e.target.checked)} />{' '}
        Overwrite {vm.replacedKeyCount} existing key(s)
      </label>{' '}
      <button type="button" disabled={!vm.canBake || !props.onBake} onClick={bake}
        title={vm.canBake ? vm.bakeLabel : vm.disabledReason}>
        {vm.bakeLabel}
      </button>
      {!props.onBake && <span> Preview only — no bake handler wired.</span>}
    </section>
  )
}
