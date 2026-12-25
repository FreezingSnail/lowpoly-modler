/**
 * X12 trial: compact, read-only summary of the output the selected exporter
 * will actually produce, derived from the SAME resolved settings the export
 * dialogs use — nothing here re-derives a rule the exporters decide
 * differently:
 *
 * - Camera: `outputCameraIdOf` (presentation) gated on the saved-camera list
 *   exactly as GifExportDialog does, then `initialGifSourceValue` /
 *   `resolveGifSourceSelection` (gifDialogModel) for the label and the
 *   deleted-camera fallback ("Current view", else legacy Fit).
 * - GIF clip/range/cadence/duration: `planGifExport` (export/gifPlan) with
 *   the dialog's initial clip rule (active clip if it still exists, else the
 *   first clip) and initial range (0 .. clip.endFrame). Overrides mirror the
 *   dialog's editable settings.
 * - GLB modes/clips/disabled reasons: `buildGlbExportPlan`,
 *   `defaultGlbLibrarySelection`, `canExportGlb` and `glbExportRequest`
 *   (glbExportDialogModel) — the exact helpers GlbExportDialog calls.
 *
 * Pure: no exporter, renderer, dialog or session state is touched, so
 * rendering the summary cannot move the current frame/camera or produce a
 * file. Dialog cancellation / return-to-Animate behavior is untouched.
 *
 * Scope (X12 trial, retained-with-revisions): the Render-bar summary
 * previews GIF — the camera/range-sensitive format. Other exporters resolve
 * inside their dialogs (GLB mode is chosen there), so the GLB branches
 * below are retained and tested for fidelity with those dialog helpers but
 * are not yet rendered by the bar; they exist for a future format selector.
 * There is no production still exporter with a named camera, so no
 * fabricated still format is offered here.
 */

import type { ProjectDocument } from '../editor/document'
import { ANIMATION_FPS } from '../editor/animationTypes'
import { tryResolveClipFps } from '../editor/clipClock'
import {
  DEFAULT_GIF_ALPHA_POLICY,
  DEFAULT_GIF_DIRECTION,
  DEFAULT_GIF_EXPORT_SIZE,
  DEFAULT_GIF_FRAME_STEP,
  DEFAULT_GIF_PALETTE_BUDGET,
  DEFAULT_GIF_SPEED,
  gifFpsForFrameStep,
  planGifExport,
  type GifExportPlan,
} from '../export/gifPlan'
import type { ShotCameraPose } from '../export/shotResolution'
import {
  buildGlbDeliveryCheck,
  buildGlbExportPlan,
  canExportGlb,
  defaultGlbLibrarySelection,
  glbExportRequest,
  type GameDeliveryCheckResult,
  type GameDeliveryLimits,
} from './glbExportDialogModel'
import {
  initialGifSourceValue,
  resolveGifSourceSelection,
} from './gifDialogModel'
import { outputCameraIdOf } from './namedCameraPicker'

export type ExportSummaryFormat =
  | 'gif'
  | 'glb-model-only'
  | 'glb-model-with-animations'
  | 'glb-animation-library'

export interface ExportSummaryField {
  readonly id: string
  readonly label: string
  readonly value: string
}

export interface ExportSummaryInput {
  readonly document: ProjectDocument
  readonly format: ExportSummaryFormat
  /** Active animation clip id (animationWorkspace snapshot), or null. */
  readonly activeClipId?: string | null
  /** A frozen viewport camera exists (as GifExportDialog's snapshot checks). */
  readonly viewportAvailable?: boolean
  readonly hiddenPartIds?: ReadonlySet<string>
  /** GIF-only overrides mirroring the GIF dialog's editable settings. */
  readonly gif?: {
    readonly width?: number
    readonly height?: number
    readonly startFrame?: number
    readonly endFrame?: number
    readonly frameStep?: number
    readonly speed?: number
  }
  /** Library clip selection override (defaults to every eligible clip). */
  readonly glbLibraryClipIds?: readonly string[]
  /** R6 delivery limits (incl. maxTriangles/maxMaterials/maxTextures). */
  readonly deliveryLimits?: GameDeliveryLimits
  /** Raw dialog-style delivery limit strings; invalid fields are named, not dropped. */
  readonly deliveryRawLimits?: { maxSpan?: string; maxMeshes?: string; maxSurfaces?: string; maxTriangles?: string; maxMaterials?: string; maxTextures?: string }
  /**
   * Explicit return destination label from `renderReturnDestinationLabel`
   * (WorkspaceBar) — e.g. "Animate" when Render was entered from Animate.
   */
  readonly returnDestinationLabel?: string
}

