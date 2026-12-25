/**
 * D3 (`lowpoly-modler-5pss.6.3`): explicit shot camera, punctual light and
 * material-behavior export planning + portable sidecar emission + parse-back
 * validation.
 *
 * Pure, read-only planning over a pinned {@link ProjectDocument}: no GLB bytes,
 * no guessed engine binaries, no file writes and no mutation of the editor
 * document, playhead, selection or undo history. The planner consumes the D1
 * {@link CinematicDeliveryPlan} header / stable IDs / fingerprint and the D2
 * {@link RuntimeBakePlan} `cameraTracks` / `lensKeys` / `cuts` / `events`, then
 * emits:
 *
 * - perspective camera nodes with baked world TRS, focus/aim along local -Z,
 *   separate lens keys and explicit half-open cut spans (camera selection and
 *   lens animation stay separate lanes when the target lacks a channel);
 * - compatible punctual lights (typed point/spot/directional + legacy
 *   presentation points/directional) resolved through the native light
 *   evaluator so world aims survive parent transforms and sampled light lanes,
 *   with cone half-angles, range and intensity conversions documented;
 * - animated material emissive / emissiveStrength / opacity / tint sampled
 *   through the native property-lane evaluator, with color space, blending,
 *   fog ordering and glow response documented per profile;
 * - an explicit per-effect `exact|baked|sidecar|omitted|error` ledger; area
 *   lights are never silently downgraded to points, orthographic cameras are
 *   never silently converted to perspective, and glow / fog / dither are
 *   rejected or carried in named sidecars with visible loss records;
 * - a parse-back validator checking target units, cone half-angles [0,90),
 *   camera direction (-Z), and sampled aim / FOV / light / emission parity
 *   against the native reference, plus native-only lighting lines paired with
 *   the emitted data they describe.
 *
 * Profile conversions describe candidate target conventions only. Intensity is
 * renderer-relative and stays `calibrationStatus: 'unverified'` until a host
 * probe (D5–D7) measures it; `playbackVerified: false` throughout.
 */

import { ANIMATION_FPS, cameraProjectionFor, type AnimationClip } from '../editor/animationTypes'
import {
  documentClipCameraOptions,
  normalizeQuaternion,
} from '../editor/animationPose'
import { sampleShotCameraRig as resolveShotCameraRig } from '../editor/cameraRigs'
import {
  evaluateClipLightRig,
  evaluateLightRig,
  LIGHT_PROPERTY_REGISTRY,
  worldSpaceLightRecord,
  type EvaluatedLightRig,
  type EvaluatedTypedLight,
  type LightEvaluationDiagnostic,
} from '../editor/lightEvaluation'
import {
  overlayPropertyValue,
  resolvePropertyTracks,
  restPropertyValue,
  samplePropertyTracks,
  PROPERTY_LANE_REGISTRY,
  type SampledPropertyOverlay,
} from '../editor/propertyLanes'
import { documentTypedLights, type TypedLightKind } from '../editor/typedLights'
import type { NamedCameraRecord, ProjectDocument, Quaternion, Vec3 } from '../editor/document'
import { sha256HexSync } from './familyDelivery'
import { glbAssetExtrasForDocument, summarizeNativeOnlyLightingEffects } from './lightingLimitations'
import {
  canonicalCinematicJson,
  cinematicSourceFingerprint,
  CINEMATIC_DELIVERY_PLANNER_VERSION,
  CINEMATIC_EXPORT_CONVENTIONS,
  CINEMATIC_SOURCE_CONVENTIONS,
  CINEMATIC_TIME_ROUNDING_RULE,
  planCinematicDelivery,
  PLAIN_IMPORT_PROFILE,
  PORTABLE_GLB_PROFILE,
  PROPOSED_GODOT_CINEMATIC_PROFILE,
  type CinematicDeliveryPlan,
  type CinematicFeatureId,
  type CinematicFeatureResult,
  type CinematicFrameRate,
  type CinematicPlanIssue,
  type CinematicPlanLoss,
  type CinematicTargetProfile,
} from './cinematicDeliveryManifest'
import {
  planRuntimeSequenceBake,
  RUNTIME_SEQUENCE_BAKE_PLANNER_VERSION,
  type RuntimeBakeClip,
  type RuntimeBakeCutSpan,
  type RuntimeBakeLensKey,
  type RuntimeBakePlan,
  type RuntimeBakeSidecarData,
  type RuntimeBakeTrsKey,
} from './runtimeSequenceBake'

export const SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION = 1
export const SHOT_CAMERA_LIGHT_PLANNER_VERSION = 'shot-camera-light-export@1'
export const SHOT_CAMERA_LIGHT_SIDECAR_KIND = 'shot-camera-light-sidecar'
export const SHOT_CAMERA_LIGHT_SIDECAR_DESTINATION = 'cinematic/shot-camera-light.json'

/** D1-aligned split destinations consumed by integration writers. */
export const SHOT_CAMERA_LIGHT_DESTINATIONS = {
  bundle: SHOT_CAMERA_LIGHT_SIDECAR_DESTINATION,
  cameraCuts: 'cinematic/camera-cuts.json',
  lighting: 'cinematic/lighting.json',
  atmosphere: 'cinematic/atmosphere.json',
} as const

export type ShotCameraLightFeatureId =
  | CinematicFeatureId
  | 'cinematic-tone'
  | 'ordered-fog'
  | 'local-fog-volumes'
  | 'seeded-particles'
  | 'contact-ao'
  | 'material-emissive-animation'
  | 'material-opacity-animation'
  | 'art-profile'

export interface ShotLightIntensityConversion {
  /** Documented target unit; candidate convention until measured by a host probe. */
  readonly targetUnit: string
  /** Symbolic conversion rule; no guessed numeric calibration constant. */
  readonly conversion: string
  readonly calibrationStatus: 'calibrated' | 'unverified'
}

export interface ShotCameraLightChannels {
  /** Animated camera world TRS lane. */
  readonly cameraPose: 'baked' | 'sidecar'
  /** Explicit camera selection at cuts; sidecar when the target lacks a channel. */
  readonly cameraSelection: 'channel' | 'sidecar'
  /** FOV/orthoHeight/shift lane; sidecar when the target lacks a channel. */
  readonly lens: 'channel' | 'sidecar'
  readonly materialEmissive: 'baked' | 'sidecar'
  readonly materialOpacity: 'baked' | 'sidecar'
}

export interface ShotLightEncoding {
  readonly punctual: 'exact' | 'sidecar' | 'omitted'
  readonly coneAngleUnit: 'degrees' | 'radians'
  readonly distanceUnit: 'metres' | 'centimetres'
  readonly distanceConversion: string
  readonly intensity: ShotLightIntensityConversion
  /** Area emitters are never reduced to points; exact/sidecar requires a real area adapter. */
  readonly areaLights: 'exact' | 'sidecar' | 'omitted'
}

/** Profile-specific emission policy layered on a D1 {@link CinematicTargetProfile}. */
export interface ShotCameraLightProfile {
  readonly d1: CinematicTargetProfile
  readonly channels: ShotCameraLightChannels
  readonly lightEncoding: ShotLightEncoding
  /** Status policy for presentation effects beyond the D1 24-feature taxonomy. */
  readonly extraEffects: Partial<Record<ShotCameraLightFeatureId, CinematicFeatureResult>>
}

/** Legacy portable GLB: no punctual light or cut/lens channel, sidecars only. */
export const PORTABLE_GLB_SHOT_PROFILE: ShotCameraLightProfile = {
  d1: PORTABLE_GLB_PROFILE,
  channels: {
    cameraPose: 'baked',
    cameraSelection: 'sidecar',
    lens: 'sidecar',
    materialEmissive: 'sidecar',
    materialOpacity: 'sidecar',
  },
  lightEncoding: {
    punctual: 'omitted',
    coneAngleUnit: 'degrees',
    distanceUnit: 'metres',
    distanceConversion: 'No target light channel; source metres recorded verbatim.',
    intensity: {
      targetUnit: 'none (plain GLB has no light channel)',
      conversion: 'Source linear multiplier recorded as data only; no target conversion.',
      calibrationStatus: 'unverified',
    },
    areaLights: 'omitted',
  },
  extraEffects: {
    'cinematic-tone': 'omitted',
    fog: 'omitted',
    'ordered-fog': 'omitted',
    'local-fog-volumes': 'omitted',
    'seeded-particles': 'omitted',
    'contact-ao': 'omitted',
    'material-emissive-animation': 'sidecar',
    'material-opacity-animation': 'sidecar',
    'art-profile': 'omitted',
  },
}

/**
 * Proposed Godot cinematic reconstruction (D3/D5): sidecar lights, selection
 * and lens; radians for cone half-angles; renderer-relative intensity stays
 * unverified until the D5 probe measures it. Area lights remain unsupported.
 */
export const GODOT_CINEMATIC_SHOT_PROFILE: ShotCameraLightProfile = {
  d1: PROPOSED_GODOT_CINEMATIC_PROFILE,
  channels: {
    cameraPose: 'baked',
    cameraSelection: 'sidecar',
    lens: 'sidecar',
    materialEmissive: 'sidecar',
    materialOpacity: 'sidecar',
  },
  lightEncoding: {
    punctual: 'sidecar',
    coneAngleUnit: 'radians',
    distanceUnit: 'metres',
    distanceConversion: 'Source metres (1 m → 1 Godot unit); candidate convention, host-unverified.',
    intensity: {
      targetUnit: 'engine Light3D energy (renderer-relative)',
      conversion: 'targetEnergy = sourceLinearIntensity × K_intensity(profile, renderer); K_intensity requires measured calibration against native reference.',
      calibrationStatus: 'unverified',
    },
    areaLights: 'omitted',
  },
  extraEffects: {
    'cinematic-tone': 'sidecar',
    fog: 'sidecar',
    'ordered-fog': 'sidecar',
    'local-fog-volumes': 'sidecar',
    'seeded-particles': 'sidecar',
    'contact-ao': 'sidecar',
    'material-emissive-animation': 'sidecar',
    'material-opacity-animation': 'sidecar',
    'art-profile': 'sidecar',
  },
}

/**
 * Candidate punctual-channel glTF profile (unverified): records the documented
 * glTF `KHR_lights_punctual` units — cone half-angles in radians, intensity in
 * candela (point/spot) / lux (directional), range in metres — with explicit
 * calibration status for the renderer-relative multiplier conversion.
 */
export const PUNCTUAL_CHANNEL_SHOT_PROFILE: ShotCameraLightProfile = {
  d1: {
    ...PORTABLE_GLB_PROFILE,
    profileId: 'candidate-punctual-channel',
    profileVersion: 1,
    adapterVersion: 'candidate (D3 profile; D5–D7 pending)',
    evidenceStatus: 'unverified',
    capabilities: {
      ...PORTABLE_GLB_PROFILE.capabilities,
      'camera-lens-animation': 'exact',
      'directional-light': 'exact',
      'point-lights': 'exact',
      'spot-lights': 'exact',
    },
  },
  channels: {
    cameraPose: 'baked',
    cameraSelection: 'sidecar',
    lens: 'channel',
    materialEmissive: 'baked',
    materialOpacity: 'baked',
  },
  lightEncoding: {
    punctual: 'exact',
    coneAngleUnit: 'radians',
    distanceUnit: 'metres',
    distanceConversion: 'Source metres → glTF metres (scale 1); no root scale.',
    intensity: {
      targetUnit: 'candela (point/spot), lux (directional)',
      conversion: 'targetIntensity = sourceLinearIntensity × K_cd or K_lux; renderer-relative calibration must be measured before host use.',
      calibrationStatus: 'unverified',
    },
    areaLights: 'omitted',
  },
  extraEffects: {
    'cinematic-tone': 'omitted',
    fog: 'omitted',
    'ordered-fog': 'omitted',
    'local-fog-volumes': 'omitted',
    'seeded-particles': 'omitted',
    'contact-ao': 'omitted',
    'material-emissive-animation': 'baked',
    'material-opacity-animation': 'baked',
    'art-profile': 'omitted',
  },
}

export const PLAIN_IMPORT_SHOT_PROFILE: ShotCameraLightProfile = {
  d1: PLAIN_IMPORT_PROFILE,
  channels: {
    cameraPose: 'sidecar',
    cameraSelection: 'sidecar',
    lens: 'sidecar',
    materialEmissive: 'sidecar',
    materialOpacity: 'sidecar',
  },
  lightEncoding: { ...PORTABLE_GLB_SHOT_PROFILE.lightEncoding },
  extraEffects: { ...PORTABLE_GLB_SHOT_PROFILE.extraEffects },
}

export interface ShotCameraLightRequest {
  /** Pinned source document; never mutated. */
  readonly document: ProjectDocument
  /** D3 profile (or a plain D1 profile, which maps to the portable-GLB channel policy). */
  readonly profile?: ShotCameraLightProfile | CinematicTargetProfile
  /** Named sequence (clip id wins, else unique name). Required by D3. */
  readonly sequence?: { readonly clipId?: string; readonly clipName?: string }
  /** D2 bake plan; when omitted, computed from the same pinned source. */
  readonly bake?: RuntimeBakePlan
  readonly outputFrameRate?: CinematicFrameRate
  readonly requiredFeatures?: readonly ShotCameraLightFeatureId[]
  readonly sourceFingerprint?: string
  readonly adapterVersion?: string
  readonly exporterVersion?: string
  /** Explicit native comparison sample frames (defaults to D2 `clips[].sampleFrames`). */
  readonly sampleFrames?: readonly number[]
  readonly aimToleranceDegrees?: number
  readonly fovToleranceDegrees?: number
  readonly emissionTolerance?: number
}

export interface ShotLightConversions {
  readonly sourceIntensityUnit: 'linear-multiplier'
  readonly sourceColorSpace: 'sRGB authored bytes; linear-light evaluated RGB'
  readonly targetConeAngleUnit: 'degrees' | 'radians'
  readonly coneHalfAngleRule: string
  readonly targetDistanceUnit: 'metres' | 'centimetres'
  readonly distanceRule: string
  readonly intensityTargetUnit: string
  readonly intensityRule: string
  readonly calibrationStatus: 'calibrated' | 'unverified'
  readonly rendererRelativeWarning: string
}

