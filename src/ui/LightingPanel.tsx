/**
 * Accessible lighting panel (P01), continuous-edit gestures (P03).
 *
 * One disclosure consolidating the former toolbar Light group, glow and
 * the dithered-lighting toggle. Sections: Shading, Sun, Ambient, Points,
 * plus the opt-in Cinematic lamps (R04), Local fog (R07, 3.21),
 * Cinematic tone (R05, 3.14) and Seeded particles (R10, 3.24) sections
 * rendered only when their props are supplied.
 * Open state is local to this component (transient, never persisted);
 * committed values are controlled by App via `patchPresentation`.
 * Escape closes the panel and returns focus to the disclosure toggle.
 * All existing data hooks, aria labels, limits and disabled states are
 * preserved verbatim from the toolbar group.
 *
 * Continuous controls (colours, intensities, direction components,
 * point range/position XYZ, brightness sliders) stage patches through the shared
 * `LightGestureController` when the caller supplies one: samples preview
 * via uniforms only (≤1 per frame, no document writes), numeric drafts
 * commit on Enter/blur, sliders commit on release, and Escape/window
 * blur/pointercancel/lost capture/unmount cancel back to the committed
 * rig. Without a controller the panel keeps the legacy
 * patch-per-change behaviour. Discrete actions (toggles, add/remove,
 * resets) patch immediately and cancel any active gesture first.
 *
 * The session-only Helpers toggle (L03) reflects `helpersVisible`
 * when the caller controls it; without the prop the panel keeps its
 * own session-local state (never persisted) so the toggle still
 * works before the caller lifts the state (the viewport sun overlay
 * visibility is driven by the same lifted state).
 *
 * The Sun section also mounts the spherical `SunControl` editor
 * (azimuth/elevation inputs, L03) beside the legacy XYZ fields; both
 * write the same authored direction, and sun samples stage through
 * the same P03 gesture controller under the `sun-direction` owner.
 * The L05 camera-lock toggle converts the saved vector with the
 * click-time camera quaternion only (one atomic patch); XYZ/angle
 * edits always maintain the direction in its saved basis.
 *
 * The Shading section also exposes the five shading looks (Flat,
 * Retro, Balanced, Fine, Cel — P04): preset clicks are immediate
 * atomic patches over the enabled flag + complete grain record
 * (Flat writes only the flag, preserving the authored profile on
 * Off), a distinct Legacy reset enables lighting and clears grain,
 * and divergence from every preset derives Custom. The Light rig
 * section (L06) applies the five world-space rig presets as one
 * atomic patch over the sun, its space and the ambient only — point
 * lights, glow, background/camera and the shading profile are never
 * touched, and light Retro stays distinct from shading Retro. The
 * selected rig is derived from the committed values (any manual sun
 * or ambient edit, or a camera lock, derives Custom; point/grain
 * edits do not), and Reset rig clears just sun/ambient/space back to
 * the legacy defaults (ambient floor restored). Grain size
 * (logical px), strength (percent) and bands edit through the same
 * P03 gesture as the light sliders: number field and range slider
 * share one patch builder per field, so keyboard and pointer agree
 * at the endpoints; invalid text cancels on finish with no history.
 */

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import type {
  CinematicToneRecord,
  ContactAORecord,
  GrainRecord,
  LocalFogVolumesConfig,
  ProjectPresentationPatch,
  SeededParticlesConfig,
} from '../editor/document'
import {
  GRAIN_BANDS_RANGE,
  GRAIN_CELL_PX_RANGE,
  GRAIN_STRENGTH_PERCENT_RANGE,
  LIGHT_RIG_PRESET_IDS,
  SHADING_LOOK_PRESET_IDS,
  TYPED_LAMP_PRESET_IDS,
  activeLocalTypedLampCount,
  addPointLightPatch,
  buildTypedLampPatch,
  canAddTypedLamp,
  ambientLightPatch,
  canAddPointLight,
  directionalLightPatch,
  effectiveGrain,
  grainBandsPatch,
  grainCellPxPatch,
  grainStrengthPercentPatch,
  grainStrengthToPercent,
  hexToRgb,
  isLightingPanelEscapeKey,
  isValidGrainBands,
  isValidGrainCellPx,
  isValidGrainStrengthPercent,
  legacyShadingPatch,
  lightRigPatch,
  lightRigResetPatch,
  nextLightingPanelDisclosure,
  nextPointLightId,
  removePointLightPatch,
  resolveLightRig,
  resolveShadingLook,
  rgbToHex,
  seededParticleFieldPlaceholder,
  shadingLookPatch,
  toggleGlowPatch,
  updatePointLightPatch,
  updatePointLightPositionPatch,
  typedLampConePreview,
  withoutPointLightDrafts,
  withoutTypedLampDrafts,
  type LightRigId,
  type LocalFogConfigControlPatch,
  type LocalFogVolumeControlPatch,
  type CinematicToneControlPatch,
  type ContactAOControlPatch,
  type ContactAOBakeBadges,
  type SeededParticleEmitterControlPatch,
  type SeededParticleEmitterNumberField,
  type SeededParticlesConfigControlPatch,
  type LightRigPresetId,
  type LightingControlValues,
  type LightingPanelDisclosureState,
  type PointLightPlacementContext,
  type ShadingLookId,
  type ShadingLookPresetId,
  type TypedLampControlPatch,
  type TypedLampCreateInput,
  type TypedLampInspectionDisplayRow,
} from './lightingControls'
import {
  MAX_LOCAL_LIGHT_SLOTS,
  type TypedLightKind,
  type TypedLightRecord,
} from '../editor/typedLights'
import {
  parseLightGestureNumber,
  type LightGestureController,
  type LightGestureToken,
} from './lightGesture'
import SunControl from './SunControl'
import {
  SUN_DIRECTION_RESET_PATCH,
  sunDirectionSpaceTogglePatch,
  type SunDirectionSpace,
} from './sunDirection'

export type ArtProfilePanelTier = 'full' | 'reduced' | 'minimal'

/** Bounded R11 profile option passed to the art-profile section (3.28). */
export interface ArtProfilePanelOption {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly requiredTier: ArtProfilePanelTier
}

/** Bounded diff/downgrade/refusal preview for the selected profile. */
export interface ArtProfilePanelPreview {
  readonly profileId: string | null
  readonly diffFields: readonly string[]
  readonly downgrades: readonly string[]
  readonly refusals: readonly string[]
  readonly diagnostics: readonly string[]
}