export interface ExportSummary {
  readonly format: ExportSummaryFormat
  readonly label: string
  readonly fields: readonly ExportSummaryField[]
  /** Compact one-line rendering of {@link fields}. */
  readonly text: string
  /** Why the exporter would refuse, or null when it would run. */
  readonly disabledReason: string | null
  readonly returnDestinationLabel: string | null
  /** Resolved camera label for camera-bearing formats, else null. */
  readonly cameraLabel: string | null
  /** Resolved GIF plan when the gif format validates, else null. */
  readonly gifPlan: GifExportPlan | null
  /** Resolved GLB clip ids for animation-bearing GLB modes, else null. */
  readonly glbClipIds: readonly string[] | null
  /** Resolved GLB serializer profile (S6); null/omitted for GIF. */
  readonly glbProfile?: 'rigid' | 'skeletal' | null
  /** Skeletal library gate note (S6); null for rigid/GIF summaries. */
  readonly glbLibraryGateNote?: string | null
  /** R6 shared delivery-check result for GLB formats, else null (GIF). */
  readonly gameDelivery?: GameDeliveryCheckResult | null
}

/** Dialog's initial clip rule (GifExportDialog `initialClipId`). */
export function initialExportClipId(
  document: ProjectDocument,
  activeClipId: string | null | undefined,
): string {
  if (
    activeClipId !== null &&
    activeClipId !== undefined &&
    document.clips.some((clip) => clip.id === activeClipId)
  ) {
    return activeClipId
  }
  return document.clips[0]?.id ?? ''
}

/**
 * Camera label resolution shared with the GIF dialog: explicit output
 * camera (when it still exists) wins; a deleted output camera id falls back
 * to the current view, then legacy Fit — exactly `initialGifSourceValue` +
 * `resolveGifSourceSelection` as GifExportDialog composes them.
 */
function resolveCameraLabel(
  input: ExportSummaryInput,
  clipId: string,
): string {
  const { document } = input
  const cameras = document.cameras ?? []
  const explicitId = outputCameraIdOf(document)
  const initialOutputCameraId =
    explicitId !== null && cameras.some((camera) => camera.id === explicitId)
      ? explicitId
      : null
  const viewportAvailable = input.viewportAvailable ?? false
  const value = initialGifSourceValue(viewportAvailable, initialOutputCameraId)
  const clip =
    document.clips.find((candidate) => candidate.id === clipId) ?? null
  // Only presence (non-null) is consulted for the summary label; the dialog
  // itself passes the frozen pose to the capture renderer.
  const viewport = (viewportAvailable ? {} : null) as ShotCameraPose | null
  return resolveGifSourceSelection(value, { cameras, viewport, clip }).label
}

function summarize(
  format: ExportSummaryFormat,
  label: string,
  fields: ExportSummaryField[],
  rest: Omit<ExportSummary, 'format' | 'label' | 'fields' | 'text'>,
): ExportSummary {
  return {
    format,
    label,
    fields,
    text: fields.map((field) => `${field.label}: ${field.value}`).join(' · '),
    ...rest,
  }
}

