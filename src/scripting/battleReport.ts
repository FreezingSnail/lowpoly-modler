import type { EditorSession } from '../editor/session'
import { sha256HexDigest, type LiveEditorApi } from './liveEditorApi'
import type { MeridianRecipeOutcome } from './meridianRecipe'
import scoringSheetJson from '../../scripts/benchmark/meridian-scoring-sheet.json'

/**
 * B03 battle review report: collects measured evidence over a completed
 * B02 recipe session (camera images, V02 silhouettes/visibility, V01
 * screen layout, V03 contact-sheet cells, V04 frame-compare cells,
 * spatial endpoint samples, native + GLB proof) and builds a report
 * that separates measured evidence from human reviewer signoff.
 * Collection is read-only against the session; nothing is mutated.
 */

export interface BattleVisibilityEvidence {
  sampleWidth: number
  sampleHeight: number
  counts: Record<string, number>
  silhouettes: Record<string, number>
  visibility: Record<
    string,
    {
      visiblePixels: number
      silhouettePixels: number
      visibilityRatio: number | null
      approximate: boolean
    }
  >
  caveats: string[]
}

export interface BattleScreenLayoutRow {
  nodeId: string
  nodeKind: 'part' | 'group'
  rect: { x: number; y: number; width: number; height: number } | null
  clipped: boolean
}

export interface BattleReviewEvidence {
  outcome: MeridianRecipeOutcome
  visibility: BattleVisibilityEvidence
  screenLayout: BattleScreenLayoutRow[]
  contactSheet: {
    cells: Array<{ view?: string; cameraId?: string }>
    width: number
    height: number
    png: string
  }
  frameCompare: {
    cells: Array<{ frame?: number }>
    width: number
    height: number
    png: string
  }
  counts: { parts: number; groups: number; faces: number; clips: number; textures: number }
  scoringSheet: {
    criteria: Array<{ id: string; label: string }>
    requiredReviews: string[]
    checks: Array<{ id: string; label: string; expected?: string }>
  }
}

export interface BattleReviewFlag {
  kind: 'missing' | 'obscured' | 'clipped' | 'animated-group'
  target: string
  detail: string
}

export interface BattleReviewReport {
  schemaVersion: 1
  kind: 'battle-review-report'
  measured: {
    cameraImages: Array<{
      label: string
      width: number
      height: number
      byteLength: number
      sha256: string
    }>
    silhouettes: BattleVisibilityEvidence
    screenLayout: BattleScreenLayoutRow[]
    counts: BattleReviewEvidence['counts']
    endpointEquality: { markerStatic: boolean; forearmAnimated: boolean }
    signedClipTargets: Array<{
      nodeId: string
      frame: number
      worldPivot: { x: number; y: number; z: number }
      basis: MeridianRecipeOutcome['spatialForearmFrame0']['basis']
    }>
    nativeProof: { byteLength: number; sha256: string }
    glbProof: {
      byteLength: number
      sha256: string
      nodes: string[]
      animations: string[]
      materials: string[]
    }
  }
  flags: BattleReviewFlag[]
  reviewerScores: {
    criteria: Array<{ id: string; label: string; verdict: null }>
    requiredReviews: string[]
    checks: Array<{ id: string; label: string; expected?: string; verdict: null }>
  }
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function hashBytes(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  }
  return sha256HexDigest(binary)
}

export function parseGlbJson(bytes: Uint8Array): Record<string, any> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0, true) !== 0x46546c67) {
    throw new Error('GLB proof failed: missing glTF magic')
  }
  let offset = 12
  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    if (type === 0x4e4f534a) {
      return JSON.parse(
        new TextDecoder()
          .decode(bytes.subarray(offset + 8, offset + 8 + length))
          .replace(/\0+$/u, ''),
      ) as Record<string, any>
    }
    offset += 8 + length
  }
  throw new Error('GLB proof failed: missing JSON chunk')
}

interface RenderResultLike {
  png: string
  width: number
  height: number
  cells?: Array<{ view?: string; cameraId?: string; frame?: number }>
  visiblePixels?: BattleVisibilityEvidence
  camera?: { position: { x: number; y: number; z: number }; fovDegrees?: number }
}