export interface LightingPanelProps {
  values: LightingControlValues
  /** Dithered lighting master toggle (Shading section). */
  ditheredLighting: boolean
  /**
   * Authored grain profile (P04/P02), or null/omitted for the legacy
   * shading path. The caller (App) owns the committed presentation
   * and supplies `presentation.grain`; preset/derived-look state and
   * the grain fields are computed from it here.
   */
  grain?: GrainRecord | null
  /** Session editing lock; disables every control when true. */
  disabled: boolean
  onPatch: (patch: ProjectPresentationPatch) => void
  /**
   * Shared P03 gesture controller (owned by App). When supplied,
   * continuous controls preview/commit/cancel through it instead of
   * patching the document per input sample.
   */
  lightGesture?: LightGestureController
  /**
   * Read the camera placement context at the moment a point is added
   * (L02): view target + camera quaternion + visible bounds radius.
   * Read lazily per click because the camera moves without re-rendering
   * the panel. Omit/null yields the deterministic (2,2,2) fallback.
   */
  getPointLightPlacementContext?: () =>
    | PointLightPlacementContext
    | null
    | undefined
  /**
   * Authored directional basis (L05/P02): `'camera'` when the saved
   * sun is camera-locked, else `'world'`. Omitted = `'world'` (the
   * legacy absent field). The caller (App) owns the committed
   * presentation, so it supplies this from
   * `presentation.directionSpace`; the toggle itself converts with
   * the camera quaternion read from
   * `getPointLightPlacementContext` at click time (only on toggle —
   * orbit never converts or writes the document) and stores the
   * converted vector + space in one atomic patch.
   */
  directionSpace?: SunDirectionSpace
  /** Initial disclosure state (default closed). */
  initiallyOpen?: boolean
  /**
   * Session-only helpers visibility (L03). When omitted the panel
   * keeps local session state (default visible, never persisted);
   * when supplied it is controlled and changes flow back through
   * `onHelpersVisibleChange`.
   */
  helpersVisible?: boolean
  onHelpersVisibleChange?: (visible: boolean) => void
  /**
   * Selected point light for the viewport gizmo (L04), kept separate
   * from model selection. Controlled when supplied; otherwise the
   * panel keeps session-local state. Toggling a point's Select button
   * selects it (or clears it when already selected).
   */
  selectedPointLightId?: string | null
  onSelectedPointLightChange?: (id: string | null) => void
  /**
   * Typed cinematic lamps (R04, opt-in section). Rendered only when
   * `typedLights` is supplied (even empty); omitting it keeps the
   * legacy panel byte-identical. Callbacks are optional: without them
   * the section is a read-only sampled display. Hosts commit through
   * the same pure transitions as the DSL (`lampAuthoring.ts`), one
   * undo step per discrete edit.
   */
  typedLights?: readonly TypedLightRecord[]
  /** Parent/aim node choices for attach/aim selects (id + label). */
  lampNodeOptions?: readonly { id: string; label: string }[]
  /** Sampled readback rows (world direction/slot/fallback) by lamp id. */
  lampInspectionRows?: readonly TypedLampInspectionDisplayRow[]
  onCreateTypedLamp?: (input: TypedLampCreateInput) => void
  onPatchTypedLamp?: (lampId: string, patch: TypedLampControlPatch) => void
  onAttachTypedLamp?: (lampId: string, parentNodeId: string | null) => void
  onAimTypedLamp?: (lampId: string, targetNodeId: string | null) => void
  onRemoveTypedLamp?: (lampId: string) => void
  onConvertLegacyTypedLamp?: (legacyId: string, kind: 'point' | 'spot') => void
  /**
   * Sampled slot accounting for the section header (R04 repair): when
   * supplied, the header shows EVALUATED counts (keyed enabled lanes
   * applied at the sample); otherwise it shows authored counts.
   */
  lampInspectionSummary?: {
    localSlotsUsed: number
    localSlotCapacity: number
    legacyPointCount: number
  } | null
  /** Active animation clip id for light-lane keying (null = no clip). */
  lampActiveClipId?: string | null
  /** Current sample frame for light-lane keying. */
  lampSampleFrame?: number
  /** Key one light-lane property at the active sample (host commits). */
  onKeyTypedLamp?: (
    lampId: string,
    property: string,
    value: number | boolean | readonly [number, number, number],
  ) => void
  /**
   * Authored local fog volumes (R07, opt-in section). Rendered only
   * when `localFogVolumes` is supplied (even null = no config yet);
   * omitting it keeps the legacy panel byte-identical. Callbacks are
   * optional: without them the section is a read-only display. Hosts
   * recompute the whole-config patch from the current document
   * inside their session apply (one undo step, stale-safe) via the
   * `lightingControls` builders.
   */
  localFogVolumes?: LocalFogVolumesConfig | null
  onPatchLocalFogVolume?: (
    volumeId: string,
    patch: LocalFogVolumeControlPatch,
  ) => void
  onPatchLocalFogConfig?: (patch: LocalFogConfigControlPatch) => void
  /**
   * Authored cinematic tone record (R05, opt-in section). Rendered
   * only when `cinematicTone` is supplied (even null = no record yet;
   * the first field edit creates one); omitting it keeps the legacy
   * panel byte-identical. `onPatchCinematicTone` receives one-field
   * changes (hosts recompute the whole-record patch from the current
   * document inside their session apply, one undo step, stale-safe)
   * or `null` to clear the record. Without the callback the section
   * is a read-only display.
   */
  cinematicTone?: CinematicToneRecord | null
  onPatchCinematicTone?: (
    patch: CinematicToneControlPatch | null,
  ) => void
  /**
   * Authored seeded-particles config (R10, opt-in section). Rendered
   * only when `seededParticles` is supplied (even null = no config
   * yet); omitting it keeps the legacy panel byte-identical. The
   * section edits the enabled flag, preset and numeric fields of
   * emitters that already exist — emitter creation/removal and
   * geometry/parent binding stay DSL-only. Callbacks are optional:
   * without them the section is a read-only display. Hosts recompute
   * the whole-config patch from the current document inside their
   * session apply (one undo step, stale-safe) via the
   * `lightingControls` builders.
   */
  seededParticles?: SeededParticlesConfig | null
  onPatchSeededParticleEmitter?: (
    emitterId: string,
    patch: SeededParticleEmitterControlPatch,
  ) => void
  onPatchSeededParticlesConfig?: (
    patch: SeededParticlesConfigControlPatch,
  ) => void
  /**
   * Authored contact-AO record (R09, opt-in section). Rendered only
   * when `contactAO` is supplied (even null = no record yet);
   * omitting it keeps the legacy panel byte-identical. The section
   * edits the master/screen/contact/bake toggles and the radius +
   * strength fields. `contactAOBake` / `onBakeContactAO` expose the
   * derived version-key / static-only crevice bake action (3.27);
   * bakes remain derived runtime data, never persisted at format 42.
   */
  contactAO?: ContactAORecord | null
  onPatchContactAO?: (patch: ContactAOControlPatch | null) => void
  /** Derived crevice-bake badges (version key + static-only), or null when unavailable. */
  contactAOBake?: ContactAOBakeBadges | null
  onBakeContactAO?: () => void
  /** R11 art-profile section (opt-in, 3.28); omitted keeps legacy panel byte-identical. */
  artProfiles?: readonly ArtProfilePanelOption[]
  activeArtProfileId?: string | null
  artProfileTier?: ArtProfilePanelTier
  artProfilePreview?: ArtProfilePanelPreview | null
  onSelectArtProfile?: (profileId: string | null) => void
  onSelectArtProfileTier?: (tier: ArtProfilePanelTier) => void
  onApplyArtProfile?: () => void
}

const LIGHT_RIG_LABELS: Record<LightRigId, string> = {
  studio: 'Studio',
  'deep-space': 'Deep space',
  'rim-light': 'Rim light',
  retro: 'Retro',
  overcast: 'Overcast',
  custom: 'Custom',
}

const SHADING_LOOK_LABELS: Record<ShadingLookId, string> = {
  flat: 'Flat',
  retro: 'Retro',
  balanced: 'Balanced',
  fine: 'Fine',
  cel: 'Cel',
  legacy: 'Legacy',
  custom: 'Custom',
}

/** Desired panel width; the viewport margin caps it on narrow windows. */
export const LIGHTING_PANEL_WIDTH_PX = 380
/** Breathing room kept between the panel and every viewport edge. */
export const LIGHTING_PANEL_VIEWPORT_MARGIN_PX = 8
/** Panel height cap from the original CSS (`min(70vh, 560px)`). */
export const LIGHTING_PANEL_MAX_HEIGHT_PX = 560
/** Gap between the Light toggle and the open panel. */
const LIGHTING_PANEL_GAP_PX = 4

export interface LightingPanelAnchorRect {
  left: number
  top: number
  bottom: number
}

export interface LightingPanelViewportSize {
  width: number
  height: number
}

export interface LightingPanelLayout {
  /** `left` offset relative to the (relative) `.lighting-panel` container. */
  left: number
  /** `top` offset relative to the container. */
  top: number
  right: 'auto'
  width: number
  maxHeight: number
}

/**
 * Viewport-clamped panel placement (koe): the panel is absolutely
 * positioned inside the trigger-sized `.lighting-panel` container, so
 * CSS alone cannot keep a 380px popover on screen when the toggle sits
 * near an edge (anchoring `right: 0` overflows the left edge on narrow
 * or wrapped toolbars). Measure the container, clamp the panel's
 * viewport-left into `[margin, viewportWidth - margin - width]`, place
 * it below the toggle, and cap its height to the space left so the
 * body scrolls vertically instead of leaving the viewport.
 */
export function lightingPanelLayout(
  anchor: LightingPanelAnchorRect,
  viewport: LightingPanelViewportSize,
): LightingPanelLayout {
  const margin = LIGHTING_PANEL_VIEWPORT_MARGIN_PX
  const width = Math.max(
    0,
    Math.min(LIGHTING_PANEL_WIDTH_PX, viewport.width - margin * 2),
  )
  const maxViewportLeft = Math.max(margin, viewport.width - margin - width)
  const viewportLeft = Math.min(Math.max(anchor.left, margin), maxViewportLeft)
  const viewportTop = anchor.bottom + LIGHTING_PANEL_GAP_PX
  const availableHeight = Math.max(0, viewport.height - margin - viewportTop)
  return {
    left: viewportLeft - anchor.left,
    top: viewportTop - anchor.top,
    right: 'auto',
    width,
    maxHeight: Math.min(LIGHTING_PANEL_MAX_HEIGHT_PX, availableHeight),
  }
}

// Layout-effect measurement without the SSR warning in static-markup tests.
const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect

