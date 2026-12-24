/**
 * Pure view-model for the read-only skin preview surface.
 * Projects evaluated WORLD mesh buffers (never re-applies part world)
 * to a 2D orthographic XY view (x right, y up) with deterministic
 * padding, so the renderer (SVG here, canvas/3D later) is a thin shell.
 */
import type { SkinPreviewFrame } from '../editor/skinDeformation'
import type { AxisAlignedBounds } from '../scene/sceneMath'

export interface SkinPreviewViewport {
  readonly minX: number
  readonly maxX: number
  readonly minY: number
  readonly maxY: number
}

export interface SkinPreviewPolygonView {
  readonly key: string
  readonly triangleIndex: number
  readonly faceId: string
  /** Viewport-space [x,y] points, in buffer winding order. */
  readonly points: readonly (readonly [number, number])[]
  readonly normal: readonly [number, number, number]
}

export interface SkinPreviewPointView {
  readonly id: string
  readonly kind: 'sample' | 'joint'
  readonly x: number
  readonly y: number
}

export interface SkinPreviewViewModel {
  readonly partId: string
  readonly clipId: string | null
  readonly frame: number | null
  readonly label: string
  readonly valid: boolean
  readonly viewport: SkinPreviewViewport
  readonly bounds: AxisAlignedBounds | null
  readonly polygons: readonly SkinPreviewPolygonView[]
  readonly points: readonly SkinPreviewPointView[]
}

const finiteOr = (v: number, fallback: number): number => (Number.isFinite(v) ? v : fallback)

/** Viewport covering bounds (+ optional joint/sample extents), padded, min span 1. */
export function skinViewportFor(
  bounds: AxisAlignedBounds | null,
  extra: readonly { x: number; y: number }[] = [],
  paddingFraction = 0.15,
): SkinPreviewViewport {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  const eat = (x: number, y: number) => { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y) }
  if (bounds !== null) { eat(bounds.min.x, bounds.min.y); eat(bounds.max.x, bounds.max.y) }
  for (const p of extra) eat(p.x, p.y)
  if (!Number.isFinite(minX)) return { minX: -1, minY: -1, maxX: 1, maxY: 1 }
  const padX = Math.max((maxX - minX) * paddingFraction, 0.1)
  const padY = Math.max((maxY - minY) * paddingFraction, 0.1)
  return { minX: minX - padX, minY: minY - padY, maxX: maxX + padX, maxY: maxY + padY }
}

/** World XY -> viewport (identity scale; renderer maps via SVG viewBox). */
export function projectToViewport(
  p: { readonly x: number; readonly y: number },
  viewport: SkinPreviewViewport,
): readonly [number, number] {
  return [finiteOr(p.x, viewport.minX), finiteOr(p.y, viewport.minY)]
}

export interface BuildSkinPreviewViewModelInput {
  readonly partId: string
  readonly frame: SkinPreviewFrame
  /** Clip the frame was evaluated from (display/identity only; cache keying lives in skinDeformation). */
  readonly clipId?: string | null
}

/** Build renderer-ready polygons/points from one evaluated frame. */
export function buildSkinPreviewViewModel(input: BuildSkinPreviewViewModelInput): SkinPreviewViewModel {
  const { frame } = input
  const buffers = frame.buffers
  const extra = [...frame.jointWorldPositions, ...frame.samples.map((s) => s.world)]
  const viewport = skinViewportFor(frame.bounds, extra)
  const polygons: SkinPreviewPolygonView[] = []
  if (buffers !== undefined) {
    for (let t = 0; t < buffers.triangleCount; t += 1) {
      const idx = [buffers.indices[t * 3]!, buffers.indices[t * 3 + 1]!, buffers.indices[t * 3 + 2]!]
      const points = idx.map((i) => projectToViewport(
        { x: buffers.positions[i * 3]!, y: buffers.positions[i * 3 + 1]! }, viewport,
      ))
      const tri = buffers.triangles[t]
      polygons.push({
        key: `${tri?.faceId ?? 'face'}#${t}`,
        triangleIndex: t,
        faceId: tri?.faceId ?? '',
        points,
        normal: [buffers.faceNormals[t * 9] ?? 0, buffers.faceNormals[t * 9 + 1] ?? 0, buffers.faceNormals[t * 9 + 2] ?? 0],
      })
    }
  }
  const points: SkinPreviewPointView[] = [
    ...frame.samples.map((s) => ({ id: s.vertexId, kind: 'sample' as const, x: s.world.x, y: s.world.y })),
    ...frame.jointWorldPositions.map((j, i) => ({ id: `joint-${i}`, kind: 'joint' as const, x: j.x, y: j.y })),
  ]
  return {
    partId: input.partId,
    clipId: input.clipId ?? null,
    frame: frame.frame,
    label: frame.label,
    valid: buffers !== undefined && polygons.length > 0,
    viewport,
    bounds: frame.bounds,
    polygons,
    points,
  }
}
