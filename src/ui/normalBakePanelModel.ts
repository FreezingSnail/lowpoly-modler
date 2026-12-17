/**
 * Pure helpers for the desktop normal-bake panel (8ya.2). The panel
 * drives `LiveEditorApi.bakeSurfaceNormals` — the same registry the MCP
 * `bake_surface_normals` tool dispatches through — so desktop and MCP
 * previews/commits share one job path and identical output.
 */

export type BakeLightName = 'left' | 'right'

/** Opposing world-space light directions for before/after comparison. */
export const BAKE_LIGHT_DIRECTIONS: Record<BakeLightName, { x: number; y: number; z: number }> = {
  left: { x: -0.75, y: 0, z: 0.66 },
  right: { x: 0.75, y: 0, z: 0.66 },
}

export interface NormalBakeStartArgs {
  baseRevision: number
  sourcePartIds: readonly string[]
  receiverPartIds: readonly string[]
  projectionDistance: number
  normalStrength?: number
  replaceExistingNormalLayer?: boolean
  /** Explicit opt-in to shared rigid ancestor rest-pose baking. */
  posePolicy?: 'strict' | 'rigid-rest'
}

export function buildNormalBakeStart(args: NormalBakeStartArgs): Record<string, unknown> {
  return {
    action: 'start',
    baseRevision: args.baseRevision,
    sourcePartIds: [...args.sourcePartIds],
    receiverPartIds: [...args.receiverPartIds],
    projectionDistance: args.projectionDistance,
    ...(args.normalStrength === undefined ? {} : { normalStrength: args.normalStrength }),
    ...(args.replaceExistingNormalLayer === undefined
      ? {}
      : { replaceExistingNormalLayer: args.replaceExistingNormalLayer }),
    ...(args.posePolicy === undefined ? {} : { posePolicy: args.posePolicy }),
  }
}

export interface BakeStatusLike {
  status?: unknown
  stage?: unknown
  candidateId?: unknown
  error?: { code?: unknown; message?: unknown } | null
  summary?: {
    totals?: Record<string, number | boolean>
    pages?: Array<Record<string, unknown>>
    posePolicy?: unknown
    eligibility?: {
      eligibleRemovalPartIds?: string[]
      retainedPartIds?: string[]
      parts?: Array<{ partId?: unknown; eligible?: unknown; reasons?: unknown }>
    } | null
  } | null
}

/** One-line human summary of a status payload for the panel/status bar. */
export function describeBakeStatus(status: BakeStatusLike): string {
  const state = typeof status.status === 'string' ? status.status : 'unknown'
  if (state === 'running') {
    return `Baking normals… (${typeof status.stage === 'string' ? status.stage : 'working'})`
  }
  if (state === 'ready') {
    const totals = status.summary?.totals ?? {}
    const hits = Number(totals.hitTexels ?? 0)
    const misses = Number(totals.missTexels ?? 0)
    const conflicts = Number(totals.conflictTexels ?? 0)
    const bytes = Number(totals.textureBytes ?? 0)
    const eligible = status.summary?.eligibility?.eligibleRemovalPartIds ?? []
    const retained = status.summary?.eligibility?.retainedPartIds ?? []
    const rigidRest = status.summary?.posePolicy === 'rigid-rest' ? ' · rigid rest' : ''
    return `Bake ready · ${hits} hit texels · ${misses} missed · ${conflicts} conflicts · ${bytes} texture bytes · ${eligible.length} removable · ${retained.length} retained${rigidRest}`
  }
  if (status.error && typeof status.error.message === 'string') {
    return `Normal bake ${state} · ${status.error.message}`
  }
  return `Normal bake ${state}`
}
