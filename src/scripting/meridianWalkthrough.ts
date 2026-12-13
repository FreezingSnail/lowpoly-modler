import type { EditorSession } from '../editor/session'
import { EditorSession as EditorSessionClass } from '../editor/session'
import { decodeProjectArchive } from '../storage/projectArchive'
import { sha256HexDigest, type LiveEditorApi } from './liveEditorApi'
import type { MeridianRecipeOutcome } from './meridianRecipe'
import {
  buildBattleReviewReport,
  collectBattleReviewEvidence,
  parseGlbJson,
  type BattleReviewFlag,
  type BattleReviewReport,
} from './battleReport'
import scoringSheetJson from '../../scripts/benchmark/meridian-scoring-sheet.json'
import runSpecJson from '../../scripts/benchmark/meridian-run-spec.json'

/**
 * B04 source-free Meridian walkthrough and comparison.
 *
 * Publishes the measured report for a second-operator run: it compares
 * the new run against the B01 historical baseline, accounts for every
 * required review view (front, three-quarter, end, isolated craft,
 * registered quarter-cycle), verifies native reload from the snapshot
 * bytes, and verifies GLB motion from the exported animation channels.
 * It reuses the B02 recipe session machinery and the B03 battle report
 * by call; B01 recorder summaries are carried through unmodified.
 *
 * The creating session is the disposable blank recipe project only:
 * the B02 blank-session guard runs before the recipe, so a personal
 * project can never be replaced here. Battle-content verdicts stay
 * with the human reviewer (`reviewerScores`, all null); measured
 * pipeline checks are reported separately and never inflate a tiny
 * fixture into battle-content proof.
 */

export interface WalkthroughHistoricalBaseline {
  parts: number | null
  groups: number | null
  faces: number | null
  clipFrames: number | null
  clipFps: number | null
  latencyMs: number | null
  totalCalls: number | null
  note?: string
}

export interface WalkthroughReloadEvidence {
  verified: boolean
  byteLength: number
  sha256: string | null
  parts: number
  groups: number
  clips: number
  textures: number
  paintReopened: boolean
  facesStructurallyValid: boolean
}

export interface WalkthroughGlbAnimation {
  name: string | null
  maxTimeSeconds: number | null
  channels: Array<{ targetNode: string | null; targetPath: string | null }>
}

export interface MeridianWalkthroughEvidence {
  battleReport: BattleReviewReport
  frameCompareCells: Array<{ frame?: number }>
  clip: { id: string; endFrame: number } | null
  endView: { png: string; width: number; height: number } | null
  isolatedRenders: Array<{
    nodeId: string
    png: string
    width: number
    height: number
  }>
  reload: WalkthroughReloadEvidence
  glbMotion: { animations: WalkthroughGlbAnimation[] }
  prompt: { chars: number; sha256: string | null }
  historical: WalkthroughHistoricalBaseline
  recipeSummary: unknown
}

export interface WalkthroughRequiredView {
  id: string
  present: boolean
  evidence: string
  sha256: string | null
}

export interface WalkthroughBriefCheck {
  id: string
  label: string
  expected?: string
  measuredStatus: 'pass' | 'fail' | 'not-applicable-fixture'
  detail: string
}

