/**
 * S2 read-only skin preview surface (App wiring deferred; integration
 * consumes the props contract below).
 *
 * Two input modes:
 *  A) `plan` — a transient SkinPreviewPlan (legacy/diagnostic).
 *  B) `document` + `partId` + `rows` (+ optional `clipId`, `revision`,
 *     `cache`) — builds a plan internally and CONTINUOUSLY evaluates
 *     the controlled/uncontrolled scrub frame (incl. fractional) via
 *     `plan.evaluateAtFrame`, rendering the evaluated continuous mesh
 *     as SVG polygons (world XY, y-up) over joint/sample markers.
 *
 * Cancel is pure (see cancelSkinPreview): it never touches the
 * document/archive/revision. Evaluated positions are WORLD coords —
 * this surface never re-applies the part world matrix.
 */
import { useMemo, useState } from 'react'
import type { ProjectDocument } from '../editor/document'
import {
  createSkinPreviewPlan,
  type SkinFrameBufferCache,
  type SkinPreviewFrame,
  type SkinPreviewPlan,
  type SkinVertexWeightRowInput,
} from '../editor/skinDeformation'
import type { PoseOverrideMap } from '../scene/sceneMath'
import { buildSkinPreviewViewModel } from './skinPreviewViewModel'

export interface SkinDeformationPreviewProps {
  /** Prebuilt plan (mode A). Ignored when document mode is supplied. */
  readonly plan?: SkinPreviewPlan | null
  /** Document mode (mode B): build+evaluate continuously from these. */
  readonly document?: ProjectDocument
  readonly partId?: string
  readonly rows?: readonly SkinVertexWeightRowInput[]
  readonly clipId?: string
  /** Explicit pose overrides; part of the shared-cache key (wins over clip sampling). */
  readonly poseOverrides?: PoseOverrideMap
  /** Cache-key revision component; change to bust cached buffers. */
  readonly revision?: number | string
  /**
   * Host project generation for the shared-cache key: pass the project
   * lifecycle generation so replacing the project never reuses the
   * previous project's buffers (document id is also keyed).
   */
  readonly projectGeneration?: number | string
  readonly cache?: SkinFrameBufferCache
  /** Controlled scrub frame (fractional allowed); omit for internal state. */
  readonly frame?: number | null
  readonly onFrameChange?: (frame: number) => void
  readonly onCancel?: () => void
  readonly width?: number
  readonly height?: number
}

const fmt = (n: number): string => String(Number(n.toFixed(3)))

function resolveActiveFrame(
  plan: SkinPreviewPlan,
  frame: number | null | undefined,
): SkinPreviewFrame | null {
  if (frame !== undefined) {
    // Continuous: ANY finite frame recomputes a true pose. Never fall
    // back to the last sampled frame on a miss.
    if (frame === null) {
      const rest = plan.frames.find((f) => f.frame === null)
      if (rest !== undefined) return rest
      return plan.evaluateAtFrame?.(null) ?? null
    }
    if (Number.isFinite(frame)) {
      return plan.evaluateAtFrame?.(frame)
        ?? plan.frames.find((f) => f.frame === frame)
        ?? null
    }
    return null
  }
  return plan.frames[plan.frames.length - 1] ?? plan.evaluateAtFrame?.(null) ?? null
}