export default function LightingPanel({
  values,
  ditheredLighting,
  grain,
  disabled,
  onPatch,
  lightGesture,
  getPointLightPlacementContext,
  initiallyOpen = false,
  helpersVisible,
  onHelpersVisibleChange,
  selectedPointLightId,
  onSelectedPointLightChange,
  directionSpace,
  typedLights,
  lampNodeOptions,
  lampInspectionRows,
  onCreateTypedLamp,
  onPatchTypedLamp,
  onAttachTypedLamp,
  onAimTypedLamp,
  onRemoveTypedLamp,
  onConvertLegacyTypedLamp,
  lampInspectionSummary,
  lampActiveClipId,
  lampSampleFrame,
  onKeyTypedLamp,
  localFogVolumes,
  onPatchLocalFogVolume,
  onPatchLocalFogConfig,
  cinematicTone,
  onPatchCinematicTone,
  seededParticles,
  onPatchSeededParticleEmitter,
  onPatchSeededParticlesConfig,
  contactAO,
  onPatchContactAO,
  contactAOBake,
  onBakeContactAO,
  artProfiles,
  activeArtProfileId = null,
  artProfileTier = 'full',
  artProfilePreview = null,
  onSelectArtProfile,
  onSelectArtProfileTier,
  onApplyArtProfile,
}: LightingPanelProps) {
  // L05 basis: the saved direction vector is interpreted in this
  // basis everywhere below (XYZ fields and SunControl angles edit the
  // saved-basis components directly; direction-only patches inherit
  // the space in `patchProjectPresentation`).
  const effectiveDirectionSpace: SunDirectionSpace =
    directionSpace ?? 'world'
  const sunLockedToCamera = effectiveDirectionSpace === 'camera'
  // P04 shading state: derived look + the grain record the fields
  // edit (Balanced base while legacy grain is absent). Grain fields
  // are disabled on Flat (Off preserves the authored profile).
  const shadingState = { enabled: ditheredLighting, grain: grain ?? null }
  const shadingLook = resolveShadingLook(ditheredLighting, grain ?? null)
  // L06 rig state: derived from the committed sun/ambient values + the
  // saved basis. Manual sun/ambient edits therefore derive Custom with
  // no local selection state to keep in sync; point/grain edits (not
  // part of the rig state) never change the derived rig.
  const lightRigState = {
    directional: values.directional,
    ambient: values.ambient,
    directionSpace: effectiveDirectionSpace,
  }
  const lightRig = resolveLightRig(lightRigState)
  const shownGrain = effectiveGrain(grain ?? null)
  const grainDisabled = disabled || !ditheredLighting
  const [disclosure, setDisclosure] = useState<LightingPanelDisclosureState>({
    open: initiallyOpen,
    returnFocus: false,
  })
  // Local draft text per continuous field, keyed by gesture owner. A
  // draft exists only while its gesture is active (or the text is
  // invalid); committed props always win once the draft clears.
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({})
  // Session-only helpers visibility when the caller does not control
  // it (L03): local to this panel instance, never written out.
  const [sessionHelpersVisible, setSessionHelpersVisible] = useState(true)
  const effectiveHelpersVisible = helpersVisible ?? sessionHelpersVisible
  // Separate point selection (L04): controlled via props when supplied,
  // else session-local; never the model/part selection.
  const [sessionSelectedPointLightId, setSessionSelectedPointLightId] =
    useState<string | null>(null)
  const effectiveSelectedPointLightId =
    selectedPointLightId ?? sessionSelectedPointLightId
  const selectPointLight = (id: string | null): void => {
    if (selectedPointLightId !== undefined) {
      onSelectedPointLightChange?.(id)
    } else {
      setSessionSelectedPointLightId(id)
      onSelectedPointLightChange?.(id)
    }
  }
  // R04 typed-lamp section session state (never persisted): selected
  // lamp for the row highlight and the parent chosen for new lamps.
  const [sessionSelectedTypedLampId, setSessionSelectedTypedLampId] =
    useState<string | null>(null)
  const [newTypedLampParentId, setNewTypedLampParentId] = useState('')
  const showTypedLamps = typedLights !== undefined
  const showLocalFog = localFogVolumes !== undefined
  const showCinematicTone = cinematicTone !== undefined
  const showSeededParticles = seededParticles !== undefined
  const showContactAO = contactAO !== undefined
  const contactAODisabled = disabled || onPatchContactAO === undefined
  // Contact-AO numeric fields (minimal section): radii + strengths in
  // record order; placeholders are the library defaults.
  const contactAONumberFields: ReadonlyArray<{
    field: 'radiusMeters' | 'contactRadiusMeters' | 'aoStrength' | 'ambientStrength'
    slug: string
    label: string
    min: number
    max: number
    step: number
    placeholder: string
  }> = [
    { field: 'radiusMeters', slug: 'radius-meters', label: 'radius (m)', min: 0, max: 5, step: 0.05, placeholder: '0.5' },
    { field: 'contactRadiusMeters', slug: 'contact-radius-meters', label: 'contact radius (m)', min: 0, max: 2, step: 0.05, placeholder: '0.2' },
    { field: 'aoStrength', slug: 'ao-strength', label: 'AO strength', min: 0, max: 1, step: 0.05, placeholder: '1' },
    { field: 'ambientStrength', slug: 'ambient-strength', label: 'ambient strength', min: 0, max: 1, step: 0.05, placeholder: '1' },
  ]
  // Seeded-particle numeric emitter fields in record order; ranges are
  // the document domains (the builders re-validate before patching).
  const seededParticleNumberFields: ReadonlyArray<{
    field: SeededParticleEmitterNumberField
    slug: string
    label: string
    min: number
    max: number
    step: number
  }> = [
    { field: 'spawnRate', slug: 'spawn-rate', label: 'spawn rate', min: 0, max: 256, step: 1 },
    { field: 'lifetimeSeconds', slug: 'lifetime', label: 'lifetime', min: 0, max: 30, step: 0.1 },
    { field: 'drag', slug: 'drag', label: 'drag', min: 0, max: 20, step: 0.05 },
    { field: 'peakAlpha', slug: 'peak-alpha', label: 'peak alpha', min: 0, max: 1, step: 0.05 },
    { field: 'startSize', slug: 'start-size', label: 'start size', min: 0, max: 100, step: 0.01 },
    { field: 'endSize', slug: 'end-size', label: 'end size', min: 0, max: 100, step: 0.01 },
  ]
  const cinematicToneDisabled =
    disabled || onPatchCinematicTone === undefined
  // Cinematic tone numeric fields in record order; placeholders are
  // the library defaults (`DEFAULT_CINEMATIC_TONE` in
  // `viewport/cinematicTone.ts`).
  const cinematicToneNumberFields: ReadonlyArray<{
    field:
      | 'blackPoint'
      | 'shadowFloor'
      | 'exposure'
      | 'shoulder'
      | 'bands'
      | 'strength'
      | 'cellPx'
      | 'restCellSize'
    slug: string
    label: string
    min: number
    max: number
    step: number
    placeholder: string
  }> = [
    { field: 'blackPoint', slug: 'black-point', label: 'black point', min: 0, max: 0.999, step: 0.01, placeholder: '0' },
    { field: 'shadowFloor', slug: 'shadow-floor', label: 'shadow floor', min: 0, max: 1, step: 0.05, placeholder: '0' },
    { field: 'exposure', slug: 'exposure', label: 'exposure', min: 0, max: 32, step: 0.1, placeholder: '1' },
    { field: 'shoulder', slug: 'shoulder', label: 'shoulder', min: 0, max: 1, step: 0.05, placeholder: '1' },
    { field: 'bands', slug: 'bands', label: 'bands', min: 2, max: 32, step: 1, placeholder: '8' },
    { field: 'strength', slug: 'strength', label: 'strength', min: 0, max: 1, step: 0.05, placeholder: '1' },
    { field: 'cellPx', slug: 'cell-px', label: 'cell size', min: 1, max: 16, step: 1, placeholder: '2' },
    { field: 'restCellSize', slug: 'rest-cell-size', label: 'rest cell size', min: 0, max: 10, step: 0.01, placeholder: '0.015625' },
  ]
  const gestureTokenRef = useRef<LightGestureToken | null>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  // Containing block for the absolute panel; measured on open/resize so
  // the panel can be clamped inside the viewport (koe).
  const containerRef = useRef<HTMLDivElement>(null)
  const [panelLayout, setPanelLayout] = useState<LightingPanelLayout | null>(
    null,
  )
  const { open } = disclosure

  const applyDisclosure = (event: Parameters<typeof nextLightingPanelDisclosure>[1]) => {
    const next = nextLightingPanelDisclosure(disclosure, event)
    setDisclosure(next)
    if (next.returnFocus) {
      // Focus return happens after the panel unmounts its inputs.
      queueMicrotask(() => toggleRef.current?.focus())
    }
  }

  const draftFor = (key: string): string | undefined => drafts[key]

  const setDraft = (key: string, text: string): void => {
    setDrafts((current) =>
      current[key] === text ? current : { ...current, [key]: text },
    )
  }

  const clearDraft = (key: string): void => {
    setDrafts((current) => {
      if (!(key in current)) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  /** Drop every local draft owned by point `id` (L02). Called when the
   *  point is removed — its id may be reused by a later add, and stale
   *  text must never appear in (or commit onto) the new light — and
   *  before an add that will reuse an id. */
  const clearPointDrafts = (id: string): void => {
    setDrafts((current) => withoutPointLightDrafts(current, id))
  }

  /**
   * Cancel the active gesture (if it owns `key`) and drop its draft.
   * Safe to call redundantly: lost-capture after a committed release,
   * unmount after blur, and similar follow-on events are no-ops.
   */
  const cancelGesture = (key?: string): void => {
    const token = gestureTokenRef.current
    if (token === null) return
    if (key !== undefined && token.owner !== key) return
    gestureTokenRef.current = null
    clearDraft(token.owner)
    lightGesture?.cancel(token)
  }

  /**
   * One continuous sample. With a controller: stage the patch (preview
   * only, newest sample per frame wins) and hold the draft text locally.
   * A supplanted owner (competing gesture / session editing) suppresses
   * the sample entirely. Without a controller: legacy immediate patch.
   */
  const continuousSample = (
    key: string,
    patch: ProjectPresentationPatch | null,
    draftText: string,
  ): void => {
    if (!lightGesture) {
      // Legacy immediate patching still drafts incomplete text locally
      // (L02: e.g. "-" or "" while typing a negative coordinate) and
      // drops the draft once a parseable sample patches the document.
      if (patch === null) {
        setDraft(key, draftText)
      } else {
        clearDraft(key)
        onPatch(patch)
      }
      return
    }
    if (patch === null) {
      // Invalid text is held locally only; blur/Enter decides its fate.
      setDraft(key, draftText)
      return
    }
    const current = gestureTokenRef.current
    const token =
      current !== null && current.owner === key
        ? current
        : lightGesture.begin(key)
    if (token === null) return
    gestureTokenRef.current = token
    setDraft(key, draftText)
    if (!lightGesture.stage(token, patch)) {
      gestureTokenRef.current = null
      clearDraft(key)
    }
  }

  /**
   * Commit the gesture owning `key` when its final text parses and
   * satisfies `isValid`; otherwise cancel it. Drafts clear either way so
   * the committed props take over the display.
   */
  const finishGesture = (
    key: string,
    text: string,
    isValid: (value: number) => boolean,
  ): void => {
    const token = gestureTokenRef.current
    const parsed = parseLightGestureNumber(text)
    clearDraft(key)
    if (!lightGesture || token === null || token.owner !== key) return
    gestureTokenRef.current = null
    if (parsed === null || !isValid(parsed)) {
      lightGesture.cancel(token)
      return
    }
    lightGesture.commit(token)
  }

  /** Discrete patches win over any in-flight gesture: cancel, then patch. */
  const patchDiscrete = (patch: ProjectPresentationPatch): void => {
    cancelGesture()
    onPatch(patch)
  }

  /**
   * L05 lock toggle: convert the saved vector with the ACTIVE camera
   * quaternion (read lazily — the camera moves without re-rendering
   * the panel) and store vector + space atomically. No usable
   * quaternion (viewport unmounted) patches nothing instead of
   * storing a direction that would jump on the first locked frame.
   */
  const toggleSunCameraLock = (): void => {
    const quaternion =
      getPointLightPlacementContext?.()?.cameraQuaternion ?? null
    const patch = sunDirectionSpaceTogglePatch(
      {
        direction: values.directional.direction,
        color: values.directional.color,
        intensity: values.directional.intensity,
      },
      effectiveDirectionSpace,
      quaternion,
    )
    if (patch !== null) patchDiscrete(patch)
  }

  // Window blur / pointercancel / unmount abort the gesture and restore
  // the committed rig preview; the effect cleanup doubles as unmount.
  useEffect(() => {
    if (!lightGesture) return
    const onWindowBlur = (): void => cancelGesture()
    const onPointerCancel = (): void => cancelGesture()
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener('pointercancel', onPointerCancel)
    return () => {
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener('pointercancel', onPointerCancel)
      cancelGesture()
    }
    // tokenRef/setDrafts are stable; lightGesture identity gates wiring.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lightGesture])

  // Keep the open panel inside the viewport (koe): measure the
  // trigger-sized container on open and on window resize (a wrapped
  // toolbar moves the toggle), then clamp via `lightingPanelLayout`.
  // Layout effect so the clamped position lands before first paint.
  useIsomorphicLayoutEffect(() => {
    if (!open) {
      setPanelLayout(null)
      return
    }
    const measure = (): void => {
      const container = containerRef.current
      if (container === null) return
      const rect = container.getBoundingClientRect()
      const next = lightingPanelLayout(
        { left: rect.left, top: rect.top, bottom: rect.bottom },
        { width: window.innerWidth, height: window.innerHeight },
      )
      setPanelLayout((previous) =>
        previous !== null &&
        previous.left === next.left &&
        previous.top === next.top &&
        previous.width === next.width &&
        previous.maxHeight === next.maxHeight
          ? previous
          : next,
      )
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [open])

  // A session editing transaction starting elsewhere rejects the gesture.
  useEffect(() => {
    if (disabled) cancelGesture()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled])

  // Deletion cleanup (L04): a selected point that no longer exists can
  // never drive the viewport gizmo. Runs also after add/remove cycles.
  useEffect(() => {
    if (
      effectiveSelectedPointLightId !== null &&
      !values.pointLights.some((light) => light.id === effectiveSelectedPointLightId)
    ) {
      selectPointLight(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values.pointLights, effectiveSelectedPointLightId])

  // R04: a removed typed lamp can never stay selected (mirrors L04).
  useEffect(() => {
    if (
      sessionSelectedTypedLampId !== null &&
      typedLights !== undefined &&
      !typedLights.some((light) => light.id === sessionSelectedTypedLampId)
    ) {
      setSessionSelectedTypedLampId(null)
    }
  }, [typedLights, sessionSelectedTypedLampId])

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isLightingPanelEscapeKey(event.key)) {
      event.preventDefault()
      // Escape first aborts any in-flight preview (restoring the
      // committed rig), then closes the panel as before (P01).
      cancelGesture()
      applyDisclosure('escape')
    }
  }

  const numericKeyDown =
    (key: string, isValid: (value: number) => boolean) =>
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        finishGesture(key, event.currentTarget.value, isValid)
      }
    }

  const nonNegative = (value: number): boolean => value >= 0
  const positive = (value: number): boolean => value > 0
  const anyFinite = (): boolean => true

  /** Brightness slider bound to the same draft/gesture as its number field. */
  const renderIntensitySlider = (
    key: string,
    ariaLabel: string,
    sliderHook: string,
    committed: number,
    patchFor: (intensity: number) => ProjectPresentationPatch,
  ) => {
    const draftValue = draftFor(key)
    const parsedDraft =
      draftValue === undefined ? null : parseLightGestureNumber(draftValue)
    const shown = parsedDraft ?? committed
    return (
      <input
        type="range"
        aria-label={ariaLabel}
        data-lighting-intensity-slider={sliderHook}
        min={0}
        max={Math.max(3, Math.ceil(shown))}
        step={0.1}
        disabled={disabled}
        value={shown}
        onChange={(event) => {
          const intensity = parseLightGestureNumber(event.target.value)
          continuousSample(
            key,
            intensity !== null && intensity >= 0 ? patchFor(intensity) : null,
            event.target.value,
          )
        }}
        onPointerUp={(event) =>
          finishGesture(key, event.currentTarget.value, nonNegative)
        }
        onPointerCancel={() => cancelGesture(key)}
        onLostPointerCapture={() => cancelGesture(key)}
        onBlur={(event) =>
          finishGesture(key, event.currentTarget.value, nonNegative)
        }
        onKeyDown={numericKeyDown(key, nonNegative)}
      />
    )
  }

  /** Grain range slider bound to the same draft/gesture/patch builder as
   *  its number field (P04), so keyboard and pointer agree at endpoints. */
  const renderGrainSlider = (options: {
    key: string
    ariaLabel: string
    sliderHook: string
    min: number
    max: number
    step: number
    committed: number
    isValid: (value: number) => boolean
    patchFor: (value: number) => ProjectPresentationPatch | null
  }) => {
    const { key, isValid, patchFor } = options
    const draftValue = draftFor(key)
    const parsedDraft =
      draftValue === undefined ? null : parseLightGestureNumber(draftValue)
    const shown = parsedDraft ?? options.committed
    return (
      <input
        type="range"
        aria-label={options.ariaLabel}
        data-grain-slider={options.sliderHook}
        min={options.min}
        max={options.max}
        step={options.step}
        disabled={grainDisabled}
        value={shown}
        onChange={(event) => {
          const value = parseLightGestureNumber(event.target.value)
          continuousSample(
            key,
            value !== null && isValid(value) ? patchFor(value) : null,
            event.target.value,
          )
        }}
        onPointerUp={(event) =>
          finishGesture(key, event.currentTarget.value, isValid)
        }
        onPointerCancel={() => cancelGesture(key)}
        onLostPointerCapture={() => cancelGesture(key)}
        onBlur={(event) =>
          finishGesture(key, event.currentTarget.value, isValid)
        }
        onKeyDown={numericKeyDown(key, isValid)}
      />
    )
  }

  return (
    <div
      ref={containerRef}
      className="lighting-panel"
      onKeyDown={handlePanelKeyDown}
    >
      <button
        ref={toggleRef}
        type="button"
        id="lighting-panel-toggle"
        className="lighting-panel-toggle"
        data-lighting-panel-toggle=""
        aria-expanded={open}
        aria-controls="lighting-panel"
        onClick={() => applyDisclosure('toggle')}
      >
        <span className="camera-group-label">Light</span>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div
          id="lighting-panel"
          // koe: no `toolbar-group`/`lighting-group` here — the general
          // toolbar-group rule (`flex: 0 1 auto; max-width: 100%`) capped
          // this absolutely positioned panel at the trigger container's
          // width, collapsing it to a narrow clipped column. The panel
          // body owns its layout in `.lighting-panel-body` (App.css).
          className="lighting-panel-body"
          role="group"
          aria-label="Lighting"
          data-lighting-panel=""
          style={panelLayout ?? undefined}
        >
          <span data-lighting-panel-scope-note="">
            Shading, sun, ambient and point settings are saved with the
            project. Helpers below is a display-only session toggle, and
            the Paint lit comparison is temporary — neither is saved.
          </span>
          <fieldset className="lighting-panel-section">
            <legend>Shading</legend>
            <button
              type="button"
              aria-pressed={ditheredLighting}
              data-dithered-lighting-toggle=""
              disabled={disabled}
              onClick={() =>
                patchDiscrete({ ditheredLighting: !ditheredLighting })
              }
            >
              Dithered lighting
            </button>
            <span className="lighting-shading-looks" role="group" aria-label="Shading look">
              {SHADING_LOOK_PRESET_IDS.map((id: ShadingLookPresetId) => {
                const patch = shadingLookPatch(id, shadingState)
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={shadingLook === id}
                    data-shading-look={id}
                    disabled={disabled}
                    onClick={() => {
                      if (patch !== null) patchDiscrete(patch)
                    }}
                  >
                    {SHADING_LOOK_LABELS[id]}
                  </button>
                )
              })}
            </span>
            <span data-shading-look-current="">
              {SHADING_LOOK_LABELS[shadingLook]}
            </span>
            <button
              type="button"
              data-shading-legacy-reset=""
              disabled={disabled}
              onClick={() => {
                const patch = legacyShadingPatch(shadingState)
                if (patch !== null) patchDiscrete(patch)
              }}
            >
              Legacy reset
            </button>
            <span className="lighting-grain-row">
              <input
                type="number"
                aria-label="Grain size in logical pixels"
                data-grain-cell-size=""
                min={GRAIN_CELL_PX_RANGE.min}
                max={GRAIN_CELL_PX_RANGE.max}
                step={0.25}
                disabled={grainDisabled}
                value={draftFor('grain-cell-size') ?? shownGrain.cellPx}
                onChange={(event) => {
                  const value = parseLightGestureNumber(event.target.value)
                  continuousSample(
                    'grain-cell-size',
                    value !== null && isValidGrainCellPx(value)
                      ? grainCellPxPatch(shadingState, value)
                      : null,
                    event.target.value,
                  )
                }}
                onBlur={(event) =>
                  finishGesture(
                    'grain-cell-size',
                    event.currentTarget.value,
                    isValidGrainCellPx,
                  )
                }
                onKeyDown={numericKeyDown('grain-cell-size', isValidGrainCellPx)}
              />
              {renderGrainSlider({
                key: 'grain-cell-size',
                ariaLabel: 'Grain size',
                sliderHook: 'cell-size',
                min: GRAIN_CELL_PX_RANGE.min,
                max: GRAIN_CELL_PX_RANGE.max,
                step: 0.25,
                committed: shownGrain.cellPx,
                isValid: isValidGrainCellPx,
                patchFor: (value) => grainCellPxPatch(shadingState, value),
              })}
              <input
                type="number"
                aria-label="Grain strength percent"
                data-grain-strength=""
                min={GRAIN_STRENGTH_PERCENT_RANGE.min}
                max={GRAIN_STRENGTH_PERCENT_RANGE.max}
                step={1}
                disabled={grainDisabled}
                value={
                  draftFor('grain-strength') ??
                  grainStrengthToPercent(shownGrain.strength)
                }
                onChange={(event) => {
                  const value = parseLightGestureNumber(event.target.value)
                  continuousSample(
                    'grain-strength',
                    value !== null && isValidGrainStrengthPercent(value)
                      ? grainStrengthPercentPatch(shadingState, value)
                      : null,
                    event.target.value,
                  )
                }}
                onBlur={(event) =>
                  finishGesture(
                    'grain-strength',
                    event.currentTarget.value,
                    isValidGrainStrengthPercent,
                  )
                }
                onKeyDown={numericKeyDown(
                  'grain-strength',
                  isValidGrainStrengthPercent,
                )}
              />
              <span aria-hidden="true">%</span>
              {renderGrainSlider({
                key: 'grain-strength',
                ariaLabel: 'Grain strength',
                sliderHook: 'strength',
                min: GRAIN_STRENGTH_PERCENT_RANGE.min,
                max: GRAIN_STRENGTH_PERCENT_RANGE.max,
                step: 1,
                committed: grainStrengthToPercent(shownGrain.strength),
                isValid: isValidGrainStrengthPercent,
                patchFor: (value) => grainStrengthPercentPatch(shadingState, value),
              })}
              <input
                type="number"
                aria-label="Grain bands"
                data-grain-bands=""
                min={GRAIN_BANDS_RANGE.min}
                max={GRAIN_BANDS_RANGE.max}
                step={1}
                disabled={grainDisabled}
                value={draftFor('grain-bands') ?? shownGrain.bands}
                onChange={(event) => {
                  const value = parseLightGestureNumber(event.target.value)
                  continuousSample(
                    'grain-bands',
                    value !== null && isValidGrainBands(value)
                      ? grainBandsPatch(shadingState, value)
                      : null,
                    event.target.value,
                  )
                }}
                onBlur={(event) =>
                  finishGesture(
                    'grain-bands',
                    event.currentTarget.value,
                    isValidGrainBands,
                  )
                }
                onKeyDown={numericKeyDown('grain-bands', isValidGrainBands)}
              />
              {renderGrainSlider({
                key: 'grain-bands',
                ariaLabel: 'Grain bands slider',
                sliderHook: 'bands',
                min: GRAIN_BANDS_RANGE.min,
                max: GRAIN_BANDS_RANGE.max,
                step: 1,
                committed: shownGrain.bands,
                isValid: isValidGrainBands,
                patchFor: (value) => grainBandsPatch(shadingState, value),
              })}
            </span>
            <button
              type="button"
              aria-pressed={values.glow}
              data-glow-toggle=""
              disabled={disabled}
              onClick={() => patchDiscrete(toggleGlowPatch(values.glow))}
            >
              Glow
            </button>
            <button
              type="button"
              aria-pressed={effectiveHelpersVisible}
              data-lighting-helpers-toggle=""
              disabled={disabled}
              onClick={() => {
                if (helpersVisible !== undefined) {
                  onHelpersVisibleChange?.(!helpersVisible)
                } else {
                  setSessionHelpersVisible((current) => !current)
                }
              }}
            >
              Helpers
            </button>
            <span data-lighting-helpers-note="">
              Display helper only — session-only, not saved in the project.
            </span>
          </fieldset>

          <fieldset className="lighting-panel-section">
            <legend>Light rig</legend>
            <span className="lighting-shading-looks" role="group" aria-label="Light rig">
              {LIGHT_RIG_PRESET_IDS.map((id: LightRigPresetId) => {
                const patch = lightRigPatch(id, lightRigState)
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={lightRig === id}
                    data-light-rig={id}
                    disabled={disabled}
                    onClick={() => {
                      if (patch !== null) patchDiscrete(patch)
                    }}
                  >
                    {LIGHT_RIG_LABELS[id]}
                  </button>
                )
              })}
            </span>
            <span data-light-rig-current="">
              {LIGHT_RIG_LABELS[lightRig]}
            </span>
            <button
              type="button"
              data-light-rig-reset=""
              disabled={disabled}
              onClick={() => {
                const patch = lightRigResetPatch(lightRigState)
                if (patch !== null) patchDiscrete(patch)
              }}
            >
              Reset rig
            </button>
          </fieldset>

          <fieldset className="lighting-panel-section">
            <legend>Sun</legend>
            <input
              type="color"
              aria-label="Directional light color"
              data-directional-color=""
              disabled={disabled}
              value={draftFor('dir-color') ?? rgbToHex(values.directional.color)}
              onChange={(event) => {
                const rgb = hexToRgb(event.target.value)
                continuousSample(
                  'dir-color',
                  rgb === null
                    ? null
                    : directionalLightPatch({
                        ...values.directional,
                        color: rgb,
                      }),
                  event.target.value,
                )
              }}
              onBlur={() => {
                const token = gestureTokenRef.current
                if (token?.owner === 'dir-color') {
                  gestureTokenRef.current = null
                  clearDraft('dir-color')
                  lightGesture?.commit(token)
                }
              }}
            />
            <input
              type="number"
              aria-label="Directional light intensity"
              data-directional-intensity=""
              min={0}
              step={0.1}
              disabled={disabled}
              value={draftFor('dir-intensity') ?? values.directional.intensity}
              onChange={(event) => {
                const intensity = parseLightGestureNumber(event.target.value)
                continuousSample(
                  'dir-intensity',
                  intensity !== null && intensity >= 0
                    ? directionalLightPatch({
                        ...values.directional,
                        intensity,
                      })
                    : null,
                  event.target.value,
                )
              }}
              onBlur={(event) =>
                finishGesture('dir-intensity', event.currentTarget.value, nonNegative)
              }
              onKeyDown={numericKeyDown('dir-intensity', nonNegative)}
            />
            {renderIntensitySlider(
              'dir-intensity',
              'Directional light brightness',
              'directional',
              values.directional.intensity,
              (intensity) =>
                directionalLightPatch({
                  ...values.directional,
                  intensity,
                }),
            )}
            {(['x', 'y', 'z'] as const).map((axis) => {
              const key = `dir-${axis}`
              return (
                <input
                  key={axis}
                  type="number"
                  aria-label={`Directional light direction ${axis}`}
                  data-directional-direction={axis}
                  step={0.5}
                  disabled={disabled}
                  value={draftFor(key) ?? values.directional.direction[axis]}
                  onChange={(event) => {
                    const value = parseLightGestureNumber(event.target.value)
                    continuousSample(
                      key,
                      value === null
                        ? null
                        : directionalLightPatch({
                            ...values.directional,
                            direction: {
                              ...values.directional.direction,
                              [axis]: value,
                            },
                          }),
                      event.target.value,
                    )
                  }}
                  onBlur={(event) =>
                    finishGesture(key, event.currentTarget.value, anyFinite)
                  }
                  onKeyDown={numericKeyDown(key, anyFinite)}
                />
              )
            })}
            <SunControl
              variant="panel"
              direction={values.directional.direction}
              color={values.directional.color}
              intensity={values.directional.intensity}
              customized={values.directional.customized}
              disabled={disabled}
              lightGesture={lightGesture}
              onPatch={onPatch}
            />
            <button
              type="button"
              aria-pressed={sunLockedToCamera}
              aria-label="Lock sun to camera"
              data-sun-camera-lock=""
              disabled={disabled}
              onClick={toggleSunCameraLock}
            >
              {sunLockedToCamera ? 'Sun locked to camera' : 'Lock sun to camera'}
            </button>
            {(values.directional.customized || sunLockedToCamera) && (
              <button
                type="button"
                data-directional-reset=""
                disabled={disabled}
                onClick={() => patchDiscrete(SUN_DIRECTION_RESET_PATCH)}
              >
                Reset dir
              </button>
            )}
          </fieldset>

          <fieldset className="lighting-panel-section">
            <legend>Ambient</legend>
            <input
              type="color"
              aria-label="Ambient light color"
              data-ambient-color=""
              disabled={disabled}
              value={draftFor('amb-color') ?? rgbToHex(values.ambient.color)}
              onChange={(event) => {
                const rgb = hexToRgb(event.target.value)
                continuousSample(
                  'amb-color',
                  rgb === null
                    ? null
                    : ambientLightPatch({
                        ...values.ambient,
                        color: rgb,
                      }),
                  event.target.value,
                )
              }}
              onBlur={() => {
                const token = gestureTokenRef.current
                if (token?.owner === 'amb-color') {
                  gestureTokenRef.current = null
                  clearDraft('amb-color')
                  lightGesture?.commit(token)
                }
              }}
            />
            <input
              type="number"
              aria-label="Ambient light intensity"
              data-ambient-intensity=""
              min={0}
              step={0.1}
              disabled={disabled}
              value={draftFor('amb-intensity') ?? values.ambient.intensity}
              onChange={(event) => {
                const intensity = parseLightGestureNumber(event.target.value)
                continuousSample(
                  'amb-intensity',
                  intensity !== null && intensity >= 0
                    ? ambientLightPatch({
                        ...values.ambient,
                        intensity,
                      })
                    : null,
                  event.target.value,
                )
              }}
              onBlur={(event) =>
                finishGesture('amb-intensity', event.currentTarget.value, nonNegative)
              }
              onKeyDown={numericKeyDown('amb-intensity', nonNegative)}
            />
            {renderIntensitySlider(
              'amb-intensity',
              'Ambient light brightness',
              'ambient',
              values.ambient.intensity,
              (intensity) =>
                ambientLightPatch({
                  ...values.ambient,
                  intensity,
                }),
            )}
            {values.ambient.customized && (
              <button
                type="button"
                data-ambient-reset=""
                disabled={disabled}
                onClick={() => patchDiscrete({ ambient: null })}
              >
                Reset amb
              </button>
            )}
          </fieldset>

          <fieldset className="lighting-panel-section">
            <legend>Points</legend>
            {values.pointLights.map((light) => {
              const colorKey = `point-${light.id}-color`
              const intensityKey = `point-${light.id}-intensity`
              const rangeKey = `point-${light.id}-range`
              return (
                <span key={light.id} className="lighting-point-row">
                  <button
                    type="button"
                    aria-pressed={effectiveSelectedPointLightId === light.id}
                    aria-label={`Select point light ${light.id}`}
                    data-point-select={light.id}
                    disabled={disabled}
                    onClick={() =>
                      selectPointLight(
                        effectiveSelectedPointLightId === light.id ? null : light.id,
                      )
                    }
                  >
                    Select
                  </button>
                  <input
                    type="color"
                    aria-label={`Point light ${light.id} color`}
                    data-point-color={light.id}
                    disabled={disabled}
                    value={draftFor(colorKey) ?? rgbToHex(light.color)}
                    onChange={(event) => {
                      const rgb = hexToRgb(event.target.value)
                      continuousSample(
                        colorKey,
                        rgb === null
                          ? null
                          : updatePointLightPatch(
                              values.pointLights,
                              light.id,
                              { color: rgb },
                            ),
                        event.target.value,
                      )
                    }}
                    onBlur={() => {
                      const token = gestureTokenRef.current
                      if (token?.owner === colorKey) {
                        gestureTokenRef.current = null
                        clearDraft(colorKey)
                        lightGesture?.commit(token)
                      }
                    }}
                  />
                  <input
                    type="number"
                    aria-label={`Point light ${light.id} intensity`}
                    data-point-intensity={light.id}
                    min={0}
                    step={0.1}
                    disabled={disabled}
                    value={draftFor(intensityKey) ?? light.intensity}
                    onChange={(event) => {
                      const intensity = parseLightGestureNumber(event.target.value)
                      continuousSample(
                        intensityKey,
                        intensity !== null && intensity >= 0
                          ? updatePointLightPatch(values.pointLights, light.id, {
                              intensity,
                            })
                          : null,
                        event.target.value,
                      )
                    }}
                    onBlur={(event) =>
                      finishGesture(intensityKey, event.currentTarget.value, nonNegative)
                    }
                    onKeyDown={numericKeyDown(intensityKey, nonNegative)}
                  />
                  {renderIntensitySlider(
                    intensityKey,
                    `Point light ${light.id} brightness`,
                    `point-${light.id}`,
                    light.intensity,
                    (intensity) =>
                      updatePointLightPatch(values.pointLights, light.id, {
                        intensity,
                      }),
                  )}
                  {(['x', 'y', 'z'] as const).map((axis) => {
                    const positionKey = `point-${light.id}-position-${axis}`
                    return (
                      <input
                        key={axis}
                        type="number"
                        aria-label={`Point light ${light.id} position ${axis}`}
                        data-point-position={light.id}
                        data-point-position-axis={axis}
                        step={0.5}
                        disabled={disabled}
                        value={draftFor(positionKey) ?? light.position[axis]}
                        onChange={(event) => {
                          const value = parseLightGestureNumber(
                            event.target.value,
                          )
                          continuousSample(
                            positionKey,
                            value === null
                              ? null
                              : updatePointLightPositionPatch(
                                  values.pointLights,
                                  light.id,
                                  axis,
                                  value,
                                ),
                            event.target.value,
                          )
                        }}
                        onBlur={(event) =>
                          finishGesture(
                            positionKey,
                            event.currentTarget.value,
                            anyFinite,
                          )
                        }
                        onKeyDown={numericKeyDown(positionKey, anyFinite)}
                      />
                    )
                  })}
                  <input
                    type="number"
                    aria-label={`Point light ${light.id} range`}
                    data-point-range={light.id}
                    min={0}
                    step={0.5}
                    disabled={disabled}
                    value={draftFor(rangeKey) ?? light.range}
                    onChange={(event) => {
                      const range = parseLightGestureNumber(event.target.value)
                      continuousSample(
                        rangeKey,
                        range !== null && range > 0
                          ? updatePointLightPatch(values.pointLights, light.id, {
                              range,
                            })
                          : null,
                        event.target.value,
                      )
                    }}
                    onBlur={(event) =>
                      finishGesture(rangeKey, event.currentTarget.value, positive)
                    }
                    onKeyDown={numericKeyDown(rangeKey, positive)}
                  />
                  <button
                    type="button"
                    aria-label={`Remove point light ${light.id}`}
                    data-point-remove={light.id}
                    disabled={disabled}
                    onClick={() => {
                      clearPointDrafts(light.id)
                      if (effectiveSelectedPointLightId === light.id) {
                        selectPointLight(null)
                      }
                      patchDiscrete(
                        removePointLightPatch(values.pointLights, light.id),
                      )
                    }}
                  >
                    ×
                  </button>
                </span>
              )
            })}
            <button
              type="button"
              data-point-add=""
              disabled={disabled || !canAddPointLight(values)}
              onClick={() => {
                // The new light reuses the first free id; drop any orphan
                // drafts under it so stale text never leaks across (L02).
                const newPointLightId = nextPointLightId(values.pointLights)
                clearPointDrafts(newPointLightId)
                patchDiscrete(
                  addPointLightPatch(
                    values,
                    getPointLightPlacementContext?.() ?? null,
                  ),
                )
                // Show the new lamp's gizmo immediately (L04), separately
                // from any model selection.
                selectPointLight(newPointLightId)
              }}
            >
              + Point
            </button>
          </fieldset>

          {showTypedLamps && (
            <fieldset className="lighting-panel-section">
              <legend>Cinematic lamps</legend>
              <span data-typed-lamp-slots="">
                {lampInspectionSummary != null
                  ? `${lampInspectionSummary.localSlotsUsed}/${lampInspectionSummary.localSlotCapacity} local slots (sampled, ${lampInspectionSummary.legacyPointCount} legacy)`
                  : `${values.pointLights.length + activeLocalTypedLampCount(typedLights)}/${MAX_LOCAL_LIGHT_SLOTS} local slots (authored)`}
              </span>
              {typedLights.map((lamp) => {
                const sampled = lampInspectionRows?.find(
                  (row) => row.id === lamp.id,
                )
                const cone = typedLampConePreview(lamp)
                const patchWith = (changes: TypedLampControlPatch): void => {
                  const patch = buildTypedLampPatch(lamp, changes)
                  if (patch !== null) onPatchTypedLamp?.(lamp.id, patch)
                }
                const controlDisabled = disabled || onPatchTypedLamp === undefined
                return (
                  <span
                    key={lamp.id}
                    className="lighting-point-row"
                    data-typed-lamp={lamp.id}
                    data-typed-lamp-kind={lamp.kind}
                  >
                    <button
                      type="button"
                      aria-pressed={sessionSelectedTypedLampId === lamp.id}
                      aria-label={`Select typed lamp ${lamp.id}`}
                      data-typed-lamp-select={lamp.id}
                      disabled={disabled}
                      onClick={() =>
                        setSessionSelectedTypedLampId(
                          sessionSelectedTypedLampId === lamp.id ? null : lamp.id,
                        )
                      }
                    >
                      Select
                    </button>
                    <span data-typed-lamp-name={lamp.id}>
                      {lamp.name ?? lamp.id}
                    </span>
                    <button
                      type="button"
                      aria-pressed={lamp.enabled}
                      aria-label={`Typed lamp ${lamp.id} enabled`}
                      data-typed-lamp-enabled={lamp.id}
                      disabled={controlDisabled}
                      onClick={() => patchWith({ enabled: !lamp.enabled })}
                    >
                      On
                    </button>
                    <input
                      type="color"
                      aria-label={`Typed lamp ${lamp.id} color`}
                      data-typed-lamp-color={lamp.id}
                      disabled={controlDisabled}
                      value={rgbToHex(lamp.color)}
                      onChange={(event) => {
                        const rgb = hexToRgb(event.target.value)
                        if (rgb !== null) patchWith({ color: rgb })
                      }}
                    />
                    <input
                      type="number"
                      aria-label={`Typed lamp ${lamp.id} intensity`}
                      data-typed-lamp-intensity={lamp.id}
                      min={0}
                      step={0.1}
                      disabled={controlDisabled}
                      value={lamp.intensity}
                      onChange={(event) => {
                        const intensity = parseLightGestureNumber(event.target.value)
                        if (intensity !== null) patchWith({ intensity })
                      }}
                    />
                    <button
                      type="button"
                      aria-label={`Key intensity for typed lamp ${lamp.id}`}
                      data-typed-lamp-key-intensity={lamp.id}
                      disabled={
                        disabled ||
                        onKeyTypedLamp === undefined ||
                        lampActiveClipId == null ||
                        lampSampleFrame === undefined
                      }
                      onClick={() =>
                        onKeyTypedLamp?.(lamp.id, 'intensity', lamp.intensity)
                      }
                    >
                      Key
                    </button>
                    {lamp.kind !== 'directional' && (
                      <input
                        type="number"
                        aria-label={`Typed lamp ${lamp.id} range`}
                        data-typed-lamp-range={lamp.id}
                        min={0}
                        step={0.5}
                        disabled={controlDisabled}
                        value={lamp.range}
                        onChange={(event) => {
                          const range = parseLightGestureNumber(event.target.value)
                          if (range !== null) patchWith({ range })
                        }}
                      />
                    )}
                    {lamp.kind === 'spot' && (
                      <>
                        <input
                          type="number"
                          aria-label={`Typed lamp ${lamp.id} inner angle`}
                          data-typed-lamp-inner={lamp.id}
                          min={0}
                          max={89.999}
                          step={1}
                          disabled={controlDisabled}
                          value={lamp.innerAngleDegrees}
                          onChange={(event) => {
                            const innerAngleDegrees = parseLightGestureNumber(
                              event.target.value,
                            )
                            if (innerAngleDegrees !== null) {
                              patchWith({ innerAngleDegrees })
                            }
                          }}
                        />
                        <input
                          type="number"
                          aria-label={`Typed lamp ${lamp.id} outer angle`}
                          data-typed-lamp-outer={lamp.id}
                          min={0}
                          max={89.999}
                          step={1}
                          disabled={controlDisabled}
                          value={lamp.outerAngleDegrees}
                          onChange={(event) => {
                            const outerAngleDegrees = parseLightGestureNumber(
                              event.target.value,
                            )
                            if (outerAngleDegrees !== null) {
                              patchWith({ outerAngleDegrees })
                            }
                          }}
                        />
                        {cone !== null && (
                          <span
                            data-typed-lamp-cone-preview={lamp.id}
                            data-cone-radius-at-range={String(cone.radiusAtRange)}
                            data-cone-inner-radius-at-range={String(
                              cone.innerRadiusAtRange,
                            )}
                            data-cone-range={String(cone.range)}
                          >
                            cone r={cone.radiusAtRange.toFixed(2)} (inner{' '}
                            {cone.innerRadiusAtRange.toFixed(2)}) @ {cone.range}m
                          </span>
                        )}
                      </>
                    )}
                    {lamp.kind === 'rectangular' && (
                      <>
                        <input
                          type="number"
                          aria-label={`Typed lamp ${lamp.id} width`}
                          data-typed-lamp-width={lamp.id}
                          min={0}
                          step={0.5}
                          disabled={controlDisabled}
                          value={lamp.width}
                          onChange={(event) => {
                            const width = parseLightGestureNumber(event.target.value)
                            if (width !== null) patchWith({ width })
                          }}
                        />
                        <input
                          type="number"
                          aria-label={`Typed lamp ${lamp.id} height`}
                          data-typed-lamp-height={lamp.id}
                          min={0}
                          step={0.5}
                          disabled={controlDisabled}
                          value={lamp.height}
                          onChange={(event) => {
                            const height = parseLightGestureNumber(event.target.value)
                            if (height !== null) patchWith({ height })
                          }}
                        />
                      </>
                    )}
                    <button
                      type="button"
                      aria-pressed={lamp.shadowEnabled ?? false}
                      aria-label={`Typed lamp ${lamp.id} shadow`}
                      data-typed-lamp-shadow={lamp.id}
                      disabled={controlDisabled}
                      onClick={() =>
                        patchWith({ shadowEnabled: !(lamp.shadowEnabled ?? false) })
                      }
                    >
                      Shadow
                    </button>
                    <input
                      type="number"
                      aria-label={`Typed lamp ${lamp.id} shadow weight`}
                      data-typed-lamp-shadow-weight={lamp.id}
                      min={0}
                      max={1}
                      step={0.1}
                      disabled={controlDisabled}
                      value={lamp.shadowWeight ?? ''}
                      placeholder="full"
                      onChange={(event) => {
                        const shadowWeight = parseLightGestureNumber(event.target.value)
                        if (shadowWeight !== null) patchWith({ shadowWeight })
                      }}
                    />
                    <select
                      aria-label={`Typed lamp ${lamp.id} preset patch`}
                      data-typed-lamp-preset={lamp.id}
                      disabled={controlDisabled}
                      value=""
                      onChange={(event) => {
                        if (event.target.value !== '') {
                          patchWith({ preset: event.target.value })
                        }
                      }}
                    >
                      <option value="">Named patch…</option>
                      {TYPED_LAMP_PRESET_IDS.map((preset) => (
                        <option key={preset} value={preset}>
                          {preset}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={`Typed lamp ${lamp.id} parent`}
                      data-typed-lamp-parent={lamp.id}
                      disabled={disabled || onAttachTypedLamp === undefined}
                      value={lamp.parentNodeId ?? ''}
                      onChange={(event) =>
                        onAttachTypedLamp?.(
                          lamp.id,
                          event.target.value === '' ? null : event.target.value,
                        )
                      }
                    >
                      <option value="">World</option>
                      {(lampNodeOptions ?? []).map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={`Typed lamp ${lamp.id} aim target`}
                      data-typed-lamp-aim={lamp.id}
                      disabled={disabled || onAimTypedLamp === undefined}
                      value={lamp.aimTargetNodeId ?? ''}
                      onChange={(event) =>
                        onAimTypedLamp?.(
                          lamp.id,
                          event.target.value === '' ? null : event.target.value,
                        )
                      }
                    >
                      <option value="">Free rotation</option>
                      {(lampNodeOptions ?? []).map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                    {sampled !== undefined && (
                      <span data-typed-lamp-sampled={lamp.id}>
                        dir{' '}
                        {sampled.direction === null
                          ? 'unresolved'
                          : `${sampled.direction.x.toFixed(2)},${sampled.direction.y.toFixed(2)},${sampled.direction.z.toFixed(2)}`}{' '}
                        slot{' '}
                        {sampled.localSlotIndex !== null
                          ? String(sampled.localSlotIndex)
                          : sampled.directionalSlotIndex !== null
                            ? `dir-${sampled.directionalSlotIndex}`
                            : 'none'}
                        {sampled.aiming ? ' aiming' : ''}
                        {sampled.fallbackCodes.length > 0
                          ? ` fallback ${sampled.fallbackCodes.join(',')}`
                          : ''}
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label={`Remove typed lamp ${lamp.id}`}
                      data-typed-lamp-remove={lamp.id}
                      disabled={disabled || onRemoveTypedLamp === undefined}
                      onClick={() => {
                        setDrafts((current) =>
                          withoutTypedLampDrafts(current, lamp.id),
                        )
                        if (sessionSelectedTypedLampId === lamp.id) {
                          setSessionSelectedTypedLampId(null)
                        }
                        onRemoveTypedLamp?.(lamp.id)
                      }}
                    >
                      ×
                    </button>
                  </span>
                )
              })}
              <span className="lighting-point-row">
                <select
                  aria-label="New typed lamp parent"
                  data-typed-lamp-new-parent=""
                  disabled={disabled || onCreateTypedLamp === undefined}
                  value={newTypedLampParentId}
                  onChange={(event) => setNewTypedLampParentId(event.target.value)}
                >
                  <option value="">World</option>
                  {(lampNodeOptions ?? []).map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
                {(
                  [
                    ['spot', '+ Searchlight'],
                    ['point', '+ Lantern'],
                    ['directional', '+ Directional'],
                    ['rectangular', '+ Panel'],
                  ] as readonly (readonly [TypedLightKind, string])[]
                ).map(([kind, label]) => (
                  <button
                    key={kind}
                    type="button"
                    data-typed-lamp-add={kind}
                    disabled={
                      disabled ||
                      onCreateTypedLamp === undefined ||
                      !canAddTypedLamp(
                        typedLights,
                        values.pointLights.length,
                        kind,
                      )
                    }
                    onClick={() =>
                      onCreateTypedLamp?.({
                        kind,
                        parentNodeId:
                          newTypedLampParentId === '' ? null : newTypedLampParentId,
                      })
                    }
                  >
                    {label}
                  </button>
                ))}
              </span>
              {values.pointLights.map((light) => (
                <span key={light.id} className="lighting-point-row">
                  <span data-typed-lamp-legacy={light.id}>{light.id}</span>
                  {(['point', 'spot'] as const).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      aria-label={`Convert legacy light ${light.id} to typed ${kind}`}
                      data-typed-lamp-convert={light.id}
                      data-typed-lamp-convert-kind={kind}
                      disabled={disabled || onConvertLegacyTypedLamp === undefined}
                      onClick={() => onConvertLegacyTypedLamp?.(light.id, kind)}
                    >
                      Convert {kind}
                    </button>
                  ))}
                </span>
              ))}
            </fieldset>
          )}

          {showLocalFog && (
            <fieldset className="lighting-panel-section">
              <legend>Local fog</legend>
              {localFogVolumes == null ? (
                <span data-local-fog-empty="">No local fog volumes</span>
              ) : (
                <>
                  <button
                    type="button"
                    aria-pressed={localFogVolumes.enabled ?? true}
                    aria-label="Local fog volumes enabled"
                    data-local-fog-enabled=""
                    disabled={disabled || onPatchLocalFogConfig === undefined}
                    onClick={() =>
                      onPatchLocalFogConfig?.({
                        enabled: !(localFogVolumes.enabled ?? true),
                      })
                    }
                  >
                    On
                  </button>
                  {(localFogVolumes.volumes ?? []).map((volume) => {
                    const patchVolume = (
                      changes: LocalFogVolumeControlPatch,
                    ): void => {
                      onPatchLocalFogVolume?.(volume.id, changes)
                    }
                    const controlDisabled =
                      disabled || onPatchLocalFogVolume === undefined
                    return (
                      <span
                        key={volume.id}
                        className="lighting-point-row"
                        data-local-fog-volume={volume.id}
                        data-local-fog-kind={volume.kind}
                      >
                        <span data-local-fog-volume-name={volume.id}>
                          {volume.id}
                        </span>
                        <button
                          type="button"
                          aria-pressed={volume.enabled ?? true}
                          aria-label={`Local fog volume ${volume.id} enabled`}
                          data-local-fog-volume-enabled={volume.id}
                          disabled={controlDisabled}
                          onClick={() =>
                            patchVolume({ enabled: !(volume.enabled ?? true) })
                          }
                        >
                          On
                        </button>
                        <input
                          type="number"
                          aria-label={`Local fog volume ${volume.id} density`}
                          data-local-fog-density={volume.id}
                          min={0}
                          max={4}
                          step={0.01}
                          disabled={controlDisabled}
                          value={volume.density ?? ''}
                          placeholder="0.08"
                          onChange={(event) => {
                            const density = parseLightGestureNumber(
                              event.target.value,
                            )
                            if (density !== null) patchVolume({ density })
                          }}
                        />
                        <input
                          type="number"
                          aria-label={`Local fog volume ${volume.id} softness`}
                          data-local-fog-softness={volume.id}
                          min={0}
                          max={1}
                          step={0.05}
                          disabled={controlDisabled}
                          value={volume.softness ?? ''}
                          placeholder="0.25"
                          onChange={(event) => {
                            const softness = parseLightGestureNumber(
                              event.target.value,
                            )
                            if (softness !== null) patchVolume({ softness })
                          }}
                        />
                        {volume.kind === 'cone' && (
                          <input
                            type="number"
                            aria-label={`Local fog volume ${volume.id} range`}
                            data-local-fog-range={volume.id}
                            min={0}
                            step={0.5}
                            disabled={controlDisabled}
                            value={volume.range ?? ''}
                            placeholder={
                              volume.lightId ? 'lamp range' : undefined
                            }
                            onChange={(event) => {
                              const range = parseLightGestureNumber(
                                event.target.value,
                              )
                              if (range !== null) patchVolume({ range })
                            }}
                          />
                        )}
                      </span>
                    )
                  })}
                </>
              )}
            </fieldset>
          )}

          {showCinematicTone && (
            <fieldset className="lighting-panel-section">
              <legend>Cinematic tone</legend>
              <button
                type="button"
                aria-pressed={cinematicTone?.enabled ?? true}
                aria-label="Cinematic tone enabled"
                data-cinematic-tone-enabled=""
                disabled={cinematicToneDisabled}
                onClick={() =>
                  onPatchCinematicTone?.({
                    enabled: !(cinematicTone?.enabled ?? true),
                  })
                }
              >
                On
              </button>
              {cinematicTone != null && (
                <button
                  type="button"
                  aria-label="Clear cinematic tone"
                  data-cinematic-tone-clear=""
                  disabled={cinematicToneDisabled}
                  onClick={() => onPatchCinematicTone?.(null)}
                >
                  Clear
                </button>
              )}
              {cinematicToneNumberFields.map((field) => (
                <input
                  key={field.slug}
                  type="number"
                  aria-label={`Cinematic tone ${field.label}`}
                  data-cinematic-tone={field.slug}
                  min={field.min}
                  max={field.max}
                  step={field.step}
                  disabled={cinematicToneDisabled}
                  value={cinematicTone?.[field.field] ?? ''}
                  placeholder={field.placeholder}
                  onChange={(event) => {
                    const parsed = parseLightGestureNumber(
                      event.target.value,
                    )
                    if (parsed !== null) {
                      const changes: CinematicToneControlPatch = {}
                      ;(changes as Record<string, number>)[field.field] =
                        parsed
                      onPatchCinematicTone?.(changes)
                    }
                  }}
                />
              ))}
              <select
                aria-label="Cinematic tone cell anchoring"
                data-cinematic-tone-anchor=""
                disabled={cinematicToneDisabled}
                value={cinematicTone?.anchor ?? 'rest'}
                onChange={(event) =>
                  onPatchCinematicTone?.({
                    anchor: event.target.value as 'rest' | 'screen',
                  })
                }
              >
                <option value="rest">rest</option>
                <option value="screen">screen</option>
              </select>
              <select
                aria-label="Cinematic tone local-light coupling"
                data-cinematic-tone-local-coupling=""
                disabled={cinematicToneDisabled}
                value={cinematicTone?.localCoupling ?? 'independent'}
                onChange={(event) =>
                  onPatchCinematicTone?.({
                    localCoupling: event.target.value as
                      | 'independent'
                      | 'legacy',
                  })
                }
              >
                <option value="independent">independent</option>
                <option value="legacy">legacy</option>
              </select>
            </fieldset>
          )}

          {showSeededParticles && (
            <fieldset className="lighting-panel-section">
              <legend>Seeded particles</legend>
              {seededParticles == null ? (
                <span data-seeded-particles-empty="">
                  No seeded particle emitters
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    aria-pressed={seededParticles.enabled ?? true}
                    aria-label="Seeded particles enabled"
                    data-seeded-particles-enabled=""
                    disabled={disabled || onPatchSeededParticlesConfig === undefined}
                    onClick={() =>
                      onPatchSeededParticlesConfig?.({
                        enabled: !(seededParticles.enabled ?? true),
                      })
                    }
                  >
                    On
                  </button>
                  {(seededParticles.emitters ?? []).map((emitter) => {
                    const patchEmitter = (
                      changes: SeededParticleEmitterControlPatch,
                    ): void => {
                      onPatchSeededParticleEmitter?.(emitter.id, changes)
                    }
                    const controlDisabled =
                      disabled || onPatchSeededParticleEmitter === undefined
                    return (
                      <span
                        key={emitter.id}
                        className="lighting-point-row"
                        data-seeded-particle-emitter={emitter.id}
                      >
                        <span data-seeded-particle-name={emitter.id}>
                          {emitter.id}
                        </span>
                        <button
                          type="button"
                          aria-pressed={emitter.enabled ?? true}
                          aria-label={`Seeded particle emitter ${emitter.id} enabled`}
                          data-seeded-particle-enabled={emitter.id}
                          disabled={controlDisabled}
                          onClick={() =>
                            patchEmitter({ enabled: !(emitter.enabled ?? true) })
                          }
                        >
                          On
                        </button>
                        <select
                          aria-label={`Seeded particle emitter ${emitter.id} preset`}
                          data-seeded-particle-preset={emitter.id}
                          disabled={controlDisabled}
                          value={emitter.preset ?? ''}
                          onChange={(event) => {
                            const preset = event.target.value
                            if (
                              preset === 'dust' ||
                              preset === 'exhaust' ||
                              preset === 'haze'
                            ) {
                              patchEmitter({ preset })
                            }
                          }}
                        >
                          <option value="">custom</option>
                          <option value="dust">dust</option>
                          <option value="exhaust">exhaust</option>
                          <option value="haze">haze</option>
                        </select>
                        {seededParticleNumberFields.map((field) => (
                          <input
                            key={field.slug}
                            type="number"
                            aria-label={`Seeded particle emitter ${emitter.id} ${field.label}`}
                            data-seeded-particle-field={emitter.id}
                            data-seeded-particle-kind={field.slug}
                            min={field.min}
                            max={field.max}
                            step={field.step}
                            disabled={controlDisabled}
                            value={emitter[field.field] ?? ''}
                            placeholder={seededParticleFieldPlaceholder(
                              emitter,
                              field.field,
                            )}
                            onChange={(event) => {
                              const parsed = parseLightGestureNumber(
                                event.target.value,
                              )
                              if (parsed !== null) {
                                const changes: SeededParticleEmitterControlPatch =
                                  {}
                                ;(changes as Record<string, number>)[
                                  field.field
                                ] = parsed
                                patchEmitter(changes)
                              }
                            }}
                          />
                        ))}
                      </span>
                    )
                  })}
                </>
              )}
            </fieldset>
          )}

          {showContactAO && (
            <fieldset className="lighting-panel-section">
              <legend>Ambient occlusion</legend>
              <button
                type="button"
                aria-pressed={contactAO?.enabled ?? true}
                aria-label="Ambient occlusion enabled"
                data-contact-ao-enabled=""
                disabled={contactAODisabled}
                onClick={() =>
                  onPatchContactAO?.({
                    enabled: !(contactAO?.enabled ?? true),
                  })
                }
              >
                On
              </button>
              {contactAO != null && (
                <button
                  type="button"
                  aria-label="Clear ambient occlusion"
                  data-contact-ao-clear=""
                  disabled={contactAODisabled}
                  onClick={() => onPatchContactAO?.(null)}
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                aria-pressed={contactAO?.screenEnabled ?? true}
                aria-label="Ambient occlusion screen-space AO"
                data-contact-ao-screen-enabled=""
                disabled={contactAODisabled}
                onClick={() =>
                  onPatchContactAO?.({
                    screenEnabled: !(contactAO?.screenEnabled ?? true),
                  })
                }
              >
                Screen AO
              </button>
              <button
                type="button"
                aria-pressed={contactAO?.contactEnabled ?? true}
                aria-label="Ambient occlusion contact shadows"
                data-contact-ao-contact-enabled=""
                disabled={contactAODisabled}
                onClick={() =>
                  onPatchContactAO?.({
                    contactEnabled: !(contactAO?.contactEnabled ?? true),
                  })
                }
              >
                Contact shadows
              </button>
              <button
                type="button"
                aria-pressed={contactAO?.bakeEnabled ?? false}
                aria-label="Ambient occlusion baked vertex occlusion"
                data-contact-ao-bake-enabled=""
                disabled={contactAODisabled}
                onClick={() =>
                  onPatchContactAO?.({
                    bakeEnabled: !(contactAO?.bakeEnabled ?? false),
                  })
                }
              >
                Baked occlusion
              </button>
              {contactAOBake != null && (
                <div className="lighting-panel-contact-ao-bake" data-contact-ao-bake="">
                  <span data-contact-ao-version-key="">
                    Version key: {contactAOBake.versionKey}
                  </span>
                  <span data-contact-ao-static-only="">
                    {contactAOBake.staticOnly ? 'Static-only bake' : 'Animated geometry · bake refused'}
                  </span>
                  <button
                    type="button"
                    aria-label="Bake crevice occlusion"
                    data-contact-ao-bake-action=""
                    disabled={contactAODisabled || onBakeContactAO === undefined || !contactAOBake.staticOnly}
                    onClick={() => onBakeContactAO?.()}
                  >
                    Bake crevice occlusion
                  </button>
                </div>
              )}
              {artProfiles !== undefined && (
                <fieldset className="lighting-panel-art-profiles" data-art-profiles="">
                  <legend>Art profiles</legend>
                  <select
                    aria-label="Art profile"
                    data-art-profile-picker=""
                    disabled={disabled || onSelectArtProfile === undefined}
                    value={activeArtProfileId ?? ''}
                    onChange={(event) =>
                      onSelectArtProfile?.(
                        event.target.value === '' ? null : event.target.value,
                      )
                    }
                  >
                    <option value="">Legacy (no profile)</option>
                    {artProfiles.map((profile) => (
                      <option key={profile.id} value={profile.id}>
                        {profile.name} · {profile.requiredTier}
                      </option>
                    ))}
                  </select>
                  {(['full', 'reduced', 'minimal'] as const).map((tier) => (
                    <button
                      key={tier}
                      type="button"
                      aria-pressed={artProfileTier === tier}
                      aria-label={`Art profile tier ${tier}`}
                      data-art-profile-tier={tier}
                      disabled={disabled || onSelectArtProfileTier === undefined}
                      onClick={() => onSelectArtProfileTier?.(tier)}
                    >
                      {tier}
                    </button>
                  ))}
                  {artProfilePreview !== null && (
                    <div data-art-profile-diff="">
                      <span data-art-profile-field-count="">
                        Fields: {artProfilePreview.diffFields.join(', ') || 'none'}
                      </span>
                      {artProfilePreview.downgrades.map((line, index) => (
                        <span key={`d${index}`} data-art-profile-downgrade="">
                          {line}
                        </span>
                      ))}
                      {artProfilePreview.refusals.map((line, index) => (
                        <span key={`r${index}`} data-art-profile-refusal="">
                          {line}
                        </span>
                      ))}
                    </div>
                  )}
                  <button
                    type="button"
                    aria-label="Apply art profile"
                    data-art-profile-apply=""
                    disabled={
                      disabled ||
                      onApplyArtProfile === undefined ||
                      (artProfilePreview?.refusals.length ?? 0) > 0
                    }
                    onClick={() => onApplyArtProfile?.()}
                  >
                    Apply profile
                  </button>
                </fieldset>
              )}
              {contactAONumberFields.map((field) => (
                <input
                  key={field.slug}
                  type="number"
                  aria-label={`Ambient occlusion ${field.label}`}
                  data-contact-ao={field.slug}
                  min={field.min}
                  max={field.max}
                  step={field.step}
                  disabled={contactAODisabled}
                  value={contactAO?.[field.field] ?? ''}
                  placeholder={field.placeholder}
                  onChange={(event) => {
                    const parsed = parseLightGestureNumber(
                      event.target.value,
                    )
                    if (parsed !== null) {
                      const changes: ContactAOControlPatch = {}
                      ;(changes as Record<string, number>)[field.field] =
                        parsed
                      onPatchContactAO?.(changes)
                    }
                  }}
                />
              ))}
            </fieldset>
          )}
        </div>
      )}
    </div>
  )
}