export interface ShotCameraLightHeader {
  readonly schemaVersion: typeof SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION
  readonly kind: typeof SHOT_CAMERA_LIGHT_SIDECAR_KIND
  readonly plannerVersion: string
  readonly d1PlannerVersion: string
  readonly d2PlannerVersion: string
  readonly adapterVersion: string
  readonly exporterVersion: string
  readonly profileId: string
  readonly profileVersion: number
  readonly profileEvidenceStatus: CinematicTargetProfile['evidenceStatus']
  readonly source: CinematicDeliveryPlan['header']['source']
  readonly sequence: CinematicDeliveryPlan['sequence']
  readonly conventions: {
    readonly source: typeof CINEMATIC_SOURCE_CONVENTIONS
    readonly export: typeof CINEMATIC_EXPORT_CONVENTIONS
    readonly timeRoundingRule: typeof CINEMATIC_TIME_ROUNDING_RULE
    readonly sourceFrameRate: CinematicFrameRate
    readonly outputFrameRate: CinematicFrameRate
    readonly cameraForward: 'local -Z unit forward; focus = distance along -Z (metres); aimPoint = eye + forward * focus'
    readonly units: {
      readonly position: 'metres'
      readonly focus: 'metres'
      readonly range: 'metres'
      readonly fov: 'degrees (vertical)'
      readonly orthoHeight: 'metres'
      readonly shift: 'normalized frame widths/heights'
      readonly coneHalfAngles: 'degrees in source, 0 <= inner <= outer < 90'
      readonly intensity: 'linear-multiplier (renderer-relative)'
      readonly color: 'sRGB bytes authored; linear-rgb evaluated'
    }
  }
  readonly channels: ShotCameraLightChannels
  readonly conversions: ShotLightConversions
  readonly materialNotes: {
    readonly colorSpace: 'linear-rgb emissive / linear-rgb tint; authored sRGB base colour'
    readonly blending: 'opaque when opacity = 1, alpha-blend otherwise; consumers preserve blend ordering'
    readonly emissiveResponse: 'linear emissive × emissiveStrength; glow post pass attenuates before bloom extraction per profile'
    readonly fogOrdering: 'surface shading → emissive response → ordered fog/local fog volumes → glow/display post pass; native shader reconstruction required'
    readonly glowResponse: 'native bloom is a post pass; profile sidecar carries the authored flag, never a baked emission'
  }
  readonly d1PlanFingerprint: string
  readonly d2PlanFingerprint: string
}

export interface ExportedFocusKey {
  readonly sourceFrame: number
  readonly outputFrame: number
  readonly sourceSeconds: number
  readonly outputSeconds: number
  /** Distance along local -Z to the aim point, in metres. */
  readonly focusMeters: number
  readonly forward: Vec3
  readonly aimPoint: Vec3
}

export interface ExportedCameraBinding {
  readonly cameraRecordId: string
  readonly savedCameraBinding: NamedCameraRecord['binding'] | null
  readonly rigId: string | null
  readonly shotId: string | null
  /** World aim and position resolved through all parent/rig transforms. */
  readonly worldAimPreserved: boolean
}

/** One perspective camera node with baked world TRS (D2 `cameraTracks`). */
export interface ExportedCameraNode {
  readonly sourceId: string
  readonly runtimeName: string
  readonly exportPath: string
  readonly clipId: string
  readonly cutId: string
  readonly cameraRecordId: string
  readonly projection: 'perspective'
  readonly keys: readonly RuntimeBakeTrsKey[]
  readonly focusKeys: readonly ExportedFocusKey[]
  readonly lensKeys: readonly RuntimeBakeLensKey[]
  readonly binding: ExportedCameraBinding
}

/** Orthographic shots are carried verbatim, never turned into perspective. */
export interface ExportedOrthographicCamera {
  readonly sourceId: string
  readonly runtimeName: string
  readonly exportPath: string
  readonly clipId: string
  readonly cutId: string
  readonly cameraRecordId: string
  readonly projection: 'orthographic'
  readonly keys: readonly RuntimeBakeTrsKey[]
  readonly lensKeys: readonly RuntimeBakeLensKey[]
  readonly near: number | null
  readonly far: number | null
  readonly notConvertedToPerspective: true
}

export interface ShotCutSpan extends RuntimeBakeCutSpan {
  readonly d1CutId: string
  readonly runtimeName: string
  readonly projection: 'perspective' | 'orthographic'
}

export interface ShotCameraSelectionLane {
  readonly placement: 'channel' | 'sidecar'
  readonly basis: 'explicit-cut-spans'
  readonly clipId: string
  readonly cutIds: readonly string[]
  readonly spans: readonly ShotCutSpan[]
  readonly note: string
}

export interface ShotLensLane {
  readonly placement: 'channel' | 'sidecar'
  readonly basis: 'per-cut-lens-keys'
  readonly keys: readonly RuntimeBakeLensKey[]
  readonly note: string
}

export interface ExportedLightKey {
  readonly sourceFrame: number
  readonly outputFrame: number
  readonly sourceSeconds: number
  readonly outputSeconds: number
  readonly position: Vec3
  /** World unit quaternion (XYZW) with local -Z forward. */
  readonly rotation: Quaternion
  readonly forward: Vec3
  readonly aimPoint: Vec3 | null
  readonly aiming: boolean
  /** Effective sampled intensity (linear multiplier; 0 when disabled). */
  readonly intensity: number
  /** Effective range in metres (null for directional). */
  readonly range: number | null
  readonly rangeTarget: number | null
  readonly colorSrgb: readonly [number, number, number]
  readonly colorLinear: readonly [number, number, number]
  readonly innerConeAngleDegrees: number | null
  readonly outerConeAngleDegrees: number | null
  readonly innerConeAngleTarget: number | null
  readonly outerConeAngleTarget: number | null
  readonly enabled: boolean
  readonly diagnostics: readonly LightEvaluationDiagnostic[]
}

export interface ExportedLightNode {
  readonly sourceId: string
  readonly sourceKind: 'typed' | 'legacy-presentation'
  readonly kind: TypedLightKind
  readonly name?: string
  readonly status: CinematicFeatureResult
  readonly parentNodeId: string | null
  readonly aimTargetNodeId: string | null
  readonly worldAimPreserved: boolean
  /** Derived quaternion for legacy presentation directional (world direction → -Z). */
  readonly rotationDerived: boolean
  readonly keys: readonly ExportedLightKey[]
  readonly conversion: ShotLightConversions
}

/**
 * A light emitter that is not emitted as a compatible punctual light node.
 * Covers typed lights and legacy presentation point/directional emitters;
 * non-punctual presentation effects (ambient, glow, dither, fog, particles,
 * AO) are accounted for in `effects[]`, `losses[]` and `nativeOnlyLighting[]`.
 */
export interface UnsupportedLightRecord {
  readonly sourceId: string
  readonly kind: TypedLightKind
  readonly status: CinematicFeatureResult
  readonly reason: string
  readonly width?: number
  readonly height?: number
  readonly range?: number
  /** Area emitters are never silently reduced to one point light. */
  readonly downgradedToPoint: false
}

export interface ExportedMaterialKey {
  readonly sourceFrame: number
  readonly outputFrame: number
  readonly sourceSeconds: number
  readonly outputSeconds: number
  readonly emissive: readonly [number, number, number]
  readonly emissiveStrength: number
  readonly opacity: number
  readonly tint: readonly [number, number, number]
  /** Linear emissive × emissiveStrength (profile glow response input). */
  readonly emission: readonly [number, number, number]
}

export interface ExportedMaterialBehavior {
  readonly sourceId: string
  readonly name: string
  readonly colorSpace: 'linear-rgb'
  readonly blending: 'opaque' | 'alpha-blend'
  readonly laneProperties: readonly string[]
  readonly rest: {
    readonly emissive: readonly [number, number, number]
    readonly emissiveStrength: number
    readonly opacity: number
    readonly tint: readonly [number, number, number]
  }
  readonly keys: readonly ExportedMaterialKey[]
  readonly fogOrdering: string
  readonly glowResponse: string
}

export interface ShotEffectEntry {
  readonly feature: ShotCameraLightFeatureId
  readonly required: boolean
  readonly status: CinematicFeatureResult
  readonly sourceIds: readonly string[]
  readonly reason: string
  readonly reconstruction: string
  readonly sidecarDestination: string | null
  readonly emitted: boolean
  readonly lightingLimitation?: string
}

export interface ShotAtmosphereSidecar {
  readonly feature: ShotCameraLightFeatureId
  readonly sourceId: string
  readonly destination: string
  readonly status: 'sidecar'
  readonly authored: unknown
  readonly reconstruction: string
}

export interface NativeOnlyLightingLine {
  /** Verbatim `summarizeNativeOnlyLightingEffects` line. */
  readonly line: string
  readonly feature: ShotCameraLightFeatureId
  readonly status: CinematicFeatureResult
  readonly emittedIds: readonly string[]
  readonly sidecarDestination: string | null
}

export interface ShotLightingSummary {
  readonly emittedPointLights: readonly string[]
  readonly emittedSpotLights: readonly string[]
  readonly emittedDirectionalLights: readonly string[]
  readonly unsupportedAreaLights: readonly string[]
  readonly animatedMaterialIds: readonly string[]
  readonly sidecarEffectIds: readonly string[]
  readonly omittedEffectIds: readonly string[]
  readonly errorEffectIds: readonly string[]
  /** Native-only lines paired with the emitted status/ids above. */
  readonly nativeOnlyLineCount: number
}

export interface ShotCameraLightValidationMeasurements {
  readonly sampledFrames: number
  readonly checkedCameras: number
  readonly checkedLights: number
  readonly checkedMaterials: number
  readonly maxAimErrorDegrees: number
  readonly maxFovErrorDegrees: number
  readonly maxPositionErrorMeters: number
  readonly maxFocusErrorMeters: number
  readonly maxLightAimErrorDegrees: number
  readonly maxEmissiveError: number
  readonly maxOpacityError: number
}

export type ShotCameraLightValidationSection =
  | 'schema'
  | 'targets'
  | 'units'
  | 'cone-angles'
  | 'camera-direction'
  | 'sampled-comparison'
  | 'native-only-lighting'

export interface ShotCameraLightValidation {
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly warnings: readonly string[]
  readonly sections: Readonly<Record<ShotCameraLightValidationSection, boolean>>
  readonly units: {
    readonly positionMetres: boolean
    readonly targetUnitsDocumented: boolean
    readonly timeRateValid: boolean
    readonly cameraForwardMinusZ: boolean
  }
  readonly coneAngles: {
    readonly checked: number
    readonly maxOuterDegrees: number
    readonly valid: boolean
  }
  readonly cameraDirection: {
    readonly checked: number
    readonly maxAimErrorDegrees: number
    readonly maxFovErrorDegrees: number
    readonly valid: boolean
  }
  readonly targetReferences: {
    readonly checked: number
    readonly missingIds: readonly string[]
    readonly valid: boolean
  }
  readonly nativeOnlyLighting: {
    readonly verbatim: boolean
    readonly coveredLines: number
    readonly totalLines: number
    readonly valid: boolean
  }
  readonly measurements: ShotCameraLightValidationMeasurements
}

export interface ShotCameraLightSidecarData {
  readonly schemaVersion: typeof SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION
  readonly kind: typeof SHOT_CAMERA_LIGHT_SIDECAR_KIND
  readonly destination: string
  readonly header: ShotCameraLightHeader
  readonly cameras: readonly ExportedCameraNode[]
  readonly orthographicCameras: readonly ExportedOrthographicCamera[]
  readonly cameraSelection: ShotCameraSelectionLane
  readonly lens: ShotLensLane
  readonly cuts: readonly ShotCutSpan[]
  readonly lights: readonly ExportedLightNode[]
  readonly unsupportedLights: readonly UnsupportedLightRecord[]
  readonly materials: readonly ExportedMaterialBehavior[]
  readonly effects: readonly ShotEffectEntry[]
  readonly atmosphere: readonly ShotAtmosphereSidecar[]
  readonly nativeOnlyLighting: readonly NativeOnlyLightingLine[]
  readonly lightingSummary: ShotLightingSummary
  readonly validation: ShotCameraLightValidation
  readonly evidence: {
    readonly planner: string
    readonly sourceFingerprint: string
    readonly planFingerprint: string
    readonly d1PlanFingerprint: string
    readonly d2PlanFingerprint: string
    readonly playbackVerified: false
  }
}

export interface ShotCameraLightArtifact {
  readonly artifactId: string
  readonly destination: string
  readonly kind: 'sidecar'
  readonly featureIds: readonly ShotCameraLightFeatureId[]
}

export interface ShotCameraLightExportPlan {
  readonly schemaVersion: typeof SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION
  readonly kind: 'shot-camera-light-export-plan'
  readonly plannerVersion: string
  readonly status: 'ready' | 'ready-with-losses' | 'blocked'
  readonly ok: boolean
  readonly readyToWrite: boolean
  readonly header: ShotCameraLightHeader
  readonly cameras: readonly ExportedCameraNode[]
  readonly orthographicCameras: readonly ExportedOrthographicCamera[]
  readonly cameraSelection: ShotCameraSelectionLane
  readonly lens: ShotLensLane
  readonly cuts: readonly ShotCutSpan[]
  readonly lights: readonly ExportedLightNode[]
  readonly unsupportedLights: readonly UnsupportedLightRecord[]
  readonly materials: readonly ExportedMaterialBehavior[]
  readonly effects: readonly ShotEffectEntry[]
  readonly atmosphere: readonly ShotAtmosphereSidecar[]
  readonly nativeOnlyLighting: readonly NativeOnlyLightingLine[]
  readonly lightingSummary: ShotLightingSummary
  readonly events: RuntimeBakeSidecarData['events']
  readonly sidecar: ShotCameraLightSidecarData
  readonly artifacts: readonly ShotCameraLightArtifact[]
  readonly losses: readonly CinematicPlanLoss[]
  readonly issues: readonly CinematicPlanIssue[]
  readonly validation: ShotCameraLightValidation
  readonly evidence: {
    readonly planner: string
    readonly sourceFingerprint: string
    readonly planFingerprint: string
    readonly d1PlanFingerprint: string
    readonly d2PlanFingerprint: string
    readonly playbackVerified: false
    readonly notes: readonly string[]
  }
  readonly legacy: {
    readonly legacyExportsUnchanged: true
    readonly note: string
  }
}

export class ShotCameraLightExportBlockedError extends Error {
  readonly issues: readonly CinematicPlanIssue[]
  readonly errors: readonly string[]
  constructor(plan: ShotCameraLightExportPlan) {
    const first = plan.issues.find((i) => i.severity === 'error')?.message
    super(
      `Shot camera/light export blocked before writes (${plan.header.profileId}): ` +
        `${first ?? 'plan errors'}${plan.validation.errors.length > 0 ? ` — parse-back: ${plan.validation.errors[0]}` : ''}`,
    )
    this.name = 'ShotCameraLightExportBlockedError'
    this.issues = plan.issues
    this.errors = plan.validation.errors
  }
}

