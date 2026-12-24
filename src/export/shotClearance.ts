import { Matrix4, Vector4 } from 'three'
import { clipPoseOverrides, resolveClipTracks } from '../editor/animationPose'
import { collectGroupPartIds, findNode } from '../editor/groupNodes'
import { createPartWorldMatrix } from '../scene/sceneMath'
import { resolveShotSourceCamera } from './shotResolution'
import type { ShotSeamReportInput } from './shotSeam'
import { visiblePosedBounds } from './turntableFraming'

export interface ShotClearanceInput extends ShotSeamReportInput {
  subjectIds: readonly string[]
  safeInset?: number
  signal?: AbortSignal
  vertexBudget?: number
}
interface Sample {
  outputIndex: number
  sourceFrame: number
  nodeId: string
}
type Edge = 'left' | 'right' | 'top' | 'bottom'
export interface ShotClearanceReport {
  status: 'clear' | 'unsafe' | 'clipped' | 'incomplete'
  safeInset: number
  scheduled: number
  examined: number
  complete: boolean
  incompleteReasons: string[]
  firstFailure: (Sample & { reason: 'unsafe' | 'cropped' | 'depth' }) | null
  worst: Record<Edge, (Sample & { marginPx: number }) | null>
}

/** Yield between frames for cancellable UI work. Each sample uses the same
 * shot resolver and output order as the export. No rasterization or occlusion. */
export function* scanShotClearance(input: ShotClearanceInput): Generator<void, ShotClearanceReport> {
  const { document, clip, source, schedule, width, height, safeInset = .05 } = input
  const budget = Math.min(8_000_000, input.vertexBudget ?? 8_000_000)
  if (!(safeInset >= 0 && safeInset < .5) || !Number.isSafeInteger(budget) || budget < 0 ||
      ![width,height].every(n => Number.isSafeInteger(n) && n > 0))
    throw new RangeError('Invalid safe inset, output dimensions or vertex budget.')
  const report: ShotClearanceReport = {
    safeInset, scheduled: schedule.samples.length, examined: 0, complete: false,
    status: 'incomplete', incompleteReasons: [], firstFailure: null,
    worst: { left: null, right: null, top: null, bottom: null },
  }
  const ids = new Set<string>()
  for (const id of new Set(input.subjectIds)) {
    const node = findNode(document,id)
    if (!node) throw new RangeError('Unknown subject ID: ' + id)
    if ('mesh' in node) ids.add(id)
    else for (const child of collectGroupPartIds(document,id)) ids.add(child)
  }
  const parts = document.parts.filter(p => ids.has(p.id) && !input.hiddenPartIds?.has(p.id))
  const vertices = parts.reduce((n,p) => n + p.mesh.vertices.length,0)
  if (!vertices) report.incompleteReasons.push('No visible subject geometry.')
  if (parts.length < ids.size) report.incompleteReasons.push('Hidden subject parts excluded.')
  if (source.kind === 'fit') report.incompleteReasons.push('Select an explicit shot camera.')
  if (!report.scheduled) report.incompleteReasons.push('No displayed samples.')
  if (input.signal?.aborted) report.incompleteReasons.push('Cancelled.')
  if (report.incompleteReasons.length) return report
  resolveClipTracks(document,clip) // validation: unknown nodes reject up front
  const bounds = source.kind === 'camera' || source.kind === 'sequence'
    ? visiblePosedBounds(document) : null
  const point = new Vector4()
  let clipped = false
  for (const [outputIndex, { sourceFrame }] of schedule.samples.entries()) {
    if (input.signal?.aborted || vertices * (outputIndex + 1) > budget) {
      report.incompleteReasons.push(input.signal?.aborted ? 'Cancelled.' : 'Vertex budget reached.')
      return report
    }
    const camera = resolveShotSourceCamera(source, {
      document, clip, frame: sourceFrame, width, height, ...(bounds ? { clipBounds: bounds } : {}),
    })
    if (!camera) {
      report.incompleteReasons.push('Camera unavailable at frame ' + sourceFrame)
      return report
    }
    const view = new Matrix4().fromArray(camera.viewMatrix)
    const projection = new Matrix4().fromArray(camera.projectionMatrix)
    const pose = clipPoseOverrides(document, clip, sourceFrame)
    for (const part of parts) {
      const sample = { nodeId: part.id, outputIndex, sourceFrame }
      const modelView = new Matrix4().multiplyMatrices(view, createPartWorldMatrix(part,document,pose))
      let left = Infinity, right = Infinity, top = Infinity, bottom = Infinity
      for (const { position: p } of part.mesh.vertices) {
        point.set(p.x,p.y,p.z,1).applyMatrix4(modelView)
        const behind = point.z >= 0
        point.applyMatrix4(projection)
        if (behind || point.w <= 1e-9 || Math.abs(point.z) > point.w ||
            !Number.isFinite(point.x + point.y + point.z + point.w)) {
          clipped = true
          report.firstFailure ??= { ...sample, reason: 'depth' }
          continue
        }
        const x = (1 + point.x / point.w) * width / 2
        const y = (1 - point.y / point.w) * height / 2
        left = Math.min(left,x)
        right = Math.min(right,width-x)
        top = Math.min(top,y)
        bottom = Math.min(bottom,height-y)
      }
      const edges = { left,right,top,bottom }
      for (const edge of Object.keys(edges) as Edge[]) {
        const marginPx = edges[edge]
        if (marginPx < (report.worst[edge]?.marginPx ?? Infinity))
          report.worst[edge] = { ...sample, marginPx }
        if (marginPx < safeInset * (edge === 'left' || edge === 'right' ? width : height)) {
          clipped ||= marginPx < 0
          report.firstFailure ??= { ...sample, reason: marginPx < 0 ? 'cropped' : 'unsafe' }
        }
      }
    }
    report.examined++
    yield
  }
  report.complete = true
  report.status = clipped ? 'clipped' : report.firstFailure ? 'unsafe' : 'clear'
  return report
}

export function planShotClearance(input: ShotClearanceInput): ShotClearanceReport {
  const scan = scanShotClearance(input)
  let step = scan.next()
  while (!step.done) step = scan.next()
  return step.value
}