export interface MeridianWalkthroughReport {
  schemaVersion: 1
  kind: 'meridian-walkthrough-report'
  run: {
    boundary: string
    prompt: { source: string; chars: number; sha256: string | null }
  }
  runMetrics: { summary: unknown } | null
  baselineComparison: {
    historical: WalkthroughHistoricalBaseline
    measured: {
      parts: number
      groups: number
      faces: number
      clips: number
      clipFrames: number | null
      clipFps: number | null
    }
    ratiosToHistorical: {
      parts: number | null
      groups: number | null
      faces: number | null
      clipFrames: number | null
    }
    unavailable: string[]
  }
  requiredViews: WalkthroughRequiredView[]
  nativeReload: WalkthroughReloadEvidence
  glbMotion: { animations: WalkthroughGlbAnimation[] }
  briefChecks: WalkthroughBriefCheck[]
  flags: Array<BattleReviewFlag | { kind: string; target: string; detail: string }>
  reviewerScores: BattleReviewReport['reviewerScores']
  limitations: string[]
  verdict: {
    requiredViewsComplete: boolean
    nativeReloadVerified: boolean
    glbMotionVerified: boolean
    pipelineVerifiable: boolean
    battleContentVerified: false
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

function pngHash(png: string): string {
  return hashBytes(decodeBase64(png))
}

function verifyNativeReload(snapshotBytes: Uint8Array): WalkthroughReloadEvidence {
  const base: WalkthroughReloadEvidence = {
    verified: false,
    byteLength: snapshotBytes.byteLength,
    sha256: snapshotBytes.byteLength > 0 ? hashBytes(snapshotBytes) : null,
    parts: 0,
    groups: 0,
    clips: 0,
    textures: 0,
    paintReopened: false,
    facesStructurallyValid: false,
  }
  try {
    const decoded = decodeProjectArchive(snapshotBytes)
    // Constructing a fresh session validates the reloaded document
    // through the same boundary a reopened project crosses.
    new EditorSessionClass(decoded)
    const facesValid = decoded.parts.every((part) => {
      const vertexIds = new Set(part.mesh.vertices.map((vertex) => vertex.id))
      return part.mesh.faces.every((face) =>
        face.vertexIds.every((vertexId) => vertexIds.has(vertexId)),
      )
    })
    const paintReopened =
      decoded.textures.length > 0 &&
      decoded.parts.some((part) =>
        part.mesh.faces.some(
          (face) => face.textureId !== null && face.slot !== null,
        ),
      )
    return {
      ...base,
      verified: true,
      parts: decoded.parts.length,
      groups: decoded.groups.length,
      clips: decoded.clips.length,
      textures: decoded.textures.length,
      paintReopened,
      facesStructurallyValid: facesValid,
    }
  } catch {
    return base
  }
}

function readGlbMotion(glbBytes: Uint8Array): { animations: WalkthroughGlbAnimation[] } {
  const glb = parseGlbJson(glbBytes)
  const nodes = (glb.nodes ?? []) as Array<Record<string, any>>
  const accessors = (glb.accessors ?? []) as Array<Record<string, any>>
  const animations = ((glb.animations ?? []) as Array<Record<string, any>>).map(
    (animation) => {
      const samplers = (animation.samplers ?? []) as Array<Record<string, any>>
      let maxTimeSeconds: number | null = null
      for (const sampler of samplers) {
        const input = accessors[sampler.input as number]
        const max = input?.max?.[0]
        if (typeof max === 'number' && Number.isFinite(max)) {
          maxTimeSeconds = Math.max(maxTimeSeconds ?? 0, max)
        }
      }
      const channels = ((animation.channels ?? []) as Array<Record<string, any>>).map(
        (channel) => {
          const target = channel.target ?? {}
          const nodeIndex = target.node as number | undefined
          return {
            targetNode:
              nodeIndex !== undefined && nodes[nodeIndex]?.name !== undefined
                ? String(nodes[nodeIndex].name)
                : null,
            targetPath:
              target.path !== undefined ? String(target.path) : null,
          }
        },
      )
      return {
        name: animation.name !== undefined ? String(animation.name) : null,
        maxTimeSeconds,
        channels,
      }
    },
  )
  return { animations }
}

interface RenderResultLike {
  png: string
  width: number
  height: number
}

export async function collectMeridianWalkthroughEvidence(
  api: Pick<LiveEditorApi, 'renderScene' | 'inspectDetails'>,
  session: EditorSession,
  outcome: MeridianRecipeOutcome,
  options: { recipeSummary?: unknown } = {},
): Promise<MeridianWalkthroughEvidence> {
  const battleEvidence = await collectBattleReviewEvidence(api, session, outcome)
  const battleReport = buildBattleReviewReport(battleEvidence)
  const revision = session.revision
  const document = session.document

  // End view: committed 'right' preset orbit (yaw -90, tilt 0) rendered
  // as a single physical view; there is no dedicated end preset.
  const endResult = (await api.renderScene({
    baseRevision: revision,
    cameraMode: 'physical',
    yawDegrees: -90,
    tiltDegrees: 0,
    width: 128,
    height: 128,
  } as never)) as unknown as RenderResultLike

  // Isolated craft: one physical render per part with V05 isolation.
  const isolatedRenders: MeridianWalkthroughEvidence['isolatedRenders'] = []
  for (const part of document.parts) {
    const result = (await api.renderScene({
      baseRevision: revision,
      cameraMode: 'physical',
      yawDegrees: 0,
      tiltDegrees: -20,
      width: 128,
      height: 128,
      isolateNodeIds: [part.id],
    } as never)) as unknown as RenderResultLike & {
      isolatedNodeIds?: string[]
    }
    if (result.isolatedNodeIds?.includes(part.id)) {
      isolatedRenders.push({
        nodeId: part.id,
        png: result.png,
        width: result.width,
        height: result.height,
      })
    }
  }

  const clip = document.clips[0] ?? null
  const promptText = String(
    (runSpecJson as unknown as { prompt?: unknown }).prompt ?? '',
  )
  const scoring = scoringSheetJson as unknown as {
    historicalBaseline?: WalkthroughHistoricalBaseline
  }

  return {
    battleReport,
    frameCompareCells: battleEvidence.frameCompare.cells,
    clip: clip ? { id: clip.id, endFrame: clip.endFrame } : null,
    endView: { png: endResult.png, width: endResult.width, height: endResult.height },
    isolatedRenders,
    reload: verifyNativeReload(outcome.snapshotBytes),
    glbMotion: readGlbMotion(outcome.glbBytes),
    prompt: {
      chars: promptText.length,
      sha256: promptText.length > 0 ? hashBytes(new TextEncoder().encode(promptText)) : null,
    },
    historical: scoring.historicalBaseline ?? {
      parts: null,
      groups: null,
      faces: null,
      clipFrames: null,
      clipFps: null,
      latencyMs: null,
      totalCalls: null,
    },
    recipeSummary: options.recipeSummary ?? null,
  }
}

function ratio(measured: number, historical: number | null): number | null {
  return historical === null || historical === 0 ? null : measured / historical
}

export function buildMeridianWalkthroughReport(
  evidence: MeridianWalkthroughEvidence,
): MeridianWalkthroughReport {
  const { battleReport, historical, reload, glbMotion } = evidence
  const counts = battleReport.measured.counts
  const images = new Map(
    battleReport.measured.cameraImages.map((image) => [image.label, image]),
  )

  const quarterFrame =
    evidence.clip !== null && evidence.clip.endFrame % 4 === 0
      ? evidence.clip.endFrame / 4
      : null
  const quarterPresent =
    quarterFrame !== null &&
    evidence.frameCompareCells.some((cell) => cell.frame === quarterFrame)

  const isolated =
    evidence.isolatedRenders.length > 0 ? evidence.isolatedRenders[0]! : null

  const requiredViews: WalkthroughRequiredView[] = [
    {
      id: 'front',
      present: images.has('viewA'),
      evidence: 'B02 physical viewA (yaw 0) camera image',
      sha256: images.get('viewA')?.sha256 ?? null,
    },
    {
      id: 'three-quarter',
      present: images.has('viewB'),
      evidence: 'B02 physical viewB (yaw 45) camera image',
      sha256: images.get('viewB')?.sha256 ?? null,
    },
    {
      id: 'end',
      present: evidence.endView !== null,
      evidence: "physical yaw -90 render (committed 'right' preset orbit)",
      sha256: evidence.endView ? pngHash(evidence.endView.png) : null,
    },
    {
      id: 'isolated-craft',
      present: isolated !== null,
      evidence:
        isolated !== null
          ? `${evidence.isolatedRenders.length} V05-isolated physical render(s); first: ${isolated.nodeId}`
          : 'no isolated render recorded',
      sha256: isolated ? pngHash(isolated.png) : null,
    },
    {
      id: 'registered-quarter-cycle',
      present: quarterPresent && images.has('frame-compare'),
      evidence:
        quarterFrame !== null
          ? `V04 frame-compare cells under one camera incl. quarter-cycle frame ${quarterFrame} of ${evidence.clip?.endFrame ?? '?'}`
          : 'no quarter-cycle frame recorded',
      sha256: images.get('frame-compare')?.sha256 ?? null,
    },
  ]

  const unavailable = Object.entries(historical)
    .filter(([, value]) => value === null)
    .map(([key]) => key)

  const animatedTargets = [
    ...new Set(
      glbMotion.animations.flatMap((animation) =>
        animation.channels
          .map((channel) => channel.targetNode)
          .filter((name): name is string => name !== null),
      ),
    ),
  ]
  const glbMotionVerified =
    glbMotion.animations.length > 0 &&
    glbMotion.animations.every(
      (animation) =>
        animation.maxTimeSeconds !== null && animation.maxTimeSeconds > 0,
    ) &&
    animatedTargets.length > 0

  const stationOnlyMotion =
    animatedTargets.length === 1 &&
    battleReport.measured.endpointEquality.forearmAnimated &&
    battleReport.measured.endpointEquality.markerStatic

  const fixtureDetail =
    'deterministic recipe fixture, not a battle recreation; battle-content count is a reviewer check, never inferred from the fixture'

  const briefChecks: WalkthroughBriefCheck[] =
    battleReport.reviewerScores.checks.map((rawCheck) => {
      const { verdict: _verdict, ...check } = rawCheck
      switch (check.id) {
        case 'station-only-motion':
          return {
            ...check,
            measuredStatus: stationOnlyMotion ? 'pass' : 'fail',
            detail: stationOnlyMotion
              ? `exactly one GLB-animated target (${animatedTargets[0]}); static marker pose unchanged between sampled frames`
              : `GLB animated targets: ${animatedTargets.join(', ') || 'none'}; endpoint equality ${JSON.stringify(battleReport.measured.endpointEquality)}`,
          }
        case 'closure':
          return {
            ...check,
            measuredStatus: reload.facesStructurallyValid ? 'pass' : 'fail',
            detail:
              'structural closure proxy: every face references in-range vertices after native reload (not a manifold audit)',
          }
        case 'reopenable-paint':
          return {
            ...check,
            measuredStatus: reload.verified && reload.paintReopened ? 'pass' : 'fail',
            detail: reload.paintReopened
              ? 'painted face texture slot survives native reload decode'
              : 'no mapped paint survived reload verification',
          }
        default:
          return {
            ...check,
            measuredStatus: 'not-applicable-fixture',
            detail: fixtureDetail,
          }
      }
    })

  const flags: MeridianWalkthroughReport['flags'] = [...battleReport.flags]
  for (const view of requiredViews) {
    if (!view.present) {
      flags.push({
        kind: 'missing-required-view',
        target: view.id,
        detail: `required review view ${view.id} has no recorded evidence`,
      })
    }
  }
  if (!reload.verified) {
    flags.push({
      kind: 'reload-failed',
      target: 'native-snapshot',
      detail: 'snapshot bytes did not decode into a valid fresh session document',
    })
  }
  if (!glbMotionVerified) {
    flags.push({
      kind: 'glb-motion-unverified',
      target: 'glb-export',
      detail: 'exported GLB carries no animation with a positive-duration channel',
    })
  }

  const requiredViewsComplete = requiredViews.every((view) => view.present)

  return {
    schemaVersion: 1,
    kind: 'meridian-walkthrough-report',
    run: {
      boundary:
        'Public MCP tools and released instructions only, on a disposable clean scene (B02 blank-session guard inherited); no repo source or custom viewer during creation; personal projects never opened or mutated.',
      prompt: {
        source: 'scripts/benchmark/meridian-run-spec.json',
        chars: evidence.prompt.chars,
        sha256: evidence.prompt.sha256,
      },
    },
    runMetrics:
      evidence.recipeSummary === null || evidence.recipeSummary === undefined
        ? null
        : { summary: evidence.recipeSummary },
    baselineComparison: {
      historical,
      measured: {
        parts: counts.parts,
        groups: counts.groups,
        faces: counts.faces,
        clips: counts.clips,
        clipFrames: evidence.clip?.endFrame ?? null,
        // The document stores no fps; 24 fps is the benchmark convention
        // for the historical baseline only, so measured fps stays null.
        clipFps: null,
      },
      ratiosToHistorical: {
        parts: ratio(counts.parts, historical.parts),
        groups: ratio(counts.groups, historical.groups),
        faces: ratio(counts.faces, historical.faces),
        clipFrames: ratio(evidence.clip?.endFrame ?? 0, historical.clipFrames),
      },
      unavailable,
    },
    requiredViews,
    nativeReload: reload,
    glbMotion,
    briefChecks,
    flags,
    reviewerScores: battleReport.reviewerScores,
    limitations: [
      'Deterministic recipe fixture (rotating example group, painted cylinder, static marker), not a full battle recreation; a second operator following the published B04 walkthrough with the original prompt produces the battle-content evidence.',
      'Historical latency and total calls are unavailable (null) and are never inferred from revision differences.',
      "The end view uses the committed 'right' preset orbit (yaw -90); no dedicated end preset exists.",
      'Closure is measured structurally (in-range face vertices after reload), not by a manifold audit.',
      'Measured clip fps is null: the document stores endFrame only; GLB sampler maxTime carries the exported duration.',
      'Reviewer verdicts in reviewerScores remain null pending human review of the battle content.',
    ],
    verdict: {
      requiredViewsComplete,
      nativeReloadVerified: reload.verified,
      glbMotionVerified,
      pipelineVerifiable: requiredViewsComplete && reload.verified && glbMotionVerified,
      battleContentVerified: false,
    },
  }
}