/** Gate before any downstream sidecar write: throws when blocked. */
export function assertShotCameraLightExportReady(plan: ShotCameraLightExportPlan): void {
  if (!plan.ok) throw new ShotCameraLightExportBlockedError(plan)
}

export interface ShotCameraLightValidationOptions {
  readonly document?: ProjectDocument
  readonly clip?: AnimationClip
  readonly bake?: RuntimeBakePlan
  readonly profile?: ShotCameraLightProfile
  readonly aimToleranceDegrees?: number
  readonly fovToleranceDegrees?: number
  readonly emissionTolerance?: number
}

// ---------------------------------------------------------------------------
// Deterministic helpers and documented conversions
// ---------------------------------------------------------------------------

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const DEFAULT_AIM_TOLERANCE_DEGREES = 0.1
const DEFAULT_FOV_TOLERANCE_DEGREES = 0.1
const DEFAULT_EMISSION_TOLERANCE = 1e-4
const UNIT_LENGTH_TOLERANCE = 1e-3
const MAX_CONE_ANGLE_DEGREES = 90
const DEG_TO_RAD = Math.PI / 180

function round6(n: number): number {
  const v = Math.round(n * 1e6) / 1e6
  return Object.is(v, -0) ? 0 : v
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isVec3(value: unknown): value is Vec3 {
  return isRecord(value)
    && typeof value.x === 'number' && Number.isFinite(value.x)
    && typeof value.y === 'number' && Number.isFinite(value.y)
    && typeof value.z === 'number' && Number.isFinite(value.z)
}

function isQuaternion(value: unknown): value is Quaternion {
  return isRecord(value)
    && typeof value.x === 'number' && Number.isFinite(value.x)
    && typeof value.y === 'number' && Number.isFinite(value.y)
    && typeof value.z === 'number' && Number.isFinite(value.z)
    && typeof value.w === 'number' && Number.isFinite(value.w)
}

function isRgbTuple(value: unknown): value is readonly [number, number, number] {
  return Array.isArray(value) && value.length === 3
    && value.every((c) => typeof c === 'number' && Number.isFinite(c))
}

function cloneVec3(v: Vec3): Vec3 {
  return { x: v.x, y: v.y, z: v.z }
}

function normalizeVec3(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z)
  if (!(len > 0) || !Number.isFinite(len)) return { x: 0, y: 0, z: -1 }
  return { x: v.x / len, y: v.y / len, z: v.z / len }
}