export async function collectBattleReviewEvidence(
  api: Pick<LiveEditorApi, 'renderScene' | 'inspectDetails'>,
  session: EditorSession,
  outcome: MeridianRecipeOutcome,
): Promise<BattleReviewEvidence> {
  const document = session.document
  const revision = session.revision
  const partIds = document.parts.map((part) => part.id)
  const groupIds = document.groups.map((group) => group.id)

  const visibilityResult = (await api.renderScene({
    baseRevision: revision,
    cameraMode: 'physical',
    yawDegrees: 0,
    tiltDegrees: -20,
    width: 256,
    height: 256,
    visiblePixelTargets: partIds.slice(0, 16),
  } as never)) as unknown as RenderResultLike
  if (visibilityResult.visiblePixels === undefined) {
    throw new Error('battle report: visibility render returned no visiblePixels')
  }

  const layoutResult = (await api.inspectDetails({
    kind: 'screen-layout',
    nodeIds: [...groupIds, ...partIds].slice(0, 64),
    camera: {
      position: outcome.viewA.camera!.position,
      target: { x: 0, y: 0.5, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      projection: 'perspective',
      fovDegrees:
        (outcome.viewA.camera as { fovDegrees?: number }).fovDegrees ?? 35,
    },
  } as never)) as unknown as { items: BattleScreenLayoutRow[] }

  const contactResult = (await api.renderScene({
    baseRevision: revision,
    views: [{ view: 'front' }, { view: 'three-quarter' }, { view: 'right' }, { view: 'top' }],
    width: 64,
    height: 64,
  } as never)) as unknown as RenderResultLike

  const frameResult = (await api.renderScene({
    baseRevision: revision,
    clipId: 'example-spin',
    frames: [0, 12, 48],
    width: 64,
    height: 64,
  } as never)) as unknown as RenderResultLike

  const sheet = scoringSheetJson as unknown as BattleReviewEvidence['scoringSheet']
  return {
    outcome,
    visibility: visibilityResult.visiblePixels,
    screenLayout: layoutResult.items,
    contactSheet: {
      cells: contactResult.cells ?? [],
      width: contactResult.width,
      height: contactResult.height,
      png: contactResult.png,
    },
    frameCompare: {
      cells: frameResult.cells ?? [],
      width: frameResult.width,
      height: frameResult.height,
      png: frameResult.png,
    },
    counts: {
      parts: document.parts.length,
      groups: document.groups.length,
      faces: document.parts.reduce((sum, part) => sum + part.mesh.faces.length, 0),
      clips: document.clips.length,
      textures: document.textures.length,
    },
    scoringSheet: {
      criteria: sheet.criteria,
      requiredReviews: sheet.requiredReviews,
      checks: sheet.checks,
    },
  }
}

function sameSample(
  a: MeridianRecipeOutcome['spatialMarkerFrame0'],
  b: MeridianRecipeOutcome['spatialMarkerFrame0'],
): boolean {
  // Pose equality only: samples also echo the sampled frame/clip, which
  // legitimately differ between frame 0 and frame 12.
  return (
    a.worldPivot.x === b.worldPivot.x &&
    a.worldPivot.y === b.worldPivot.y &&
    a.worldPivot.z === b.worldPivot.z &&
    JSON.stringify(a.basis) === JSON.stringify(b.basis)
  )
}

export function buildBattleReviewReport(
  evidence: BattleReviewEvidence,
): BattleReviewReport {
  const { outcome, visibility, screenLayout, contactSheet, frameCompare, counts, scoringSheet } =
    evidence

  const imageEntry = (label: string, png: string, width: number, height: number) => {
    const bytes = decodeBase64(png)
    return { label, width, height, byteLength: bytes.byteLength, sha256: hashBytes(bytes) }
  }
  const cameraImages = [
    imageEntry('viewA', outcome.viewA.png, 128, 128),
    imageEntry('viewB', outcome.viewB.png, 128, 128),
    imageEntry('contact-sheet', contactSheet.png, contactSheet.width, contactSheet.height),
    imageEntry('frame-compare', frameCompare.png, frameCompare.width, frameCompare.height),
  ]

  const flags: BattleReviewFlag[] = []
  for (const [target, entry] of Object.entries(visibility.visibility)) {
    if (entry.silhouettePixels === 0 || entry.visiblePixels === 0) {
      flags.push({
        kind: 'missing',
        target,
        detail: `visible ${entry.visiblePixels}px of ${entry.silhouettePixels}px silhouette`,
      })
    } else if (
      entry.visibilityRatio !== null &&
      entry.visibilityRatio < 1
    ) {
      flags.push({
        kind: 'obscured',
        target,
        detail: `visibility ratio ${entry.visibilityRatio}`,
      })
    }
  }
  for (const row of screenLayout) {
    if (row.rect === null || row.clipped) {
      flags.push({
        kind: 'clipped',
        target: row.nodeId,
        detail: row.rect === null ? 'outside frustum (rect null)' : 'partially outside frustum',
      })
    }
  }

  const markerStatic = sameSample(
    outcome.spatialMarkerFrame0,
    outcome.spatialMarkerFrame12,
  )
  const forearmAnimated = !sameSample(
    outcome.spatialForearmFrame0,
    outcome.spatialForearmFrame12,
  )
  if (forearmAnimated) {
    flags.push({
      kind: 'animated-group',
      target: 'example-forearm',
      detail: 'clip example-spin moves the forearm group between frames 0 and 12',
    })
  }

  const glb = parseGlbJson(outcome.glbBytes)
  const nodeNames: string[] = (glb.nodes ?? [])
    .map((node: Record<string, any>) => node.name)
    .filter((name: unknown): name is string => typeof name === 'string')
  const animationNames: string[] = (glb.animations ?? [])
    .map((animation: Record<string, any>) => animation.name)
    .filter((name: unknown): name is string => typeof name === 'string')
  const materialNames: string[] = (glb.materials ?? [])
    .map((material: Record<string, any>) => material.name)
    .filter((name: unknown): name is string => typeof name === 'string')

  return {
    schemaVersion: 1,
    kind: 'battle-review-report',
    measured: {
      cameraImages,
      silhouettes: visibility,
      screenLayout,
      counts,
      endpointEquality: { markerStatic, forearmAnimated },
      signedClipTargets: [
        {
          nodeId: 'example-forearm',
          frame: 0,
          worldPivot: outcome.spatialForearmFrame0.worldPivot,
          basis: outcome.spatialForearmFrame0.basis,
        },
        {
          nodeId: 'example-forearm',
          frame: 12,
          worldPivot: outcome.spatialForearmFrame12.worldPivot,
          basis: outcome.spatialForearmFrame12.basis,
        },
        {
          nodeId: 'example-marker',
          frame: 0,
          worldPivot: outcome.spatialMarkerFrame0.worldPivot,
          basis: outcome.spatialMarkerFrame0.basis,
        },
        {
          nodeId: 'example-marker',
          frame: 12,
          worldPivot: outcome.spatialMarkerFrame12.worldPivot,
          basis: outcome.spatialMarkerFrame12.basis,
        },
      ],
      nativeProof: {
        byteLength: outcome.snapshotBytes.byteLength,
        sha256: hashBytes(outcome.snapshotBytes),
      },
      glbProof: {
        byteLength: outcome.glbBytes.byteLength,
        sha256: hashBytes(outcome.glbBytes),
        nodes: nodeNames,
        animations: animationNames,
        materials: materialNames,
      },
    },
    flags,
    reviewerScores: {
      criteria: scoringSheet.criteria.map((criterion) => ({
        id: criterion.id,
        label: criterion.label,
        verdict: null,
      })),
      requiredReviews: [...scoringSheet.requiredReviews],
      checks: scoringSheet.checks.map((check) => ({
        id: check.id,
        label: check.label,
        ...(check.expected === undefined ? {} : { expected: check.expected }),
        verdict: null as null,
      })),
    },
  }
}