/** Resolve the intended output for one format. Pure; never mutates input. */
export function resolveExportSummary(
  input: ExportSummaryInput,
): ExportSummary {
  const { document, format } = input
  const returnDestinationLabel = input.returnDestinationLabel ?? null
  const clipId = initialExportClipId(document, input.activeClipId)

  if (format === 'gif') {
    const cameraLabel = resolveCameraLabel(input, clipId)
    if (document.clips.length === 0) {
      // GifExportDialog's exact no-clip copy.
      return summarize('gif', 'GIF', [
        { id: 'camera', label: 'Camera', value: cameraLabel },
        { id: 'clip', label: 'Clip', value: 'none' },
      ], {
        disabledReason:
          'This project has no animation clips. Create a clip, then export a GIF.',
        returnDestinationLabel,
        cameraLabel,
        gifPlan: null,
        glbClipIds: null,
        gameDelivery: null,
      })
    }
    try {
      // Explicit dialog-initial arguments, mirroring GifExportDialog's
      // planGifExport call at open (no shotPlan): 512² transparent, repeat =
      // clip.loop, step 1 with fps derived from the step, range 0..endFrame,
      // speed 1, forward, high palette, no dither, binary alpha. Overrides
      // mirror the dialog's editable settings.
      const clip = document.clips.find((c) => c.id === clipId)
      const frameStep = input.gif?.frameStep ?? DEFAULT_GIF_FRAME_STEP
      const plan = planGifExport(document, clipId, {
        width: input.gif?.width ?? DEFAULT_GIF_EXPORT_SIZE,
        height: input.gif?.height ?? DEFAULT_GIF_EXPORT_SIZE,
        background: { kind: 'transparent' },
        repeat: clip?.loop ?? false,
        frameStep,
        fps: gifFpsForFrameStep(frameStep, tryResolveClipFps(clip ?? {}) ?? ANIMATION_FPS),
        startFrame: input.gif?.startFrame ?? 0,
        endFrame: input.gif?.endFrame ?? clip?.endFrame ?? 0,
        speed: input.gif?.speed ?? DEFAULT_GIF_SPEED,
        direction: DEFAULT_GIF_DIRECTION,
        paletteBudget: DEFAULT_GIF_PALETTE_BUDGET,
        dither: false,
        alphaPolicy: DEFAULT_GIF_ALPHA_POLICY,
      }, input.hiddenPartIds ?? new Set<string>())
      return summarize('gif', 'GIF', [
        { id: 'camera', label: 'Camera', value: cameraLabel },
        { id: 'clip', label: 'Clip', value: plan.clip.name },
        {
          id: 'range',
          label: 'Frames',
          value: `${plan.startFrame}–${plan.endFrame} (step ${plan.frameStep})`,
        },
        {
          id: 'cadence',
          label: 'Cadence',
          value: `${plan.fps} fps · ${plan.frameCount} frames`,
        },
        {
          id: 'duration',
          label: 'Duration',
          value: `${plan.durationSeconds.toFixed(2)}s`,
        },
        {
          id: 'repeat',
          label: 'Repeat',
          value: plan.repeat ? 'loops' : 'plays once',
        },
        {
          id: 'resolution',
          label: 'Resolution',
          value: `${plan.width} × ${plan.height}`,
        },
      ], {
        disabledReason: null,
        returnDestinationLabel,
        cameraLabel,
        gifPlan: plan,
        glbClipIds: null,
        gameDelivery: null,
      })
    } catch (error) {
      const clipName =
        document.clips.find((c) => c.id === clipId)?.name ?? clipId
      return summarize('gif', 'GIF', [
        { id: 'camera', label: 'Camera', value: cameraLabel },
        { id: 'clip', label: 'Clip', value: clipName },
      ], {
        disabledReason:
          error instanceof Error
            ? error.message
            : 'Invalid GIF export settings.',
        returnDestinationLabel,
        cameraLabel,
        gifPlan: null,
        glbClipIds: null,
        gameDelivery: null,
      })
    }
  }

  // GLB formats: camera is not a GLB export field, so it is omitted; clip
  // fields follow the chosen mode via the dialog's own plan helpers.
  const plan = buildGlbExportPlan(document)
  if (format === 'glb-model-only') {
    return summarize('glb-model-only', 'GLB · Model Only', [
      { id: 'mode', label: 'Model', value: 'rest pose, no clips' },
      { id: 'profile', label: 'Profile', value: plan.profile },
    ], {
      disabledReason: canExportGlb(plan, 'model-only', [])
        ? null
        : plan.rigProblems.join('; ') || 'GLB export is unavailable.',
      returnDestinationLabel,
      cameraLabel: null,
      gifPlan: null,
      glbClipIds: null,
      glbProfile: plan.profile,
      glbLibraryGateNote: plan.libraryGateNote,
      gameDelivery: buildGlbDeliveryCheck(document, { mode: 'model-only', limits: input.deliveryLimits, rawLimits: input.deliveryRawLimits }),
    })
  }
  if (format === 'glb-model-with-animations') {
    const clipNames = plan.clipRows
      .filter((row) => row.runtimeName !== null)
      .map((row) => row.clipName)
    return summarize(
      'glb-model-with-animations',
      'GLB · Model + Animations',
      [
        { id: 'mode', label: 'Model', value: 'rest pose + every nonempty clip' },
        { id: 'profile', label: 'Profile', value: plan.profile },
        {
          id: 'clips',
          label: 'Clips',
          value: clipNames.length > 0 ? clipNames.join(', ') : 'none',
        },
      ],
      {
        disabledReason: canExportGlb(plan, 'model-with-animations', [])
          ? null
          : plan.rigProblems.join('; ') || 'GLB export is unavailable.',
        returnDestinationLabel,
        cameraLabel: null,
        gifPlan: null,
        glbClipIds: clipNames.length > 0 ? plan.clipRows.filter((r) => r.runtimeName !== null).map((r) => r.clipId) : [],
        glbProfile: plan.profile,
        glbLibraryGateNote: plan.libraryGateNote,
        gameDelivery: buildGlbDeliveryCheck(document, { mode: 'model-with-animations', limits: input.deliveryLimits, rawLimits: input.deliveryRawLimits }),
      },
    )
  }
  const selected =
    input.glbLibraryClipIds ?? defaultGlbLibrarySelection(plan)
  const request = glbExportRequest(plan, 'animation-library', selected)
  const selectedNames = plan.clipRows
    .filter((row) => request.clipIds?.includes(row.clipId))
    .map((row) => row.clipName)
  return summarize('glb-animation-library', 'GLB · Animation Library', [
    { id: 'mode', label: 'Rig only', value: plan.profile === 'skeletal' ? 'mesh-free skin-declared joints + clips (no geometry)' : 'no meshes or materials' },
    { id: 'profile', label: 'Profile', value: plan.profile },
    {
      id: 'clips',
      label: 'Clips',
      value: selectedNames.length > 0 ? selectedNames.join(', ') : 'none selected',
    },
  ], {
    disabledReason: canExportGlb(plan, 'animation-library', selected)
      ? null
      : plan.rigProblems.length > 0
        ? plan.rigProblems.join('; ')
        : 'Select at least one eligible clip for an animation library.',
    returnDestinationLabel,
    cameraLabel: null,
    gifPlan: null,
    glbClipIds: request.clipIds ?? [],
    glbProfile: plan.profile,
    glbLibraryGateNote: plan.libraryGateNote,
      gameDelivery: buildGlbDeliveryCheck(document, { mode: 'animation-library', limits: input.deliveryLimits, rawLimits: input.deliveryRawLimits, selectedClipIds: selected }),
  })
}