function vecDistance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function dotVec3(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function angleDegrees(a: Vec3, b: Vec3): number {
  const na = normalizeVec3(a)
  const nb = normalizeVec3(b)
  const cosine = Math.min(1, Math.max(-1, dotVec3(na, nb)))
  return (Math.acos(cosine) * 180) / Math.PI
}

/** Rotate a vector by a unit XYZW quaternion (matches `animationPose.ts`). */
function rotateByQuaternion(vector: Vec3, rotation: Quaternion): Vec3 {
  const { x: qx, y: qy, z: qz, w: qw } = rotation
  const tx = 2 * (qy * vector.z - qz * vector.y)
  const ty = 2 * (qz * vector.x - qx * vector.z)
  const tz = 2 * (qx * vector.y - qy * vector.x)
  return {
    x: vector.x + qw * tx + (qy * tz - qz * ty),
    y: vector.y + qw * ty + (qz * tx - qx * tz),
    z: vector.z + qw * tz + (qx * ty - qy * tx),
  }
}

/** Camera and light local forward is -Z (glTF / native convention). */
function forwardOf(rotation: Quaternion): Vec3 {
  return normalizeVec3(rotateByQuaternion({ x: 0, y: 0, z: -1 }, rotation))
}

/** Shortest-arc quaternion mapping local -Z to a world direction. */
function quaternionForForward(direction: Vec3): Quaternion {
  const target = normalizeVec3(direction)
  const from = { x: 0, y: 0, z: -1 }
  const d = dotVec3(from, target)
  if (d >= 1 - 1e-12) return { x: 0, y: 0, z: 0, w: 1 }
  if (d <= -1 + 1e-12) return { x: 1, y: 0, z: 0, w: 0 }
  const cx = from.y * target.z - from.z * target.y
  const cy = from.z * target.x - from.x * target.z
  const cz = from.x * target.y - from.y * target.x
  const w = 1 + d
  return normalizeQuaternion({ x: cx, y: cy, z: cz, w })
}

function timeForOutputFrame(
  sourceFrame: number,
  sourceRate: CinematicFrameRate,
  outRate: CinematicFrameRate,
): { outputFrame: number; sourceSeconds: number; outputSeconds: number } {
  const outputFrame = Math.round((sourceFrame * outRate.numerator) / (sourceRate.numerator * outRate.denominator))
  return {
    outputFrame,
    sourceSeconds: round6((sourceFrame * outRate.denominator) / sourceRate.numerator),
    outputSeconds: round6((outputFrame * outRate.denominator) / outRate.numerator),
  }
}

function isShotCameraLightProfile(value: unknown): value is ShotCameraLightProfile {
  return isRecord(value) && isRecord(value.d1) && isRecord(value.channels)
    && isRecord(value.lightEncoding)
}

function resolveProfile(input?: ShotCameraLightProfile | CinematicTargetProfile): ShotCameraLightProfile {
  if (input === undefined) return PORTABLE_GLB_SHOT_PROFILE
  return isShotCameraLightProfile(input) ? input : { ...PORTABLE_GLB_SHOT_PROFILE, d1: input }
}

function conversionsFor(profile: ShotCameraLightProfile): ShotLightConversions {
  const enc = profile.lightEncoding
  const coneRule = enc.coneAngleUnit === 'radians'
    ? 'targetRadians = sourceDegrees × π/180; source half-angles remain 0 <= inner <= outer < 90 degrees ([0, π/2) radians)'
    : 'targetDegrees = sourceDegrees; source half-angles remain 0 <= inner <= outer < 90 degrees'
  return {
    sourceIntensityUnit: 'linear-multiplier',
    sourceColorSpace: 'sRGB authored bytes; linear-light evaluated RGB',
    targetConeAngleUnit: enc.coneAngleUnit,
    coneHalfAngleRule: coneRule,
    targetDistanceUnit: enc.distanceUnit,
    distanceRule: enc.distanceConversion,
    intensityTargetUnit: enc.intensity.targetUnit,
    intensityRule: enc.intensity.conversion,
    calibrationStatus: enc.intensity.calibrationStatus,
    rendererRelativeWarning:
      'Intensity is renderer-relative; candidate target units and scale factors are documented, never silently assumed calibrated. Host probes (D5–D7) must measure K before playback claims.',
  }
}

function convertConeAngle(degrees: number | null, unit: 'degrees' | 'radians'): number | null {
  if (degrees === null) return null
  return round6(unit === 'radians' ? degrees * DEG_TO_RAD : degrees)
}

function convertRange(metres: number | null, unit: 'metres' | 'centimetres'): number | null {
  if (metres === null) return null
  return round6(unit === 'centimetres' ? metres * 100 : metres)
}

const FEATURE_DESTINATION: Partial<Record<ShotCameraLightFeatureId, string>> = {
  'camera-cuts': SHOT_CAMERA_LIGHT_DESTINATIONS.cameraCuts,
  'camera-pose-animation': SHOT_CAMERA_LIGHT_DESTINATIONS.cameraCuts,
  'camera-lens-animation': SHOT_CAMERA_LIGHT_DESTINATIONS.cameraCuts,
  'orthographic-camera': SHOT_CAMERA_LIGHT_DESTINATIONS.cameraCuts,
  'camera-binding': SHOT_CAMERA_LIGHT_DESTINATIONS.cameraCuts,
  'dithered-lighting': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'grain-profile': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'glow-post-pass': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'ambient-light': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'directional-light': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'directional-camera-space': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'point-lights': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'spot-lights': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'area-lights': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  fog: SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere,
  'cinematic-tone': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'ordered-fog': SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere,
  'local-fog-volumes': SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere,
  'seeded-particles': SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere,
  'contact-ao': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'material-emissive-animation': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'material-opacity-animation': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
  'art-profile': SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
}

// ---------------------------------------------------------------------------
// Native reference sampling
// ---------------------------------------------------------------------------

interface NativeCameraReference {
  readonly eye: Vec3
  readonly rotation: Quaternion
  readonly target: Vec3
  readonly focus: number
  readonly projection: 'perspective' | 'orthographic'
  readonly fovDegrees: number | null
  readonly orthoHeight: number | null
  readonly shift: { readonly x: number; readonly y: number }
}

function nativeCameraAt(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  options: ReturnType<typeof documentClipCameraOptions>,
): NativeCameraReference | null {
  try {
    const shot = resolveShotCameraRig(document, clip, frame, options)
    return {
      eye: shot.pose.eye,
      rotation: shot.pose.rotation,
      target: shot.pose.target,
      focus: shot.pose.focus,
      projection: shot.pose.projection,
      fovDegrees: shot.pose.fovDegrees,
      orthoHeight: shot.pose.orthoHeight,
      shift: shot.pose.shift,
    }
  } catch {
    return null
  }
}

function materialRest(document: ProjectDocument, materialId: string): ExportedMaterialBehavior['rest'] {
  const emissiveValue = restPropertyValue(document, 'material', materialId, 'emissive', PROPERTY_LANE_REGISTRY)
  const strengthValue = restPropertyValue(document, 'material', materialId, 'emissiveStrength', PROPERTY_LANE_REGISTRY)
  const opacityValue = restPropertyValue(document, 'material', materialId, 'opacity', PROPERTY_LANE_REGISTRY)
  const tintValue = restPropertyValue(document, 'material', materialId, 'tint', PROPERTY_LANE_REGISTRY)
  return {
    emissive: isRgbTuple(emissiveValue) ? [...emissiveValue] : [0, 0, 0],
    emissiveStrength: typeof strengthValue === 'number' ? strengthValue : 1,
    opacity: typeof opacityValue === 'number' ? opacityValue : 1,
    tint: isRgbTuple(tintValue) ? [...tintValue] : [1, 1, 1],
  }
}

function sampledMaterial(
  document: ProjectDocument,
  materialId: string,
  overlay: SampledPropertyOverlay,
): ExportedMaterialBehavior['rest'] {
  const rest = materialRest(document, materialId)
  const emissive = overlayPropertyValue(overlay, 'material', materialId, 'emissive')
  const strength = overlayPropertyValue(overlay, 'material', materialId, 'emissiveStrength')
  const opacity = overlayPropertyValue(overlay, 'material', materialId, 'opacity')
  const tint = overlayPropertyValue(overlay, 'material', materialId, 'tint')
  return {
    emissive: isRgbTuple(emissive) ? [...emissive] : rest.emissive,
    emissiveStrength: typeof strength === 'number' ? strength : rest.emissiveStrength,
    opacity: typeof opacity === 'number' ? opacity : rest.opacity,
    tint: isRgbTuple(tint) ? [...tint] : rest.tint,
  }
}

// ---------------------------------------------------------------------------
// Parse-back validator (structural, units, targets, cones, -Z, native parity)
// ---------------------------------------------------------------------------

/**
 * Parse a JSON string or plain object emitted by {@link toShotCameraLightSidecar}
 * and validate units, cone half-angles, camera direction (-Z), target
 * references and sampled aim / FOV / emission parity against the native
 * reference. With no native reference supplied, structural/unit/cone checks
 * still run; `sections['sampled-comparison']` is reported as false rather than
 * claiming an unverified comparison passed.
 */
export function validateShotCameraLightExport(
  input: unknown,
  options: ShotCameraLightValidationOptions = {},
): ShotCameraLightValidation {
  const errors: string[] = []
  const warnings: string[] = []
  let data: unknown = input
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input)
    } catch (e) {
      return {
        ok: false,
        errors: [`invalid JSON: ${e instanceof Error ? e.message : String(e)}`],
        warnings: [],
        sections: {
          schema: false, targets: false, units: false, 'cone-angles': false,
          'camera-direction': false, 'sampled-comparison': false, 'native-only-lighting': false,
        },
        units: { positionMetres: false, targetUnitsDocumented: false, timeRateValid: false, cameraForwardMinusZ: false },
        coneAngles: { checked: 0, maxOuterDegrees: 0, valid: false },
        cameraDirection: { checked: 0, maxAimErrorDegrees: 0, maxFovErrorDegrees: 0, valid: false },
        targetReferences: { checked: 0, missingIds: [], valid: false },
        nativeOnlyLighting: { verbatim: false, coveredLines: 0, totalLines: 0, valid: false },
        measurements: {
          sampledFrames: 0, checkedCameras: 0, checkedLights: 0, checkedMaterials: 0,
          maxAimErrorDegrees: 0, maxFovErrorDegrees: 0, maxPositionErrorMeters: 0, maxFocusErrorMeters: 0, maxLightAimErrorDegrees: 0,
          maxEmissiveError: 0, maxOpacityError: 0,
        },
      }
    }
  }
  if (!isRecord(data)) {
    errors.push('sidecar must be a JSON object')
    return {
      ok: false, errors, warnings,
      sections: {
        schema: false, targets: false, units: false, 'cone-angles': false,
        'camera-direction': false, 'sampled-comparison': false, 'native-only-lighting': false,
      },
      units: { positionMetres: false, targetUnitsDocumented: false, timeRateValid: false, cameraForwardMinusZ: false },
      coneAngles: { checked: 0, maxOuterDegrees: 0, valid: false },
      cameraDirection: { checked: 0, maxAimErrorDegrees: 0, maxFovErrorDegrees: 0, valid: false },
      targetReferences: { checked: 0, missingIds: [], valid: false },
      nativeOnlyLighting: { verbatim: false, coveredLines: 0, totalLines: 0, valid: false },
      measurements: {
        sampledFrames: 0, checkedCameras: 0, checkedLights: 0, checkedMaterials: 0,
        maxAimErrorDegrees: 0, maxFovErrorDegrees: 0, maxPositionErrorMeters: 0, maxFocusErrorMeters: 0, maxLightAimErrorDegrees: 0,
        maxEmissiveError: 0, maxOpacityError: 0,
      },
    }
  }

  const sidecar = data as unknown as ShotCameraLightSidecarData
  const schemaOk =
    sidecar.schemaVersion === SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION &&
    sidecar.kind === SHOT_CAMERA_LIGHT_SIDECAR_KIND &&
    isRecord(sidecar.header) &&
    Array.isArray(sidecar.cameras) &&
    Array.isArray(sidecar.cuts) &&
    Array.isArray(sidecar.lights) &&
    Array.isArray(sidecar.materials) &&
    Array.isArray(sidecar.effects) &&
    Array.isArray(sidecar.nativeOnlyLighting) &&
    isRecord(sidecar.cameraSelection) && Array.isArray(sidecar.lens.keys)
  if (!schemaOk) errors.push('sidecar schema/kind/required lanes invalid')

  // --- Units and conventions ---
  const conv = sidecar.header?.conventions
  const units = conv?.units
  const conversions = sidecar.header?.conversions
  const positionMetres = units?.position === 'metres'
    && units?.focus === 'metres'
    && units?.range === 'metres'
    && units?.fov === 'degrees (vertical)'
    && units?.intensity === 'linear-multiplier (renderer-relative)'
  if (!positionMetres) errors.push('target units must record metres for position/focus/range and degrees for vertical FOV')
  const timeRateValid =
    isRecord(conv?.sourceFrameRate) && conv.sourceFrameRate.numerator === ANIMATION_FPS && conv.sourceFrameRate.denominator === 1 &&
    isRecord(conv?.outputFrameRate) &&
    Number.isSafeInteger(conv.outputFrameRate.numerator) && conv.outputFrameRate.numerator > 0 &&
    Number.isSafeInteger(conv.outputFrameRate.denominator) && conv.outputFrameRate.denominator > 0
  if (!timeRateValid) errors.push('source/output frame rates must be positive integer fractions with 24/1 source')
  const cameraForwardMinusZ =
    typeof conv?.cameraForward === 'string' && conv.cameraForward.includes('-Z')
  if (!cameraForwardMinusZ) errors.push('camera forward convention must declare local -Z')
  const targetUnitsDocumented =
    isRecord(conversions) &&
    (conversions.targetConeAngleUnit === 'degrees' || conversions.targetConeAngleUnit === 'radians') &&
    (conversions.targetDistanceUnit === 'metres' || conversions.targetDistanceUnit === 'centimetres') &&
    typeof conversions.coneHalfAngleRule === 'string' && conversions.coneHalfAngleRule.length > 0 &&
    typeof conversions.distanceRule === 'string' && conversions.distanceRule.length > 0 &&
    typeof conversions.intensityRule === 'string' && conversions.intensityRule.length > 0 &&
    (conversions.calibrationStatus === 'calibrated' || conversions.calibrationStatus === 'unverified')
  if (!targetUnitsDocumented) errors.push('cone/range/intensity target unit conversions must be documented explicitly')
  const unitsOk = positionMetres && targetUnitsDocumented && timeRateValid && cameraForwardMinusZ

  // --- Cone half-angles [0, 90) and range/unit conversion (all light kinds) ---
  let coneChecked = 0
  let maxOuterDegrees = 0
  let coneValid = true
  const coneUnit = conversions?.targetConeAngleUnit
  const expectedRangeScale = conversions?.targetDistanceUnit === 'centimetres' ? 100 : 1
  for (const light of sidecar.lights) {
    for (const key of light.keys) {
      const inner = key.innerConeAngleDegrees
      const outer = key.outerConeAngleDegrees
      if (inner !== null || outer !== null) {
        coneChecked += 1
        if (
          typeof inner !== 'number' || !Number.isFinite(inner) ||
          typeof outer !== 'number' || !Number.isFinite(outer) ||
          inner < 0 || outer < 0 || inner > outer || outer >= MAX_CONE_ANGLE_DEGREES
        ) {
          coneValid = false
          errors.push(`light "${light.sourceId}" cone half-angles violate [0,90) and inner<=outer at frame ${key.sourceFrame}`)
        } else {
          maxOuterDegrees = Math.max(maxOuterDegrees, outer)
        }
        const limit = coneUnit === 'radians' ? Math.PI / 2 : MAX_CONE_ANGLE_DEGREES
        const tInner = key.innerConeAngleTarget
        const tOuter = key.outerConeAngleTarget
        if (
          typeof tInner !== 'number' || !Number.isFinite(tInner) || tInner < 0 ||
          typeof tOuter !== 'number' || !Number.isFinite(tOuter) || tOuter >= limit - 1e-9 ||
          tInner > tOuter
        ) {
          coneValid = false
          errors.push(`light "${light.sourceId}" converted cone angles violate target ${coneUnit ?? 'unknown'} domain at frame ${key.sourceFrame}`)
        } else if (coneUnit === 'radians' && outer !== null && Math.abs(tOuter - outer * DEG_TO_RAD) > 1e-5) {
          coneValid = false
          errors.push(`light "${light.sourceId}" radian cone conversion mismatch at frame ${key.sourceFrame}`)
        }
      }
      // Point lights have no cone, but still carry a range that must convert.
      if (key.range !== null) {
        if (!(key.range > 0 && Number.isFinite(key.range))) {
          coneValid = false
          errors.push(`light "${light.sourceId}" range must be finite and positive at frame ${key.sourceFrame}`)
        }
        const expectedTarget = key.range * expectedRangeScale
        if (
          typeof key.rangeTarget !== 'number' || !Number.isFinite(key.rangeTarget) ||
          Math.abs(key.rangeTarget - expectedTarget) > 1e-4
        ) {
          coneValid = false
          errors.push(`light "${light.sourceId}" range conversion mismatch at frame ${key.sourceFrame}`)
        }
      }
    }
  }

  // --- Camera direction (-Z) + structural key validation ---
  let cameraChecked = 0
  let maxAimErrorDegrees = 0
  let maxFovErrorDegrees = 0
  let maxPositionErrorMeters = 0
  let maxFocusErrorMeters = 0
  let cameraDirectionValid = true
  const positionTolerance = options.emissionTolerance ?? DEFAULT_EMISSION_TOLERANCE
  const aimTolerance = options.aimToleranceDegrees ?? DEFAULT_AIM_TOLERANCE_DEGREES
  const fovTolerance = options.fovToleranceDegrees ?? DEFAULT_FOV_TOLERANCE_DEGREES
  const document = options.document
  const clip = options.clip
  const cameraOptions = document !== undefined && clip !== undefined
    ? documentClipCameraOptions(document, clip)
    : null
  const nativeByFrame = new Map<number, NativeCameraReference>()
  if (document !== undefined && clip !== undefined && cameraOptions !== null) {
    const frames = new Set<number>()
    for (const camera of sidecar.cameras) for (const key of camera.keys) frames.add(key.sourceFrame)
    for (const frame of frames) {
      const native = nativeCameraAt(document, clip, frame, cameraOptions)
      if (native !== null) nativeByFrame.set(frame, native)
    }
  }
  for (const camera of sidecar.cameras) {
    if (camera.projection !== 'perspective') {
      cameraDirectionValid = false
      errors.push(`camera node "${camera.runtimeName}" is not perspective`)
    }
    for (const key of camera.keys) {
      if (!isVec3(key.position) || !isQuaternion(key.rotation) || !isVec3(key.scale)) {
        cameraDirectionValid = false
        errors.push(`camera "${camera.runtimeName}" key at frame ${key.sourceFrame} has invalid TRS`)
        continue
      }
      const qLen = Math.hypot(key.rotation.x, key.rotation.y, key.rotation.z, key.rotation.w)
      if (Math.abs(qLen - 1) > UNIT_LENGTH_TOLERANCE) {
        cameraDirectionValid = false
        errors.push(`camera "${camera.runtimeName}" rotation is not a unit quaternion at frame ${key.sourceFrame}`)
      }
      if (!(key.scale.x > 0 && key.scale.y > 0 && key.scale.z > 0)) {
        cameraDirectionValid = false
        errors.push(`camera "${camera.runtimeName}" scale must be positive at frame ${key.sourceFrame}`)
      }
      const focus = camera.focusKeys.find((f) => f.sourceFrame === key.sourceFrame)
      if (focus === undefined || !(focus.focusMeters > 0) || !isVec3(focus.aimPoint) || !isVec3(focus.forward)) {
        cameraDirectionValid = false
        errors.push(`camera "${camera.runtimeName}" missing positive focus/aim at frame ${key.sourceFrame}`)
        continue
      }
      const forward = forwardOf(key.rotation)
      const aimDelta = {
        x: focus.aimPoint.x - key.position.x,
        y: focus.aimPoint.y - key.position.y,
        z: focus.aimPoint.z - key.position.z,
      }
      const internalAimError = angleDegrees(forward, aimDelta)
      if (internalAimError > aimTolerance) {
        cameraDirectionValid = false
        errors.push(`camera "${camera.runtimeName}" -Z forward disagrees with aimPoint by ${round6(internalAimError)}° at frame ${key.sourceFrame}`)
      }
      const internalFocusError = Math.abs(Math.hypot(aimDelta.x, aimDelta.y, aimDelta.z) - focus.focusMeters)
      if (internalFocusError > positionTolerance) {
        cameraDirectionValid = false
        errors.push(`camera "${camera.runtimeName}" focusMeters disagrees with aimPoint distance by ${round6(internalFocusError)} m at frame ${key.sourceFrame}`)
      }
      const lensKey = sidecar.lens.keys.find(
        (l) => l.sourceFrame === key.sourceFrame && l.cutId === camera.cutId,
      ) ?? camera.lensKeys.find((l) => l.sourceFrame === key.sourceFrame)
      if (lensKey === undefined || lensKey.projection !== 'perspective' ||
        lensKey.fovDegrees === null || !(lensKey.fovDegrees > 0 && lensKey.fovDegrees < 180)) {
        cameraDirectionValid = false
        errors.push(`camera "${camera.runtimeName}" missing valid perspective FOV at frame ${key.sourceFrame}`)
      }
      const native = nativeByFrame.get(key.sourceFrame)
      if (native !== undefined) {
        cameraChecked += 1
        const nativeForward = forwardOf(native.rotation)
        const nativeAim = {
          x: native.target.x - native.eye.x,
          y: native.target.y - native.eye.y,
          z: native.target.z - native.eye.z,
        }
        const nativeAimError = angleDegrees(nativeForward, nativeAim)
        const aimError = Math.max(internalAimError, nativeAimError, angleDegrees(forward, nativeForward))
        const fovError = lensKey?.fovDegrees !== undefined && lensKey.fovDegrees !== null && native.fovDegrees !== null
          ? Math.abs(lensKey.fovDegrees - native.fovDegrees)
          : 0
        const positionError = vecDistance(key.position, native.eye)
        const focusError = Math.abs(focus.focusMeters - native.focus)
        maxAimErrorDegrees = Math.max(maxAimErrorDegrees, aimError)
        maxFovErrorDegrees = Math.max(maxFovErrorDegrees, fovError)
        maxPositionErrorMeters = Math.max(maxPositionErrorMeters, positionError)
        maxFocusErrorMeters = Math.max(maxFocusErrorMeters, focusError, internalFocusError)
        if (aimError > aimTolerance) {
          cameraDirectionValid = false
          errors.push(`camera "${camera.runtimeName}" native aim error ${round6(aimError)}° exceeds ${aimTolerance}° at frame ${key.sourceFrame}`)
        }
        if (fovError > fovTolerance) {
          cameraDirectionValid = false
          errors.push(`camera "${camera.runtimeName}" native FOV error ${round6(fovError)}° exceeds ${fovTolerance}° at frame ${key.sourceFrame}`)
        }
        if (positionError > positionTolerance) {
          cameraDirectionValid = false
          errors.push(`camera "${camera.runtimeName}" native eye position error ${round6(positionError)} m exceeds ${positionTolerance} m at frame ${key.sourceFrame}`)
        }
        if (focusError > positionTolerance) {
          cameraDirectionValid = false
          errors.push(`camera "${camera.runtimeName}" native focus error ${round6(focusError)} m exceeds ${positionTolerance} m at frame ${key.sourceFrame}`)
        }
      }
    }
  }

  // --- Emission / opacity / light sampled comparison ---
  const emissionTolerance = options.emissionTolerance ?? DEFAULT_EMISSION_TOLERANCE
  let maxEmissiveError = 0
  let maxOpacityError = 0
  let maxLightAimErrorDegrees = 0
  let checkedLights = 0
  let checkedMaterials = 0
  let sampledFrames = 0
  let comparisonValid = document !== undefined && clip !== undefined
  if (!comparisonValid) {
    warnings.push('no native document+clip supplied; sampled comparison is unverified')
  } else {
    const propertyTracks = resolvePropertyTracks(document!, clip!)
    const overlayByFrame = new Map<number, SampledPropertyOverlay>()
    const sampleFrames = new Set<number>()
    for (const material of sidecar.materials) for (const key of material.keys) sampleFrames.add(key.sourceFrame)
    for (const light of sidecar.lights) for (const key of light.keys) sampleFrames.add(key.sourceFrame)
    sampledFrames = sampleFrames.size
    for (const frame of sampleFrames) {
      const overlay = samplePropertyTracks(propertyTracks, frame)
      overlayByFrame.set(frame, overlay)
      for (const material of sidecar.materials) {
        const key = material.keys.find((k) => k.sourceFrame === frame)
        if (key === undefined) continue
        const native = sampledMaterial(document!, material.sourceId, overlay)
        const emErr = Math.max(
          Math.abs(key.emissive[0] - native.emissive[0]),
          Math.abs(key.emissive[1] - native.emissive[1]),
          Math.abs(key.emissive[2] - native.emissive[2]),
          Math.abs(key.emissiveStrength - native.emissiveStrength),
          Math.abs(key.emission[0] - native.emissive[0] * native.emissiveStrength),
          Math.abs(key.emission[1] - native.emissive[1] * native.emissiveStrength),
          Math.abs(key.emission[2] - native.emissive[2] * native.emissiveStrength),
        )
        const opErr = Math.abs(key.opacity - native.opacity)
          + Math.max(
            Math.abs(key.tint[0] - native.tint[0]),
            Math.abs(key.tint[1] - native.tint[1]),
            Math.abs(key.tint[2] - native.tint[2]),
          )
        maxEmissiveError = Math.max(maxEmissiveError, emErr)
        maxOpacityError = Math.max(maxOpacityError, opErr)
        checkedMaterials += 1
        if (emErr > emissionTolerance || opErr > emissionTolerance) {
          comparisonValid = false
          errors.push(`material "${material.sourceId}" emission/opacity differs from native reference by (${round6(emErr)}, ${round6(opErr)}) at frame ${frame}`)
        }
      }
    }
    const typed = documentTypedLights(document!)
    const legacyPoints = document!.presentation?.pointLights ?? []
    const legacyDirectional = document!.presentation?.directional
    const hasTyped = typed.length > 0
    const lightRigByFrame = new Map<number, EvaluatedLightRig>()
    if (hasTyped) {
      for (const frame of sampleFrames) {
        lightRigByFrame.set(frame, evaluateClipLightRig(document!, clip!, frame, { registry: LIGHT_PROPERTY_REGISTRY }))
      }
    }
    for (const light of sidecar.lights) {
      for (const key of light.keys) {
        checkedLights += 1
        const forward = forwardOf(key.rotation)
        const unitLength = Math.hypot(key.rotation.x, key.rotation.y, key.rotation.z, key.rotation.w)
        if (Math.abs(unitLength - 1) > UNIT_LENGTH_TOLERANCE) {
          comparisonValid = false
          errors.push(`light "${light.sourceId}" rotation is not a unit quaternion at frame ${key.sourceFrame}`)
        }
        if (key.aiming && key.aimPoint !== null) {
          const aimError = angleDegrees(forward, {
            x: key.aimPoint.x - key.position.x,
            y: key.aimPoint.y - key.position.y,
            z: key.aimPoint.z - key.position.z,
          })
          maxLightAimErrorDegrees = Math.max(maxLightAimErrorDegrees, aimError)
          if (aimError > aimTolerance) {
            comparisonValid = false
            errors.push(`light "${light.sourceId}" world aim misses its aim target by ${round6(aimError)}° at frame ${key.sourceFrame}`)
          }
        }
        if (!isRgbTuple(key.colorSrgb) || !isRgbTuple(key.colorLinear)) {
          comparisonValid = false
          errors.push(`light "${light.sourceId}" missing sRGB/linear colour at frame ${key.sourceFrame}`)
          continue
        }
        let native: EvaluatedTypedLight | undefined
        if (light.sourceKind === 'typed' && hasTyped) {
          const rig = lightRigByFrame.get(key.sourceFrame)
          native = rig?.lights.find((entry) => entry.id === light.sourceId)
          if (native !== undefined) {
            if (native.worldPosition !== null && vecDistance(key.position, native.worldPosition) > emissionTolerance) {
              comparisonValid = false
              errors.push(`light "${light.sourceId}" world position differs from native parent-resolved socket at frame ${key.sourceFrame}`)
            }
            if (native.direction !== null) {
              const dirError = angleDegrees(forward, native.direction)
              maxLightAimErrorDegrees = Math.max(maxLightAimErrorDegrees, dirError)
              if (dirError > aimTolerance) {
                comparisonValid = false
                errors.push(`light "${light.sourceId}" world direction differs from native by ${round6(dirError)}° at frame ${key.sourceFrame}`)
              }
            }
            if (Math.abs(key.intensity - native.effectiveIntensity) > emissionTolerance) {
              comparisonValid = false
              errors.push(`light "${light.sourceId}" intensity differs from native at frame ${key.sourceFrame}`)
            }
            if (native.record.kind === 'spot') {
              const inner = native.record.innerAngleDegrees
              const outer = native.record.outerAngleDegrees
              if (key.innerConeAngleDegrees !== inner || key.outerConeAngleDegrees !== outer) {
                comparisonValid = false
                errors.push(`light "${light.sourceId}" cone half-angles differ from native at frame ${key.sourceFrame}`)
              }
            }
            if (native.worldPoseResolved && worldSpaceLightRecord(native) === null) {
              comparisonValid = false
              errors.push(`light "${light.sourceId}" world pose failed native rebase at frame ${key.sourceFrame}`)
            }
          } else {
            comparisonValid = false
            errors.push(`light "${light.sourceId}" not present in native light rig at frame ${key.sourceFrame}`)
          }
        } else if (light.sourceKind === 'legacy-presentation') {
          if (light.kind === 'point') {
            const authored = legacyPoints.find((p) => p.id === light.sourceId)
            if (authored === undefined || vecDistance(key.position, authored.position) > emissionTolerance ||
              Math.abs(key.intensity - authored.intensity) > emissionTolerance ||
              Math.abs((key.range ?? -1) - authored.range) > emissionTolerance) {
              comparisonValid = false
              errors.push(`legacy point light "${light.sourceId}" differs from presentation at frame ${key.sourceFrame}`)
            }
          } else if (light.kind === 'directional' && legacyDirectional !== undefined) {
            const dirError = angleDegrees(forward, legacyDirectional.direction)
            maxLightAimErrorDegrees = Math.max(maxLightAimErrorDegrees, dirError)
            if (dirError > aimTolerance || Math.abs(key.intensity - legacyDirectional.intensity) > emissionTolerance) {
              comparisonValid = false
              errors.push(`presentation directional light "${light.sourceId}" differs from native at frame ${key.sourceFrame}`)
            }
          } else if (legacyDirectional === undefined) {
            comparisonValid = false
            errors.push(`legacy presentation light "${light.sourceId}" is absent from source document`)
          }
        }
      }
    }
  }

  // --- Target references and native-only lighting ---
  const missingIds: string[] = []
  let checkedRefs = 0
  if (document !== undefined) {
    const nodeIds = new Set([...document.groups.map((g) => g.id), ...document.parts.map((p) => p.id)])
    const cameraIds = new Set((document.cameras ?? []).map((c) => c.id))
    const materialIds = new Set((document.materials ?? []).map((m) => m.id))
    const lightIds = new Set([
      ...documentTypedLights(document).map((l) => l.id),
      ...(document.presentation?.pointLights ?? []).map((l) => l.id),
    ])
    const check = (id: string, pool: ReadonlySet<string>, label: string) => {
      checkedRefs += 1
      if (!pool.has(id)) missingIds.push(`${label}:${id}`)
    }
    if (sidecar.header.source.fingerprint !== cinematicSourceFingerprint(document)) {
      errors.push('sidecar source fingerprint does not match pinned document')
    }
    for (const cut of sidecar.cuts) check(cut.cameraId, cameraIds, 'camera')
    for (const camera of sidecar.cameras) check(camera.cameraRecordId, cameraIds, 'camera')
    for (const camera of sidecar.orthographicCameras) check(camera.cameraRecordId, cameraIds, 'camera')
    for (const light of sidecar.lights) {
      if (light.sourceKind === 'typed') check(light.sourceId, lightIds, 'light')
      else if (light.kind === 'point') check(light.sourceId, lightIds, 'light')
      if (light.parentNodeId !== null) check(light.parentNodeId, nodeIds, 'node')
      if (light.aimTargetNodeId !== null) check(light.aimTargetNodeId, nodeIds, 'node')
    }
    for (const unsupported of sidecar.unsupportedLights) {
      checkedRefs += 1
      const valid = unsupported.sourceId === 'presentation:directional'
        ? document.presentation?.directional !== undefined
        : lightIds.has(unsupported.sourceId)
      if (!valid) missingIds.push(`unsupported-light:${unsupported.sourceId}`)
    }
    for (const material of sidecar.materials) check(material.sourceId, materialIds, 'material')
    for (const effect of sidecar.effects) {
      for (const id of effect.sourceIds) {
        if (id.startsWith('presentation:') || id.startsWith('typed:')) continue
        if (cameraIds.has(id) || materialIds.has(id) || lightIds.has(id) || nodeIds.has(id)) {
          checkedRefs += 1
        } else if (effect.feature === 'area-lights' || effect.feature === 'camera-cuts' ||
          effect.feature === 'camera-lens-animation' || effect.feature === 'texture-variant-keys' ||
          effect.feature === 'timeline-markers' || effect.feature === 'camera-pose-animation' ||
          effect.feature === 'rigid-trs-animation' || effect.feature === 'skeletal-animation' ||
          effect.feature === 'animation-library') {
          // Clip/effect identifiers defined outside the node/material/light pools.
          checkedRefs += 1
        } else {
          missingIds.push(`effect:${effect.feature}:${id}`)
        }
      }
    }
  }
  const targetsValid = missingIds.length === 0 && schemaOk
  if (missingIds.length > 0) errors.push(`unresolved target references: ${missingIds.join(', ')}`)

  const expectedLines = summarizeNativeOnlyLightingEffects(document ?? { presentation: undefined })
  const actualLines = sidecar.nativeOnlyLighting.map((entry) => entry.line)
  const verbatim = actualLines.length === expectedLines.length
    && actualLines.every((line, i) => line === expectedLines[i])
  let coveredLines = 0
  const featureSet = new Set(sidecar.effects.map((e) => e.feature))
  for (const entry of sidecar.nativeOnlyLighting) {
    if (entry.feature === 'art-profile' || featureSet.has(entry.feature)) coveredLines += 1
  }
  const nativeOnlyValid = verbatim && coveredLines === expectedLines.length
  if (!verbatim) errors.push('native-only lighting summary lines do not match summarizeNativeOnlyLightingEffects verbatim')
  if (coveredLines !== expectedLines.length) {
    errors.push(`native-only lighting lines lack emitted feature coverage (${coveredLines}/${expectedLines.length})`)
  }

  const sections: Readonly<Record<ShotCameraLightValidationSection, boolean>> = {
    schema: schemaOk,
    targets: targetsValid,
    units: unitsOk,
    'cone-angles': coneValid,
    'camera-direction': cameraChecked > 0 ? cameraDirectionValid : cameraDirectionValid && document === undefined,
    'sampled-comparison': comparisonValid,
    'native-only-lighting': nativeOnlyValid,
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    sections,
    units: { positionMetres, targetUnitsDocumented, timeRateValid, cameraForwardMinusZ },
    coneAngles: { checked: coneChecked, maxOuterDegrees: round6(maxOuterDegrees), valid: coneValid },
    cameraDirection: {
      checked: cameraChecked,
      maxAimErrorDegrees: round6(maxAimErrorDegrees),
      maxFovErrorDegrees: round6(maxFovErrorDegrees),
      valid: sections['camera-direction'],
    },
    targetReferences: { checked: checkedRefs, missingIds, valid: targetsValid },
    nativeOnlyLighting: {
      verbatim,
      coveredLines,
      totalLines: expectedLines.length,
      valid: nativeOnlyValid,
    },
    measurements: {
      sampledFrames,
      checkedCameras: cameraChecked,
      checkedLights,
      checkedMaterials,
      maxAimErrorDegrees: round6(maxAimErrorDegrees),
      maxFovErrorDegrees: round6(maxFovErrorDegrees),
      maxPositionErrorMeters: round6(maxPositionErrorMeters),
      maxFocusErrorMeters: round6(maxFocusErrorMeters),
      maxLightAimErrorDegrees: round6(maxLightAimErrorDegrees),
      maxEmissiveError: round6(maxEmissiveError),
      maxOpacityError: round6(maxOpacityError),
    },
  }
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