export function SkinDeformationPreview(props: SkinDeformationPreviewProps) {
  const { onCancel, onFrameChange, width = 320, height = 240 } = props
  const [internalFrame, setInternalFrame] = useState<number | null>(0)

  const plan = useMemo<SkinPreviewPlan | null>(() => {
    if (props.document !== undefined && props.partId !== undefined && props.rows !== undefined) {
      return createSkinPreviewPlan(props.document, props.partId, props.rows, {
        clipId: props.clipId,
        poseOverrides: props.poseOverrides,
        revision: props.revision,
        projectGeneration: props.projectGeneration,
        cache: props.cache,
        frames: props.clipId !== undefined ? [] : [null],
      })
    }
    return props.plan ?? null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.document, props.partId, props.rows, props.clipId, props.poseOverrides, props.revision, props.projectGeneration, props.cache, props.plan])

  if (plan === null) {
    return <section aria-label="Skin deformation preview"><p>No skin preview plan.</p></section>
  }

  const controlledFrame = props.frame !== undefined ? props.frame : internalFrame
  const active = resolveActiveFrame(plan, controlledFrame)
  const viewModel = active !== null ? buildSkinPreviewViewModel({ partId: plan.partId, frame: active, clipId: plan.clipId }) : null
  const clipEnd = plan.endFrame
  const frameValues = plan.frames.flatMap((f) => (f.frame === null ? [] : [f.frame]))
  const min = 0
  const max = clipEnd ?? (frameValues.length ? Math.max(...frameValues) : 0)
  const handleScrub = (value: number) => {
    if (props.frame === undefined) setInternalFrame(value)
    onFrameChange?.(value)
  }

  const vp = viewModel?.viewport
  const vb = vp === undefined ? '-1 -1 2 2' : `${vp.minX} ${-vp.maxY} ${vp.maxX - vp.minX} ${vp.maxY - vp.minY}`

  return (
    <section aria-label="Skin deformation preview" data-part-id={plan.partId}>
      <h2>Skin preview (read-only)</h2>
      <p>Part {plan.partId} · joints {plan.bindingNames.join(', ') || 'none'} · transient, not saved</p>
      {plan.errors.length > 0 ? (
        <ul role="alert">{plan.errors.map((e, i) => <li key={i}>{e.code}: {e.message}</li>)}</ul>
      ) : null}
      {plan.warnings.map((w, i) => <p key={i} role="note">{w}</p>)}
      {active !== null && viewModel !== null ? (
        <div>
          <svg
            role="img"
            aria-label="Deformed mesh preview"
            data-testid="skin-mesh-svg"
            viewBox={vb}
            width={width}
            height={height}
          >
            {viewModel.polygons.map((poly) => (
              <polygon
                key={poly.key}
                data-face-id={poly.faceId}
                data-triangle-index={poly.triangleIndex}
                points={poly.points.map(([x, y]) => `${fmt(x)},${fmt(-y)}`).join(' ')}
                fill="none"
                stroke="currentColor"
              />
            ))}
            {viewModel.points.map((p) => (
              <circle
                key={`${p.kind}-${p.id}`}
                data-point-kind={p.kind}
                data-point-id={p.id}
                cx={fmt(p.x)}
                cy={fmt(-p.y)}
                r={Math.max((vp !== undefined ? (vp.maxX - vp.minX) : 2) * 0.015, 0.01)}
              />
            ))}
          </svg>
          <p aria-live="polite">
            Frame {active.frame ?? 'rest'} ({active.label})
            {active.bounds ? ` · bounds min (${fmt(active.bounds.min.x)}, ${fmt(active.bounds.min.y)}, ${fmt(active.bounds.min.z)}) max (${fmt(active.bounds.max.x)}, ${fmt(active.bounds.max.y)}, ${fmt(active.bounds.max.z)})` : ''}
          </p>
          <table>
            <thead><tr><th>Vertex</th><th>Rest (local)</th><th>Evaluated (world)</th></tr></thead>
            <tbody>
              {active.samples.map((s) => (
                <tr key={s.vertexId}>
                  <td>{s.vertexId}</td>
                  <td>({fmt(s.local.x)}, {fmt(s.local.y)}, {fmt(s.local.z)})</td>
                  <td>({fmt(s.world.x)}, {fmt(s.world.y)}, {fmt(s.world.z)})</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : plan.errors.length === 0 ? <p>No frames evaluated.</p> : <p>No frames evaluated.</p>}
      <label>
        Scrub frame
        <input
          type="range" min={min} max={max} step={0.25}
          value={active?.frame ?? 0}
          onChange={(event) => handleScrub(Number(event.target.value))}
          aria-label="Preview frame"
        />
      </label>
      <span aria-label="Current frame value">{active?.frame ?? 'rest'}</span>
      <button type="button" onClick={onCancel} disabled={onCancel === undefined}>Cancel preview</button>
    </section>
  )
}