function nativeOnlyFeatureForLine(
  line: string,
  features: readonly ShotEffectEntry[],
): ShotCameraLightFeatureId {
  const exact = features.find((f) => f.lightingLimitation === line)
  if (exact !== undefined) return exact.feature
  if (line.startsWith('Cinematic tone response')) return 'cinematic-tone'
  if (line.startsWith('Ordered distance and height fog')) return 'fog'
  if (line.startsWith('Local fog banks')) return 'fog'
  if (line.startsWith('Seeded particle emitters')) return 'seeded-particles'
  if (line.startsWith('Contact shadows')) return 'contact-ao'
  if (line.startsWith('Art profile "')) return 'art-profile'
  return 'dithered-lighting'
}

function statusFromCapability(
  capability: CinematicFeatureResult | undefined,
  required: boolean,
): CinematicFeatureResult {
  if (capability === undefined || capability === 'omitted' || capability === 'error') {
    return required ? 'error' : 'omitted'
  }
  return capability
}

function featureStatus(
  feature: ShotCameraLightFeatureId,
  d1Features: CinematicDeliveryPlan['features'],
  profile: ShotCameraLightProfile,
  required: Set<ShotCameraLightFeatureId>,
): CinematicFeatureResult {
  const fromD1 = d1Features.find((f) => f.feature === feature)
  if (fromD1 !== undefined) return statusFromCapability(fromD1.result, required.has(feature))
  const extra = profile.extraEffects[feature]
  return statusFromCapability(extra, required.has(feature))
}

/**
 * Build the explicit D3 shot camera / light / material export plan. Pure and
 * read-only; returns portable JSON-safe data plus a parse-back validation
 * report measured against the native reference.
 */
export function planShotCameraLightExport(request: ShotCameraLightRequest): ShotCameraLightExportPlan {
  if (request === null || typeof request !== 'object' || request.document === undefined) {
    throw new TypeError('planShotCameraLightExport requires { document }')
  }
  const { document } = request
  const profile = resolveProfile(request.profile)
  const d1Profile = profile.d1
  const issues: CinematicPlanIssue[] = []
  const losses: CinematicPlanLoss[] = []
  const issue = (code: string, severity: 'error' | 'warning', message: string, extra: Partial<CinematicPlanIssue> = {}) => {
    issues.push({ code, severity, message, ...extra })
  }

  const fingerprint = cinematicSourceFingerprint(document)
  const pinned = request.sourceFingerprint ?? null
  if (pinned !== null && pinned !== fingerprint) {
    issue('source-fingerprint-mismatch', 'error',
      `pinned source fingerprint ${pinned} does not match current source ${fingerprint}; replan against the pinned source`)
  }

  const srcRate: CinematicFrameRate = { numerator: ANIMATION_FPS, denominator: 1 }
  const outRate = request.outputFrameRate ?? d1Profile.outputFrameRate ?? srcRate
  const rateValid = Number.isSafeInteger(outRate.numerator) && outRate.numerator > 0
    && Number.isSafeInteger(outRate.denominator) && outRate.denominator > 0
  if (!rateValid) issue('invalid-frame-rate', 'error', `output frame rate must be positive integers, got ${outRate.numerator}/${outRate.denominator}`)
  const safeRate: CinematicFrameRate = rateValid ? outRate : srcRate

  const d1 = planCinematicDelivery({
    document,
    profile: d1Profile,
    sequence: request.sequence,
    outputFrameRate: safeRate,
    sourceFingerprint: pinned ?? undefined,
    adapterVersion: request.adapterVersion,
    exporterVersion: request.exporterVersion,
  })
  for (const d1Issue of d1.issues) {
    if (d1Issue.severity === 'error') issue(`d1-${d1Issue.code}`, 'error', d1Issue.message, d1Issue)
  }
  const clipId = d1.sequence?.clipId
  const clip = clipId === undefined ? undefined : document.clips.find((c) => c.id === clipId)
  if (d1.sequence === null || clip === undefined) {
    issue('sequence-required', 'error', 'D3 shot camera/light export requires a resolved named sequence')
  }
  const sequence = d1.sequence

  const bake = request.bake ?? (clip !== undefined
    ? planRuntimeSequenceBake({
        document,
        sequence: { clipId: clip.id },
        profile: d1Profile,
        outputFrameRate: safeRate,
        sourceFingerprint: pinned ?? undefined,
        adapterVersion: request.adapterVersion,
        exporterVersion: request.exporterVersion,
      })
    : null)
  if (bake !== null) {
    if (bake.evidence.sourceFingerprint !== d1.evidence.sourceFingerprint) {
      issue('d2-fingerprint-mismatch', 'error',
        `D2 bake source ${bake.evidence.sourceFingerprint} disagrees with D1 source ${d1.evidence.sourceFingerprint}`)
    }
    if (bake.header.conventions.outputFrameRate.numerator !== safeRate.numerator || bake.header.conventions.outputFrameRate.denominator !== safeRate.denominator) {
      issue('d2-rate-mismatch', 'error', 'D2 bake output frame rate disagrees with the requested rate')
    }
    if (clip !== undefined && bake.sequence?.clipId !== clip.id) {
      issue('d2-sequence-mismatch', 'error', `D2 bake sequence "${bake.sequence?.clipId ?? 'none'}" disagrees with "${clip.id}"`)
    }
    if (!bake.ok) {
      for (const bakeIssue of bake.issues.filter((i) => i.severity === 'error')) {
        issue(`d2-${bakeIssue.code}`, 'error', bakeIssue.message, bakeIssue)
      }
    }
  }
  const bakedClip: RuntimeBakeClip | undefined = bake?.clips.find((c) => c.clipId === clipId)
  if (clip !== undefined && bakedClip === undefined) {
    issue('d2-clip-missing', 'error', `D2 bake has no clip for sequence "${clip.id}"`)
  }

  const conversions = conversionsFor(profile)
  const cameraOptions = clip !== undefined ? documentClipCameraOptions(document, clip) : null
  const sampleFrames = request.sampleFrames !== undefined
    ? [...new Set(request.sampleFrames)].sort((a, b) => a - b)
    : bakedClip !== undefined ? [...bakedClip.sampleFrames] : []
  const frameTime = (frame: number): { sourceFrame: number; outputFrame: number; sourceSeconds: number; outputSeconds: number } => {
    const t = timeForOutputFrame(frame, srcRate, safeRate)
    return { sourceFrame: frame, ...t }
  }

  // ---- Cut spans + explicit camera selection lane (from D2 cuts & D1 IDs) ----
  const d1CutById = new Map(d1.cuts.map((cut) => [cut.cutId, cut] as const))
  const cuts: ShotCutSpan[] = (bake?.cuts ?? []).map((span) => {
    const matching = d1.cuts.find(
      (cut) => cut.time.sourceFrame === span.sourceFrame && cut.cameraId === span.cameraId,
    )
    const d1CutId = matching?.cutId ?? span.cutId
    const d1Cut = d1CutById.get(d1CutId)
    const cameraRecord = (document.cameras ?? []).find((c) => c.id === span.cameraId)
    return {
      ...span,
      cutId: d1CutId,
      time: d1Cut?.time ?? span.time,
      d1CutId,
      runtimeName: `Camera:${span.cameraId}:${span.cutId}`,
      projection: cameraRecord === undefined ? 'perspective' : cameraProjectionFor(cameraRecord),
    }
  }).sort((a, b) => a.sourceFrame - b.sourceFrame || byString(a.cutId, b.cutId))
  const cutById = new Map(cuts.map((c) => [c.cutId, c] as const))
  const cutByFrame = new Map(cuts.map((c) => [c.sourceFrame, c] as const))

  const cameraSelection: ShotCameraSelectionLane = {
    placement: profile.channels.cameraSelection,
    basis: 'explicit-cut-spans',
    clipId: clipId ?? '',
    cutIds: cuts.map((c) => c.cutId),
    spans: cuts,
    note: profile.channels.cameraSelection === 'sidecar'
      ? 'Target lacks a camera-selection channel: cut spans are carried as a separate sidecar lane; engine sequencer binding is adapter work (D5–D7).'
      : 'Camera selection is split from pose tracks as explicit cut-activation keys; adapters bind them to the target timeline channel.',
  }

  const lensKeys: readonly RuntimeBakeLensKey[] = bakedClip?.lensKeys ?? []
  const lens: ShotLensLane = {
    placement: profile.channels.lens,
    basis: 'per-cut-lens-keys',
    keys: [...lensKeys].sort((a, b) => a.sourceFrame - b.sourceFrame || byString(a.cutId, b.cutId) || byString(a.cameraId, b.cameraId)),
    note: profile.channels.lens === 'sidecar'
      ? 'Target lacks an animated lens channel: FOV/orthoHeight/shift are carried separately from camera TRS tracks.'
      : 'Lens keys are expressed as a separate channel lane, never folded into the camera TRS track.',
  }

  // ---- Perspective camera nodes + orthographic sidecar (from D2 cameraTracks) ----
  const cameras: ExportedCameraNode[] = []
  const orthographicCameras: ExportedOrthographicCamera[] = []
  const cameraRecordById = new Map((document.cameras ?? []).map((c) => [c.id, c] as const))
  for (const track of bakedClip?.cameraTracks ?? []) {
    const trackCutIds = new Set<string>()
    for (const key of track.keys) {
      const lensKey = lensKeys.find((l) => l.sourceFrame === key.sourceFrame && l.cameraId === track.sourceId)
      if (lensKey !== undefined && lensKey.cutId !== '') trackCutIds.add(lensKey.cutId)
      const span = cutByFrame.get(key.sourceFrame)
      if (span !== undefined) trackCutIds.add(span.cutId)
    }
    const cutId = [...trackCutIds].sort(byString)[0] ?? ''
    const cut = cutById.get(cutId)
    const cameraRecordId = cut?.cameraId ?? track.sourceId
    const savedCamera = cameraRecordById.get(cameraRecordId)
    const trackLensKeys = lensKeys.filter(
      (l) => l.sourceFrame >= (track.keys[0]?.sourceFrame ?? 0) &&
        l.sourceFrame <= (track.keys[track.keys.length - 1]?.sourceFrame ?? Infinity) &&
        (l.cameraId === cameraRecordId || (cutId !== '' && l.cutId === cutId)),
    )
    const projection = trackLensKeys.some((l) => l.projection === 'orthographic')
      ? 'orthographic'
      : 'perspective'
    const focusKeys: ExportedFocusKey[] = []
    for (const key of track.keys) {
      const native = cameraOptions !== null && clip !== undefined
        ? nativeCameraAt(document, clip, key.sourceFrame, cameraOptions)
        : null
      const forward = forwardOf(key.rotation)
      const focusMeters = native !== null && Math.abs(native.focus) > 0 ? native.focus : 1
      focusKeys.push({
        ...frameTime(key.sourceFrame),
        focusMeters: round6(focusMeters),
        forward,
        aimPoint: {
          x: round6(key.position.x + forward.x * focusMeters),
          y: round6(key.position.y + forward.y * focusMeters),
          z: round6(key.position.z + forward.z * focusMeters),
        },
      })
    }
    const binding: ExportedCameraBinding = {
      cameraRecordId,
      savedCameraBinding: savedCamera?.binding ?? null,
      rigId: cut?.rigId ?? null,
      shotId: cut?.shotId ?? savedCamera?.id ?? null,
      worldAimPreserved: true,
    }
    if (projection === 'perspective') {
      cameras.push({
        sourceId: savedCamera?.id ?? track.sourceId,
        runtimeName: track.runtimeName,
        exportPath: `cameras/${cameraRecordId}`,
        clipId: clipId ?? '',
        cutId,
        cameraRecordId,
        projection: 'perspective',
        keys: track.keys,
        focusKeys,
        lensKeys: trackLensKeys,
        binding,
      })
    } else {
      orthographicCameras.push({
        sourceId: savedCamera?.id ?? track.sourceId,
        runtimeName: track.runtimeName,
        exportPath: `cameras/${cameraRecordId}`,
        clipId: clipId ?? '',
        cutId,
        cameraRecordId,
        projection: 'orthographic',
        keys: track.keys,
        lensKeys: trackLensKeys,
        near: savedCamera?.near ?? null,
        far: savedCamera?.far ?? null,
        notConvertedToPerspective: true,
      })
    }
  }
  cameras.sort((a, b) => byString(a.runtimeName, b.runtimeName) || a.keys[0]!.sourceFrame - b.keys[0]!.sourceFrame)
  orthographicCameras.sort((a, b) => byString(a.runtimeName, b.runtimeName))

  // ---- Punctual light nodes through the native light evaluator ----
  const lights: ExportedLightNode[] = []
  const unsupportedLights: UnsupportedLightRecord[] = []
  const typedLights = documentTypedLights(document)
  const legacyPoints = document.presentation?.pointLights ?? []
  const legacyDirectional = document.presentation?.directional
  const lightFeatureFor = (kind: TypedLightKind): CinematicFeatureId =>
    kind === 'point' ? 'point-lights'
      : kind === 'spot' ? 'spot-lights'
        : kind === 'rectangular' ? 'area-lights' : 'directional-light'
  const requiredSet = new Set<ShotCameraLightFeatureId>([
    ...(request.requiredFeatures ?? []),
    ...(d1.features.filter((f) => f.required).map((f) => f.feature) as ShotCameraLightFeatureId[]),
  ])

  const pointStatus = featureStatus('point-lights', d1.features, profile, requiredSet)
  const spotStatus = featureStatus('spot-lights', d1.features, profile, requiredSet)
  const dirStatus = featureStatus('directional-light', d1.features, profile, requiredSet)
  const areaStatus = featureStatus('area-lights', d1.features, profile, requiredSet)
  const punctualEmit = profile.lightEncoding.punctual !== 'omitted'

  const evaluatedByFrame = new Map<number, EvaluatedLightRig>()
  for (const typed of typedLights) {
    const status = typed.kind === 'rectangular' ? areaStatus
      : typed.kind === 'spot' ? spotStatus
        : typed.kind === 'directional' ? dirStatus : pointStatus
    if (typed.kind === 'rectangular' || status === 'error' || status === 'omitted' || !punctualEmit) {
      if (typed.enabled === false && status !== 'error') continue
      unsupportedLights.push({
        sourceId: typed.id,
        kind: typed.kind,
        status,
        reason: typed.kind === 'rectangular'
          ? (status === 'sidecar' || status === 'exact' || status === 'baked'
              ? 'Area-light adapter required; rectangular emitter preserved as area data, never reduced to a point.'
              : 'Native rectangular area emitter cannot silently become one point light; unsupported by this profile.')
          : `Profile "${profile.d1.profileId}" does not emit "${typed.kind}" lights; source preserved as a visible loss.`,
        ...(typed.kind === 'rectangular'
          ? { width: typed.width, height: typed.height, range: typed.range }
          : typed.kind === 'directional' ? {} : { range: typed.range }),
        downgradedToPoint: false,
      })
      if (status === 'error') {
        issue('required-light-unsupported', 'error',
          `required ${typed.kind} light "${typed.id}" is unsupported by profile "${profile.d1.profileId}"`,
          { nodeId: typed.id, feature: lightFeatureFor(typed.kind) })
      } else {
        losses.push({
          kind: 'feature-omitted',
          feature: lightFeatureFor(typed.kind),
          message: `light "${typed.id}" (${typed.kind}) was ${status}; no silent point fallback`,
        })
      }
      continue
    }
    if (typed.enabled === false) continue
    const keys: ExportedLightKey[] = []
    for (const frame of sampleFrames) {
      let rig = evaluatedByFrame.get(frame)
      if (rig === undefined) {
        rig = clip !== undefined
          ? evaluateClipLightRig(document, clip, frame, { registry: LIGHT_PROPERTY_REGISTRY })
          : evaluateLightRig(document, { frame })
        evaluatedByFrame.set(frame, rig)
      }
      const evaluated = rig.lights.find((entry) => entry.id === typed.id)
      if (evaluated === undefined) {
        issue('light-evaluation-missing', 'error', `typed light "${typed.id}" missing from native evaluation at frame ${frame}`, { nodeId: typed.id })
        continue
      }
      if (evaluated.worldPosition === null || evaluated.worldRotation === null || evaluated.direction === null) {
        issue('light-parent-unresolved', 'error', `typed light "${typed.id}" has unresolved/singular parent at frame ${frame}`, { nodeId: typed.id })
        continue
      }
      const effective = evaluated.record
      const range = effective.kind === 'directional' ? null : effective.range
      const inner = effective.kind === 'spot' ? effective.innerAngleDegrees : null
      const outer = effective.kind === 'spot' ? effective.outerAngleDegrees : null
      const diagnostics = rig.diagnostics.filter((d) => d.lightId === typed.id)
      keys.push({
        ...frameTime(frame),
        position: cloneVec3(evaluated.worldPosition),
        rotation: { ...evaluated.worldRotation },
        forward: cloneVec3(evaluated.direction),
        aimPoint: evaluated.aimPoint === null ? null : cloneVec3(evaluated.aimPoint),
        aiming: evaluated.aiming,
        intensity: round6(evaluated.effectiveIntensity),
        range: range === null ? null : round6(range),
        rangeTarget: convertRange(range, profile.lightEncoding.distanceUnit),
        colorSrgb: [...effective.color] as [number, number, number],
        colorLinear: [...evaluated.colorLinear] as [number, number, number],
        innerConeAngleDegrees: inner,
        outerConeAngleDegrees: outer,
        innerConeAngleTarget: convertConeAngle(inner, profile.lightEncoding.coneAngleUnit),
        outerConeAngleTarget: convertConeAngle(outer, profile.lightEncoding.coneAngleUnit),
        enabled: evaluated.effectiveEnabled,
        diagnostics,
      })
    }
    lights.push({
      sourceId: typed.id,
      sourceKind: 'typed',
      kind: typed.kind,
      ...(typed.name === undefined ? {} : { name: typed.name }),
      status,
      parentNodeId: typed.parentNodeId,
      aimTargetNodeId: typed.aimTargetNodeId ?? null,
      worldAimPreserved: true,
      rotationDerived: false,
      keys,
      conversion: conversions,
    })
  }

  // Legacy presentation emitters follow the same emit-or-explicitly-record rule.
  const legacyPointStatus: CinematicFeatureResult = !punctualEmit
    ? (requiredSet.has('point-lights') ? 'error' : 'omitted')
    : pointStatus
  const legacyDirStatus: CinematicFeatureResult = !punctualEmit
    ? (requiredSet.has('directional-light') ? 'error' : 'omitted')
    : dirStatus
  const emitLegacyPoints = punctualEmit && legacyPointStatus !== 'error' && legacyPointStatus !== 'omitted'
  const emitLegacyDirectional = punctualEmit && legacyDirStatus !== 'error' && legacyDirStatus !== 'omitted'

  for (const legacy of legacyPoints) {
    if (emitLegacyPoints) {
      lights.push({
        sourceId: legacy.id,
        sourceKind: 'legacy-presentation',
        kind: 'point',
        status: legacyPointStatus,
        parentNodeId: null,
        aimTargetNodeId: null,
        worldAimPreserved: true,
        rotationDerived: false,
        keys: sampleFrames.map((frame) => ({
          ...frameTime(frame),
          position: cloneVec3(legacy.position),
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          forward: { x: 0, y: 0, z: -1 },
          aimPoint: null,
          aiming: false,
          intensity: round6(legacy.intensity),
          range: round6(legacy.range),
          rangeTarget: convertRange(legacy.range, profile.lightEncoding.distanceUnit),
          colorSrgb: [...legacy.color] as [number, number, number],
          colorLinear: [0, 0, 0], // legacy presentation colour is sRGB; no native linear-light evaluation exists
          innerConeAngleDegrees: null,
          outerConeAngleDegrees: null,
          innerConeAngleTarget: null,
          outerConeAngleTarget: null,
          enabled: true,
          diagnostics: [],
        })),
        conversion: conversions,
      })
    } else {
      unsupportedLights.push({
        sourceId: legacy.id,
        kind: 'point',
        status: legacyPointStatus,
        reason: `Legacy presentation point light "${legacy.id}" is not emitted by profile "${profile.d1.profileId}"; source preserved as a visible loss.`,
        range: legacy.range,
        downgradedToPoint: false,
      })
      if (legacyPointStatus === 'error') {
        issue('required-light-unsupported', 'error',
          `required legacy point light "${legacy.id}" is unsupported by profile "${profile.d1.profileId}"`,
          { nodeId: legacy.id, feature: 'point-lights' })
      } else {
        losses.push({
          kind: 'feature-omitted',
          feature: 'point-lights',
          message: `legacy presentation point light "${legacy.id}" was omitted; no silent point fallback`,
        })
      }
    }
  }
  if (legacyDirectional !== undefined) {
    if (emitLegacyDirectional) {
      const rotation = quaternionForForward(legacyDirectional.direction)
      lights.push({
        sourceId: 'presentation:directional',
        sourceKind: 'legacy-presentation',
        kind: 'directional',
        status: legacyDirStatus,
        parentNodeId: null,
        aimTargetNodeId: null,
        worldAimPreserved: true,
        rotationDerived: true,
        keys: sampleFrames.map((frame) => ({
          ...frameTime(frame),
          position: { x: 0, y: 0, z: 0 },
          rotation,
          forward: normalizeVec3(legacyDirectional.direction),
          aimPoint: null,
          aiming: false,
          intensity: round6(legacyDirectional.intensity),
          range: null,
          rangeTarget: null,
          colorSrgb: [...legacyDirectional.color] as [number, number, number],
          colorLinear: [0, 0, 0],
          innerConeAngleDegrees: null,
          outerConeAngleDegrees: null,
          innerConeAngleTarget: null,
          outerConeAngleTarget: null,
          enabled: true,
          diagnostics: [],
        })),
        conversion: conversions,
      })
    } else {
      unsupportedLights.push({
        sourceId: 'presentation:directional',
        kind: 'directional',
        status: legacyDirStatus,
        reason: `Presentation directional light is not emitted by profile "${profile.d1.profileId}"; source preserved as a visible loss.`,
        downgradedToPoint: false,
      })
      if (legacyDirStatus === 'error') {
        issue('required-light-unsupported', 'error',
          `required presentation directional light is unsupported by profile "${profile.d1.profileId}"`,
          { nodeId: 'presentation:directional', feature: 'directional-light' })
      } else {
        losses.push({
          kind: 'feature-omitted',
          feature: 'directional-light',
          message: 'presentation directional light was omitted; no silent directional fallback',
        })
      }
    }
  }
  lights.sort((a, b) => byString(a.sourceId, b.sourceId))
  unsupportedLights.sort((a, b) => byString(a.sourceId, b.sourceId))

  // ---- Animated material emissive / opacity / tint (native property lanes) ----
  const materials: ExportedMaterialBehavior[] = []
  const materialLaneIds = new Map<string, Set<string>>()
  const laneKeys = new Set(['emissive', 'emissiveStrength', 'opacity', 'tint'])
  if (clip !== undefined) {
    for (const lane of [...(clip.propertyTracks ?? []), ...(clip.layers ?? []).flatMap((l) => l.propertyTracks ?? [])]) {
      if (lane.targetKind !== 'material' || !laneKeys.has(lane.property)) continue
      const set = materialLaneIds.get(lane.targetId) ?? new Set<string>()
      set.add(lane.property)
      materialLaneIds.set(lane.targetId, set)
    }
  }
  const materialIds = [...new Set([
    ...materialLaneIds.keys(),
    ...(document.materials ?? []).filter((m) => {
      const rest = materialRest(document, m.id)
      return rest.emissive.some((c) => c > 0) || rest.opacity < 1
    }).map((m) => m.id),
  ])].sort(byString)
  const propertyTracks = clip !== undefined ? resolvePropertyTracks(document, clip) : []
  for (const materialId of materialIds) {
    const authored = (document.materials ?? []).find((m) => m.id === materialId)
    const rest = materialRest(document, materialId)
    const keys = sampleFrames.map((frame) => {
      const overlay = samplePropertyTracks(propertyTracks, frame)
      const sampled = sampledMaterial(document, materialId, overlay)
      const emission: readonly [number, number, number] = [
        round6(sampled.emissive[0] * sampled.emissiveStrength),
        round6(sampled.emissive[1] * sampled.emissiveStrength),
        round6(sampled.emissive[2] * sampled.emissiveStrength),
      ]
      return {
        ...frameTime(frame),
        emissive: [...sampled.emissive] as [number, number, number],
        emissiveStrength: round6(sampled.emissiveStrength),
        opacity: round6(sampled.opacity),
        tint: [...sampled.tint] as [number, number, number],
        emission,
      }
    })
    materials.push({
      sourceId: materialId,
      name: authored?.name ?? materialId,
      colorSpace: 'linear-rgb',
      blending: keys.some((k) => k.opacity < 1) || rest.opacity < 1 ? 'alpha-blend' : 'opaque',
      laneProperties: [...(materialLaneIds.get(materialId) ?? [])].sort(byString),
      rest,
      keys,
      fogOrdering: profile.d1.capabilities.fog === 'sidecar'
        ? 'Surface shading → emissive response → ordered fog / local fog sidecar → glow/display post pass.'
        : 'Surface shading → emissive response → native-only ordered fog (omitted) → glow/display post pass.',
      glowResponse: profile.d1.capabilities['glow-post-pass'] === 'sidecar'
        ? 'Native glow post pass carried as sidecar; attenuate emission before bloom extraction per target renderer.'
        : 'Native glow post pass is not exported; emitted emissive is raw linear response without bloom.',
    })
  }

  // ---- Explicit effect ledger (never silent loss) ----
  const presentation = document.presentation
  const extraPresence = new Map<ShotCameraLightFeatureId, readonly string[]>()
  const addExtra = (feature: ShotCameraLightFeatureId, ids: Iterable<string>) => {
    const set = new Set(extraPresence.get(feature) ?? [])
    for (const id of ids) set.add(id)
    extraPresence.set(feature, [...set].sort(byString))
  }
  if (presentation?.cinematicTone !== undefined && presentation.cinematicTone.enabled !== false) {
    addExtra('cinematic-tone', ['presentation:cinematicTone'])
  }
  const fogSourceIds: string[] = []
  if (presentation?.orderedFog !== undefined && presentation.orderedFog.enabled !== false) {
    fogSourceIds.push('presentation:orderedFog')
  }
  if (presentation?.localFogVolumes !== undefined && presentation.localFogVolumes.enabled !== false) {
    fogSourceIds.push('presentation:localFogVolumes')
  }
  if (fogSourceIds.length > 0) addExtra('fog', fogSourceIds)
  if (presentation?.seededParticles !== undefined && presentation.seededParticles.enabled !== false) {
    addExtra('seeded-particles', ['presentation:seededParticles'])
  }
  if (presentation?.contactAO !== undefined && presentation.contactAO.enabled !== false) {
    addExtra('contact-ao', ['presentation:contactAO'])
  }
  if (materials.some((m) => m.laneProperties.includes('emissive') || m.laneProperties.includes('emissiveStrength'))) {
    addExtra('material-emissive-animation', materials.map((m) => m.sourceId))
  }
  if (materials.some((m) => m.laneProperties.includes('opacity'))) {
    addExtra('material-opacity-animation', materials.map((m) => m.sourceId))
  }
  const nativeLines = summarizeNativeOnlyLightingEffects(document)
  if (nativeLines.some((line) => line.startsWith('Art profile "'))) {
    addExtra('art-profile', ['presentation:artProfile'])
  }

  const d1FeatureSet = new Set(d1.features.map((f) => f.feature))
  const asD1Feature = (feature: ShotCameraLightFeatureId): CinematicFeatureId | undefined =>
    d1FeatureSet.has(feature as CinematicFeatureId) ? feature as CinematicFeatureId : undefined

  const effects: ShotEffectEntry[] = []
  for (const d1Feature of d1.features) {
    const feature: CinematicFeatureId = d1Feature.feature
    const status: CinematicFeatureResult = statusFromCapability(d1Feature.result, requiredSet.has(feature))
    const emitted = status === 'exact' || status === 'baked' || status === 'sidecar'
    const sourceIds = [...new Set([...d1Feature.sourceIds, ...(extraPresence.get(feature) ?? [])])].sort(byString)
    effects.push({
      feature,
      required: requiredSet.has(feature),
      status,
      sourceIds,
      reason: d1Feature.reason,
      reconstruction: d1Feature.reconstruction,
      sidecarDestination: emitted ? FEATURE_DESTINATION[feature] ?? SHOT_CAMERA_LIGHT_SIDECAR_DESTINATION : null,
      emitted,
      ...(d1Feature.lightingLimitation === undefined ? {} : { lightingLimitation: d1Feature.lightingLimitation }),
    })
    if (status === 'error') {
      issue('required-feature-unsupported', 'error',
        `required feature "${feature}" is unsupported by profile "${profile.d1.profileId}"; delivery blocked before writes`,
        { feature })
      losses.push({ kind: 'feature-error', feature, message: d1Feature.reason })
    } else if (status === 'omitted') {
      losses.push({ kind: 'feature-omitted', feature, message: d1Feature.reason })
    }
  }
  for (const [feature, sourceIds] of [...extraPresence.entries()].sort(([a], [b]) => byString(a, b))) {
    if (effects.some((e) => e.feature === feature)) continue
    const status = featureStatus(feature, d1.features, profile, requiredSet)
    const emitted = status === 'exact' || status === 'baked' || status === 'sidecar'
    const reconstruction = feature === 'cinematic-tone'
      ? 'Shader reconstruction sidecar: black point, shadow floor, exposure, shoulder, ordered bands and cell anchoring.'
      : feature === 'local-fog-volumes'
        ? 'Local fog volume sidecar: depth-clipped density volumes, ordered coverage and lamp-cone scattering.'
        : feature === 'seeded-particles'
          ? 'Deterministic particle pool sidecar: emitter ids, seeded spawn and haze/exhaust parameters.'
          : feature === 'contact-ao'
            ? 'Contact shadows / AO shader reconstruction sidecar from the authored presentation record.'
            : feature === 'material-emissive-animation'
              ? 'Sampled linear emissive × emissiveStrength keys with glow-response notes.'
              : feature === 'material-opacity-animation'
                ? 'Sampled opacity keys with documented blending mode.'
                : 'Authored profile sidecar: presentation records required to reproduce the named art preset.'
    const limitation = nativeLines.find((line) => nativeOnlyFeatureForLine(line, []) === feature)
    effects.push({
      feature,
      required: requiredSet.has(feature),
      status,
      sourceIds,
      reason: `Feature "${feature}" is ${status} under profile "${profile.d1.profileId}"${status === 'omitted' ? ' (visible loss)' : ''}.`,
      reconstruction,
      sidecarDestination: emitted ? FEATURE_DESTINATION[feature] ?? SHOT_CAMERA_LIGHT_SIDECAR_DESTINATION : null,
      emitted,
      ...(limitation === undefined ? {} : { lightingLimitation: limitation }),
    })
    const d1Feature = asD1Feature(feature)
    if (status === 'error') {
      issue('required-feature-unsupported', 'error',
        `required feature "${feature}" is unsupported by profile "${profile.d1.profileId}"; delivery blocked before writes`,
        { ...(d1Feature === undefined ? {} : { feature: d1Feature }) })
      losses.push({ kind: 'feature-error', feature: d1Feature, message: `required feature "${feature}" unsupported` })
    } else if (status === 'omitted') {
      losses.push({ kind: 'feature-omitted', feature: d1Feature, message: `feature "${feature}" omitted (visible loss)` })
    }
  }
  effects.sort((a, b) => byString(a.feature, b.feature))

  // ---- Atmosphere / post-pass sidecar data (only for status === 'sidecar') ----
  const atmosphere: ShotAtmosphereSidecar[] = []
  const pushAtmosphere = (
    feature: ShotCameraLightFeatureId,
    sourceId: string,
    authored: unknown,
    statusFeature: ShotCameraLightFeatureId = feature,
  ) => {
    const entry = effects.find((e) => e.feature === statusFeature)
    if (entry === undefined || entry.status !== 'sidecar') return
    atmosphere.push({
      feature,
      sourceId,
      destination: FEATURE_DESTINATION[feature] ?? SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere,
      status: 'sidecar',
      authored: structuredClone(authored),
      reconstruction: entry.reconstruction,
    })
  }
  if (presentation?.ditheredLighting === true) pushAtmosphere('dithered-lighting', 'presentation:ditheredLighting', { ditheredLighting: true })
  if (presentation?.grain !== undefined) pushAtmosphere('grain-profile', 'presentation:grain', presentation.grain)
  if (presentation?.glow === true) pushAtmosphere('glow-post-pass', 'presentation:glow', { glow: true })
  if (presentation?.cinematicTone !== undefined) pushAtmosphere('cinematic-tone', 'presentation:cinematicTone', presentation.cinematicTone)
  if (presentation?.orderedFog !== undefined) pushAtmosphere('ordered-fog', 'presentation:orderedFog', presentation.orderedFog, 'fog')
  if (presentation?.localFogVolumes !== undefined) pushAtmosphere('local-fog-volumes', 'presentation:localFogVolumes', presentation.localFogVolumes, 'fog')
  if (presentation?.seededParticles !== undefined) pushAtmosphere('seeded-particles', 'presentation:seededParticles', presentation.seededParticles)
  if (presentation?.contactAO !== undefined) pushAtmosphere('contact-ao', 'presentation:contactAO', presentation.contactAO)
  if (presentation?.ambient !== undefined) pushAtmosphere('ambient-light', 'presentation:ambient', presentation.ambient)
  atmosphere.sort((a, b) => byString(a.feature, b.feature) || byString(a.sourceId, b.sourceId))

  // ---- Native-only lighting summary paired with emitted data ----
  const nativeOnlyLighting: NativeOnlyLightingLine[] = nativeLines.map((line) => {
    const feature = nativeOnlyFeatureForLine(line, effects)
    const entry = effects.find((e) => e.feature === feature)
    return {
      line,
      feature,
      status: entry?.status ?? 'omitted',
      emittedIds: entry?.sourceIds ?? [],
      sidecarDestination: entry?.sidecarDestination ?? null,
    }
  })
  const lightingSummary: ShotLightingSummary = {
    emittedPointLights: lights.filter((l) => l.kind === 'point').map((l) => l.sourceId),
    emittedSpotLights: lights.filter((l) => l.kind === 'spot').map((l) => l.sourceId),
    emittedDirectionalLights: lights.filter((l) => l.kind === 'directional').map((l) => l.sourceId),
    unsupportedAreaLights: unsupportedLights.filter((l) => l.kind === 'rectangular').map((l) => l.sourceId),
    animatedMaterialIds: materials.map((m) => m.sourceId),
    sidecarEffectIds: effects.filter((e) => e.status === 'sidecar').map((e) => e.feature),
    omittedEffectIds: effects.filter((e) => e.status === 'omitted').map((e) => e.feature),
    errorEffectIds: effects.filter((e) => e.status === 'error').map((e) => e.feature),
    nativeOnlyLineCount: nativeOnlyLighting.length,
  }

  const header: ShotCameraLightHeader = {
    schemaVersion: SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION,
    kind: SHOT_CAMERA_LIGHT_SIDECAR_KIND,
    plannerVersion: SHOT_CAMERA_LIGHT_PLANNER_VERSION,
    d1PlannerVersion: CINEMATIC_DELIVERY_PLANNER_VERSION,
    d2PlannerVersion: RUNTIME_SEQUENCE_BAKE_PLANNER_VERSION,
    adapterVersion: request.adapterVersion ?? d1Profile.adapterVersion ?? 'unspecified',
    exporterVersion: request.exporterVersion ?? 'D3 shot-camera-light sidecar (exportGlb untouched)',
    profileId: d1Profile.profileId,
    profileVersion: d1Profile.profileVersion,
    profileEvidenceStatus: d1Profile.evidenceStatus,
    source: d1.header.source,
    sequence,
    conventions: {
      source: CINEMATIC_SOURCE_CONVENTIONS,
      export: CINEMATIC_EXPORT_CONVENTIONS,
      timeRoundingRule: CINEMATIC_TIME_ROUNDING_RULE,
      sourceFrameRate: srcRate,
      outputFrameRate: safeRate,
      cameraForward: 'local -Z unit forward; focus = distance along -Z (metres); aimPoint = eye + forward * focus',
      units: {
        position: 'metres',
        focus: 'metres',
        range: 'metres',
        fov: 'degrees (vertical)',
        orthoHeight: 'metres',
        shift: 'normalized frame widths/heights',
        coneHalfAngles: 'degrees in source, 0 <= inner <= outer < 90',
        intensity: 'linear-multiplier (renderer-relative)',
        color: 'sRGB bytes authored; linear-rgb evaluated',
      },
    },
    channels: profile.channels,
    conversions,
    materialNotes: {
      colorSpace: 'linear-rgb emissive / linear-rgb tint; authored sRGB base colour',
      blending: 'opaque when opacity = 1, alpha-blend otherwise; consumers preserve blend ordering',
      emissiveResponse: 'linear emissive × emissiveStrength; glow post pass attenuates before bloom extraction per profile',
      fogOrdering: 'surface shading → emissive response → ordered fog/local fog volumes → glow/display post pass; native shader reconstruction required',
      glowResponse: 'native bloom is a post pass; profile sidecar carries the authored flag, never a baked emission',
    },
    d1PlanFingerprint: d1.evidence.planFingerprint,
    d2PlanFingerprint: bake?.evidence.planFingerprint ?? '',
  }

  const effectiveEffects = effects.filter((e) => e.emitted).map((e) => e.feature).sort(byString)
  const artifacts: ShotCameraLightArtifact[] = [
    {
      artifactId: 'sidecar-camera-cuts',
      destination: SHOT_CAMERA_LIGHT_DESTINATIONS.cameraCuts,
      kind: 'sidecar',
      featureIds: effectiveEffects.filter((f) => FEATURE_DESTINATION[f] === SHOT_CAMERA_LIGHT_DESTINATIONS.cameraCuts),
    },
    {
      artifactId: 'sidecar-lighting',
      destination: SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
      kind: 'sidecar',
      featureIds: effectiveEffects.filter((f) => FEATURE_DESTINATION[f] === SHOT_CAMERA_LIGHT_DESTINATIONS.lighting),
    },
  ]
  if (atmosphere.length > 0 || effectiveEffects.some((f) => FEATURE_DESTINATION[f] === SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere)) {
    artifacts.push({
      artifactId: 'sidecar-atmosphere',
      destination: SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere,
      kind: 'sidecar',
      featureIds: effectiveEffects.filter((f) => FEATURE_DESTINATION[f] === SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere),
    })
  }
  artifacts.sort((a, b) => byString(a.destination, b.destination))

  const evidence = {
    planner: SHOT_CAMERA_LIGHT_PLANNER_VERSION,
    sourceFingerprint: fingerprint,
    planFingerprint: '',
    d1PlanFingerprint: d1.evidence.planFingerprint,
    d2PlanFingerprint: bake?.evidence.planFingerprint ?? '',
    playbackVerified: false as const,
  }
  const placeholderValidation: ShotCameraLightValidation = {
    ok: true,
    errors: [],
    warnings: [],
    sections: {
      schema: true, targets: true, units: true, 'cone-angles': true,
      'camera-direction': true, 'sampled-comparison': true, 'native-only-lighting': true,
    },
    units: { positionMetres: true, targetUnitsDocumented: true, timeRateValid: true, cameraForwardMinusZ: true },
    coneAngles: { checked: 0, maxOuterDegrees: 0, valid: true },
    cameraDirection: { checked: 0, maxAimErrorDegrees: 0, maxFovErrorDegrees: 0, valid: true },
    targetReferences: { checked: 0, missingIds: [], valid: true },
    nativeOnlyLighting: { verbatim: true, coveredLines: nativeOnlyLighting.length, totalLines: nativeOnlyLighting.length, valid: true },
    measurements: {
      sampledFrames: 0, checkedCameras: 0, checkedLights: 0, checkedMaterials: 0,
      maxAimErrorDegrees: 0, maxFovErrorDegrees: 0, maxPositionErrorMeters: 0, maxFocusErrorMeters: 0,
      maxLightAimErrorDegrees: 0, maxEmissiveError: 0, maxOpacityError: 0,
    },
  }
  const sidecarCandidate: ShotCameraLightSidecarData = {
    schemaVersion: SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION,
    kind: SHOT_CAMERA_LIGHT_SIDECAR_KIND,
    destination: SHOT_CAMERA_LIGHT_SIDECAR_DESTINATION,
    header,
    cameras,
    orthographicCameras,
    cameraSelection,
    lens,
    cuts,
    lights,
    unsupportedLights,
    materials,
    effects,
    atmosphere,
    nativeOnlyLighting,
    lightingSummary,
    validation: placeholderValidation,
    evidence,
  }

  // Parse-back: JSON round-trip + native reference comparison.
  const validation = validateShotCameraLightExport(JSON.stringify(sidecarCandidate), {
    document,
    clip,
    bake: bake ?? undefined,
    profile,
    aimToleranceDegrees: request.aimToleranceDegrees,
    fovToleranceDegrees: request.fovToleranceDegrees,
    emissionTolerance: request.emissionTolerance,
  })
  if (!validation.ok) {
    for (const message of validation.errors) {
      issue('parse-back-validation-failed', 'error', message)
    }
  }
  const blocked = issues.some((i) => i.severity === 'error') || !validation.ok
  const status: ShotCameraLightExportPlan['status'] =
    blocked ? 'blocked' : losses.length > 0 ? 'ready-with-losses' : 'ready'
  const planNotes = [
    'Planning is read-only: no GLB bytes, engine binaries or files are written; the source document is never mutated.',
    'Camera selection and lens animation are separate lanes; D2 cameraTracks preserve world aims through parent transforms.',
    'Intensity conversion is documented, not calibrated; playback remains unverified until D5–D7 host probes.',
    'Area lights are never downgraded to points; orthographic cameras are never converted to perspective; unsupported glow/fog/dither are visible omissions or named sidecars.',
  ]
  const planBase: ShotCameraLightExportPlan = {
    schemaVersion: SHOT_CAMERA_LIGHT_EXPORT_SCHEMA_VERSION,
    kind: 'shot-camera-light-export-plan',
    plannerVersion: SHOT_CAMERA_LIGHT_PLANNER_VERSION,
    status,
    ok: !blocked,
    readyToWrite: !blocked,
    header,
    cameras,
    orthographicCameras,
    cameraSelection,
    lens,
    cuts,
    lights,
    unsupportedLights,
    materials,
    effects,
    atmosphere,
    nativeOnlyLighting,
    lightingSummary,
    events: bake?.events ?? [],
    sidecar: { ...sidecarCandidate, validation },
    artifacts,
    losses,
    issues,
    validation,
    evidence: { ...evidence, notes: planNotes },
    legacy: {
      legacyExportsUnchanged: true,
      note: 'Opt-in D3 sidecar plan; existing exportGlb bytes and asset.extras.lightingLimitations are untouched.',
    },
  }
  const planFingerprint = shotCameraLightPlanFingerprint(planBase)
  return {
    ...planBase,
    evidence: { ...planBase.evidence, planFingerprint },
    sidecar: {
      ...planBase.sidecar,
      evidence: { ...planBase.sidecar.evidence, planFingerprint },
    },
  }
}

/** Portable sidecar projection (plain JSON; no writer side effects). */
export function toShotCameraLightSidecar(plan: ShotCameraLightExportPlan): ShotCameraLightSidecarData {
  return structuredClone(plan.sidecar)
}

/** D1-aligned split sidecar payloads for integration writers. */
export interface ShotCameraLightSplitSidecar {
  readonly artifactId: string
  readonly destination: string
  readonly payload: Record<string, unknown>
}

export function toShotCameraLightSidecars(plan: ShotCameraLightExportPlan): readonly ShotCameraLightSplitSidecar[] {
  const s = plan.sidecar
  const base = { schemaVersion: s.schemaVersion, header: s.header, evidence: s.evidence }
  const result: ShotCameraLightSplitSidecar[] = [
    {
      artifactId: 'sidecar-camera-cuts',
      destination: SHOT_CAMERA_LIGHT_DESTINATIONS.cameraCuts,
      payload: {
        ...base,
        kind: 'shot-camera-light-camera-cuts',
        cameras: s.cameras,
        orthographicCameras: s.orthographicCameras,
        cameraSelection: s.cameraSelection,
        lens: s.lens,
        cuts: s.cuts,
      },
    },
    {
      artifactId: 'sidecar-lighting',
      destination: SHOT_CAMERA_LIGHT_DESTINATIONS.lighting,
      payload: {
        ...base,
        kind: 'shot-camera-light-lighting',
        lights: s.lights,
        unsupportedLights: s.unsupportedLights,
        materials: s.materials,
        nativeOnlyLighting: s.nativeOnlyLighting,
        lightingSummary: s.lightingSummary,
        effects: s.effects.filter((e) => FEATURE_DESTINATION[e.feature] === SHOT_CAMERA_LIGHT_DESTINATIONS.lighting),
      },
    },
  ]
  if (s.atmosphere.length > 0 || s.effects.some((e) => FEATURE_DESTINATION[e.feature] === SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere)) {
    result.push({
      artifactId: 'sidecar-atmosphere',
      destination: SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere,
      payload: {
        ...base,
        kind: 'shot-camera-light-atmosphere',
        atmosphere: s.atmosphere,
        nativeOnlyLighting: s.nativeOnlyLighting.filter((line) =>
          FEATURE_DESTINATION[line.feature] === SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere),
        effects: s.effects.filter((e) => FEATURE_DESTINATION[e.feature] === SHOT_CAMERA_LIGHT_DESTINATIONS.atmosphere),
      },
    })
  }
  return result
}

/** Recompute the canonical D3 plan fingerprint (excluding the fingerprint fields). */
export function shotCameraLightPlanFingerprint(plan: ShotCameraLightExportPlan): string {
  const clean = {
    ...plan,
    evidence: { ...plan.evidence, planFingerprint: '' },
    sidecar: {
      ...plan.sidecar,
      evidence: { ...plan.sidecar.evidence, planFingerprint: '' },
    },
  }
  return sha256HexSync(new TextEncoder().encode(canonicalCinematicJson(clean)))
}

/** Legacy `asset.extras` for parity checks (never injected by this pure planner). */
export function expectedLegacyAssetExtras(document: ProjectDocument): Record<string, unknown> | undefined {
  const extras = glbAssetExtrasForDocument(document)
  return extras === undefined ? undefined : structuredClone(extras) as Record<string, unknown>
}
