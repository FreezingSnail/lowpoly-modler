/**
 * Browser-side live editor API for agent inspection and revision-checked DSL
 * execution.
 *
 * This layer binds the pure versioned DSL to the canonical `EditorSession`.
 * It exposes a small `inspect`/`execute` surface, plans the full resulting
 * document before touching the session, and commits a valid batch as one undo
 * step.
 *
 * Revision numbers are owned by `EditorSession` and advance on every committed
 * human or agent change. A batch is accepted only when its `baseRevision`
 * exactly matches the open revision. Project replacement advances the revision
 * instead of resetting it, so ids from a previously open project can never be
 * reused by accident.
 */

import type {
  ChangesInspectionQuery,
  ChangesInspectionResult,
  ChangesInspectionTotals,
  ChangesResyncReason,
  CamerasInspectionResult,
  ClipsInspectionResult,
  CompactEditBatchResult,
  BulkEditPreviewResult,
  DeleteGroupPreviewResult,
  SocketFitPreviewResult,
  EditBatchAffectedIds,
  EditBatchEnvelope,
  EditBatchPreflightQuery,
  EditBatchPreflightResult,
  WeldPartsCommand,
  WeldPreviewImpact,
  WeldPreviewQuery,
  WeldPreviewResult,
  EditBatchRequest,
  EditBatchResult,
  EditBatchTransactionRequest,
  EditCommand,
  EditDslIssue,
  EditDslIssueCode,
  FacePaintInspectionResult,
  SheetLayoutInspectionResult,
  UvLayoutInspectionResult,
  AssetCheckInspectionResult,
  FaceSelector,
  GradientStop,
  FacesInspectionResult,
  GeometryCandidate,
  GeometryDuplicateCandidate,
  GeometryEnclosedCandidate,
  GeometryGroupBudgetRow,
  ExportBudgetInspectionResult,
  MaterialsInspectionResult,
  NodeMetadataInspectionResult,
  ScreenLayoutInspectionResult,
  SpatialInspectionResult,
  SpatialNodeRow,
  SpatialRowsInspectionResult,
  FaceRef,
  GeometryInspectionResult,
  GeometryInspectionTotals,
  GeometryPartBudgetRow,
  GeometryRankBy,
  InspectionErrorCode,
  KeysInspectionResult,
  LightingInspectionResult,
  SceneInspection,
  SceneInspectionClip,
  SceneInspectionCursor,
  SceneInspectionFace,
  SceneInspectionKey,
  SceneInspectionNode,
  SceneInspectionLibraryEligibility,
  SceneInspectionQuery,
  SceneInspectionQueryResult,
  SceneInspectionSelection,
  SceneInspectionGroupCount,
  SceneInspectionSharedRigControl,
  SceneInspectionTexture,
  SceneInspectionTextureKind,
  SceneInspectionTopologyEdge,
  SceneInspectionTopologyFace,
  SceneInspectionVertex,
  PartTopologyInspectionResult,
  PartsInspectionResult,
  SceneInspectionFaceRow,
  SceneInspectionKeyChange,
  SceneInspectionPaintChange,
  SceneInspectionPartRow,
  SceneSummaryTotals,
  SharedRigInspectionResult,
  InstancePlacement,
  SimplifyPreviewResult,
  SimplifyPreviewRow,
  SimplifySkipReason,
  PackPreviewResult,
  PackPreviewRow,
  PrimitiveSegmentsPreviewResult,
  PrimitiveSegmentsPreviewRow,
  PrimitiveSegmentsSkipReason,
  SummaryInspectionResult,
  GroupsInspectionResult,
  ReliefPageSummary,
  ReliefPagesInspectionResult,
  DrawFaceShapeKind,
  InstanceInspectionRow,
  InstancesInspectionResult,
} from './editDsl'
import {
  EDIT_DSL_VERSION,
  FACE_INSPECTION_FIELDS,
  InspectionError,
  MAX_CHANGE_ENTRY_BYTES,
  MAX_CHANGE_JOURNAL_BYTES,
  MAX_CHANGE_JOURNAL_ENTRIES,
  MAX_CHANGES_PAGE_BYTES,
  MAX_GROUPS_PAGE_BYTES,
  MAX_COMPACT_RESULT_BYTES,
  MAX_COMPACT_RESULT_IDS_PER_LIST,
  MAX_DELETE_GROUP_PREVIEW_LOCKS,
  MAX_BULK_EDIT_PREVIEW_IDS,
  MAX_WELD_PREVIEW_IDS,
  MAX_ANIMATE_KEYS_PER_COMMAND,
  MAX_ANIMATE_MOTION_KEYS,
  MAX_ANIMATE_ROTATION_KEYS,
  MAX_DRAW_FACE_SHAPE_TEXEL_VISITS,
  MAX_RELIEF_TEXELS_PER_COMMAND,
  MAX_RELIEF_PAGES_PAGE_BYTES,
  MAX_PAINT_PATTERN_FACES,
  MAX_GENERATED_FACES_PER_BATCH,
  MAX_EXPANSION_FACES_PER_COMMAND,
  MAX_ROTATION_STEP_DEGREES,
  SAMPLES_PER_CYCLE,
  MAX_EXPANSION_WORK_PER_BATCH,
  MAX_GENERATED_PARTS_PER_BATCH,
  MAX_GEOMETRY_CANDIDATES,
  MAX_GEOMETRY_PAGE_BYTES,
  MAX_GEOMETRY_PAIR_CHECKS,
  MAX_INSPECTION_PAGE_ROWS,
  MAX_PARTS_FACES_PAGE_BYTES,
  MAX_PREVIEW_BATCH_PARTS,
  MAX_RECOLORED_FACES_PER_COMMAND,
  MAX_SCATTER_ATTEMPTS_PER_COMMAND,
  MAX_SCATTER_ATTEMPTS_PER_COPY,
  MAX_SCATTER_ROTATION_DEGREES,
  MAX_SCATTER_SEED,
  MAX_PACK_PREVIEW_IDS,
  MAX_PACK_PREVIEW_PARTS,
  MAX_SIMPLIFY_PAGE_BYTES,
  MAX_SIMPLIFY_PREVIEW_PARTS,
  MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES,
  MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS,
  MAX_RESIZE_FACTOR,
  MAX_STABLE_ID_LENGTH,
  MAX_SUMMARY_GROUPS_PAGE_BYTES,
  MIN_RESIZE_FACTOR,
  PART_INSPECTION_FIELDS,
  isEditBatchTransactionEnvelope,
  validateEditBatch,
  validateEditBatchTransaction,
  validateInspectionQuery,
} from './editDsl'
import * as THREE from 'three'
import {
  classifyViewportStats,
  type ViewportStatsObservation,
} from '../viewport/viewportFrameReceipt'
import type {
  AnnularRecipeRecord,
  Face,
  GroupRecord,
  MappedFace,
  JsonRecord,
  NodeRecord,
  PartRecord,
  PointLightRecord,
  ProjectDocument,
  Quaternion,
  Rgba,
  Transform,
  Vec3,
  InstanceLinkRecord,
} from '../editor/document'
import {
  MAX_POINT_LIGHTS,
  cloneJsonRecord,
  cloneNamedCameraRecord,
  namedCameras,
  resolveEmissiveStrength,
  resolveMetallic,
  resolveRoughness,
  createGroup,
  validateAssetProfile,
  socketOf,
  type AssetProfile,
  faceMaterialId,
  findLayoutViolations,
  isEffectivelyTwoSided,
  isFaceSmoothShading,
  isFaceTwoSided,
  isImportedTexture,
  patchProjectPresentation,
  sheetLayoutDigest,
} from '../editor/document'
import {
  buildMeshAdjacency,
  canonicalEdgeVertexIds,
  findMeshEdge,
  getMeshAdjacency,
} from '../editor/meshAdjacency'
import { reparentNode, setNodePivot } from '../editor/rigEdits'
import {
  EMPTY_PART_VIEW_STATE,
  isPartHidden,
  isPartLocked,
  type PartViewState,
} from '../editor/editability'
import {
  compareFaceAppearance,
  faceAppearanceFields,
  simplifyModel,
} from '../editor/simplifyModel'
import {
  inspectBulkEditMatch,
  resolveBulkEditPartIds,
  type BulkEditScopeError,
} from '../editor/bulkEditPlanner'
import {
  DeleteEmptyGroupError,
  deleteGroupDeletionBlock,
  deleteGroupInventory,
  groupSiblings,
} from '../editor/partEdits'
import { directlyKeyedPartIds } from '../editor/joinParts'
import {
  prepareWeldPartsCandidate,
  type WeldPartsCandidateInput,
} from '../editor/weldPartsAction'
import {
  NormalBakeJobRegistry,
  type NormalBakeJobDeps,
} from '../editor/normalBakeJobs'
import {
  captureMultiPartMove,
  captureMultiPartTransform,
  planMultiPartMove,
  planMultiPartTransform,
  setNodeLocalTransforms,
} from '../viewport/partTransform'
import {
  analyzeWorldMatrix,
  bendPointAlongArc,
  axisAlignedBounds,
  axisAngleAboutPoint,
  createNodeLocalMatrix,
  createNodeMatrixRelativeToAncestor,
  createNodeWorldMatrix,
  createParentWorldMatrix,
  createPartWorldMatrix,
  distributePoints,
  orientedBoundsFromPoints,
  rotateLocalRotation,
  rotateWorldRotation,
  leastAlignedCanonicalAxis,
  lookAtWorldRotation,
  polygonNormal,
  projectTrianglesToScreenRect,
  shortestArcQuaternion,
  transformedAxisOffset,
  worldMatrixToLocalTransform,
  buildGroupLookup,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import { planFitPartBetween } from '../scene/fitBetween'
import { planSocketFit } from '../scene/socketFit'
import {
  buildGeneratedPart,
  countGeneratedMeshInput,
  MAX_GENERATED_MESH_CORNERS,
  MAX_GENERATED_MESH_FACES,
  MAX_GENERATED_MESH_VERTICES,
} from '../editor/generatedMesh'
import {
  generatedCreationPartId,
  resolveCreationPartId,
  usedNodeIds,
} from '../editor/procedural/creationIds'
import {
  countSuperellipsoidGeometry,
  createSuperellipsoidPart,
  normalizeSuperellipsoidSpec,
} from '../editor/procedural/superellipsoid'
import {
  countCornerWedgeGeometry,
  countRoundedBoxGeometry,
  createCornerWedgePart,
  createRoundedBoxPart,
  normalizeCornerWedgeSpec,
  normalizeRoundedBoxSpec,
} from '../editor/procedural/cornerShapes'
import {
  countAxialShapeGeometry,
  createCapsulePart,
  createDomePart,
  createFrustumPart,
  createOgivePart,
  normalizeCapsuleSpec,
  normalizeDomeSpec,
  normalizeFrustumSpec,
  normalizeOgiveSpec,
} from '../editor/procedural/axialShapes'
import {
  countAirfoilGeometry,
  createAirfoilPart,
  normalizeAirfoilSpec,
} from '../editor/procedural/airfoil'
import {
  countHelixGeometry,
  createHelixPart,
  normalizeHelixSpec,
} from '../editor/procedural/helix'
import {
  countAnnularSectorGeometry,
  createAnnularSectorPart,
  normalizeAnnularSectorSpec,
  type NormalizedAnnularSectorSpec,
} from '../editor/procedural/annularSector'
import {
  annularPartSignature,
  createAnnularRecipeRecord,
  planAnnularRecipeBake,
  planAnnularRecipeUpdate,
  type AnnularRecipePlanError,
} from '../editor/procedural/annularRecipe'
import {
  createRadialAssemblyRecipeRecord,
  findRadialAssemblyRecipe,
  planRadialAssemblyBake,
  planRadialAssemblyUpdate,
  resolveRadialAssemblySpokes,
  type RadialAssemblyPlanError,
} from '../editor/procedural/radialAssemblyRecipe'
import {
  ControlSurfaceError,
  buildControlSurfaceIndexedMesh,
  countControlSurfaceGeometry,
  createControlSurfacePart,
  normalizeControlSurfaceSpec,
} from '../editor/procedural/controlSurface'
import {
  ParametricLoftError,
  buildParametricLoftIndexedMesh,
  countParametricLoftGeometry,
  createParametricLoftPart,
  normalizeParametricLoftSpec,
  type ParametricStationInput,
} from '../editor/procedural/parametricLoft'
import {
  SplineSweepError,
  resolveSweepPath,
} from '../editor/procedural/splineSweep'
import {
  MIN_ROUND_CAP_STEPS,
  OutlineLoftError,
  buildOutlineLoftIndexedMesh,
  countLoftEndsGeometry,
  createOutlineLoftPart,
  normalizeOutlineLoftSpec,
  type LoftCapInput,
  type NormalizedLoftCap,
  type OutlineLoftInterpolationMode,
  type OutlineStationInput,
} from '../editor/procedural/loftEnds'
import {
  ProfileTaperError,
  findCollapsedFaceId,
  planProfileTaper,
  validateTaperProfile,
  validateTaperRegion,
} from '../editor/procedural/profileTaper'
import {
  TwistPartError,
  planTwist,
  validateTwistAngle,
  validateTwistRegion,
} from '../editor/procedural/twistPart'
import {
  ShearPartError,
  planShear,
  validateShearAxes,
  validateShearFactor,
  validateShearRegion,
} from '../editor/procedural/shearPart'
import {
  MAX_SMOOTH_WORK_PER_BATCH,
  SmoothPartError,
  countSmoothWork,
  planSmooth,
  validateSmoothIterations,
  validateSmoothRegion,
  validateSmoothStrength,
} from '../editor/procedural/smoothPart'
import {
  DisplacePartError,
  planDisplace,
  validateDisplaceAmplitude,
  validateDisplaceRegion,
  validateDisplaceSeed,
} from '../editor/procedural/displacePart'
import {
  SubdividePartError,
  countSubdivision,
  planSubdivision,
  validateSubdivideSegments,
} from '../editor/procedural/subdividePart'
import {
  ShellPartError,
  countShell,
  planShell,
  validateShellThickness,
} from '../editor/procedural/shellPart'
import {
  ConformPartError,
  MAX_CONFORM_WORK_PER_BATCH,
  countConformWork,
  planConform,
  validateConformAxis,
  validateConformDirection,
  validateConformMaxDistance,
  type ConformTriangle,
} from '../editor/procedural/conformPart'
import {
  BridgeLoopsError,
  countBridgeLoops,
  planBridgeLoops,
} from '../editor/procedural/bridgeLoops'
import {
  createSeededDetailGroup,
  materializeSeededDetailParts,
  planSeededDetail,
  type SeededDetailFaceRef,
  type SeededDetailPlan,
} from '../editor/procedural/seededDetail'
import { collectGroupPartIds } from '../editor/groupNodes'
import { planRadialGroupPlacements } from './radialGroupArray'
import {
  EDIT_BATCH_PREFLIGHT_LIMITS,
  addressEditBatchChunks,
  addressEditBatchCommands,
  buildEditBatchPreflightCosts,
  findEditBatchPreflightUnsupportedAddressedCommands,
  findEditBatchPreflightUnsupportedCommands,
  type AddressedEditBatchCommand,
} from './editPreflight'
import { alignPartsToAnchor } from '../viewport/alignParts'
import { resizeEdgeLength, translateVertices } from '../editor/editCorners'
import { pullFaceWithUvs } from '../editor/pullFaceUv'
import { insetFaceWithPaint } from '../editor/insetFacePaint'
import { setFaceSmoothShading } from '../editor/faceShading'
import { faceNormal, triangulateFace } from '../editor/faceGeometry'
import { measureSurfaceEvidence } from './surfaceEvidence'
import { cutFace } from '../editor/cutFace'
import { bevelEdge } from '../editor/bevelEdge'
import {
  createMaterialDocument,
  normalizeEmissiveField,
  normalizeMapTintField,
  patchMaterialDocument,
} from '../editor/materialOps'
import {
  deleteGroupWithPolicy,
  deletePartWithPolicy,
  faceLockedBlock,
  nodeLockedBlock,
  partLockedBlock,
  type EditPolicyBlock,
  type EditPolicyResult,
} from '../editor/editPolicy'
import {
  collectGroupSubtree,
  duplicatePart,
  duplicateGroup,
  mirrorGroup,
  mirrorPart,
} from '../editor/copyPart'
import { ANIMATION_FPS } from '../editor/animationTypes'
import type { EditorSession } from '../editor/session'
import {
  SessionCheckpointError,
  type SessionCheckpoint,
} from '../editor/session'
import {
  isProjectTemplateId,
  type ProjectTemplateId,
} from '../editor/projectTemplates'
import {
  countArcGeometry,
  countLatheGeometry,
  countLoftGeometry,
  countSweepGeometry,
  createArcPart,
  createLathePart,
  createLoftPart,
  createExtrudePart,
  cylinderSideFacets,
  createPanelPlatePart,
  panelQuadNormal,
  panelQuadPoint,
  validatePanelQuad,
  createSweepPart,
  createPrimitiveMesh,
  createPrimitivePart,
  primitiveFaceIdForName,
  SectionAxisHintError,
  ROUND_PRIMITIVE_KINDS,
  ROUND_PRIMITIVE_SEGMENT_VALUES,
  type LoftStation,
  type PrimitiveKind,
  type RoundPrimitiveKind,
  type RoundPrimitiveSegments,
} from '../editor/primitives'
import {
  closeLoop,
  createClip,
  deleteClip,
  deleteKey,
  moveKey,
  renameClip,
  setClipLength,
  setClipLoop,
  setKey,
} from '../editor/animationEdits'
import {
  captureSharedRig,
  clearSharedRig,
  evaluateSharedRigCompatibility,
  sharedRigDefinitionsEqual,
  validateSharedRigDefinition,
  type SharedRigControl,
  type SharedRigDiagnostic,
} from '../editor/sharedRig'
import {
  evaluateSharedRigClipEligibility,
  sharedRigContainerName,
  sharedRigControlPaths,
  sharedRigContentsName,
  sharedRigPivotName,
  type SharedRigControlExportPath,
} from '../export/sharedRigExport'
import {
  evaluateLoopClosure,
  normalizeQuaternion as normalizePoseQuaternion,
  resolveClipTracks,
  sampleClipPose,
} from '../editor/animationPose'
import {
  allocateUv,
  PaintAllocationError,
  isProjectAtlasTexture,
  projectAtlasPageIndex,
} from '../paint/allocateUv'
import { paintPageGrid } from '../paint/textureSize'
import {
  SheetOpError,
  allocateFaceRegionDocument,
  createPaintSheetDocument,
  projectUvDocument,
  setSheetLayoutDocument,
  transformUvDocument,
} from '../paint/sheetOps'
import { analyzeUvLayout } from '../paint/uvLayoutAnalysis'
import { commitPackScope, previewPackScope } from '../paint/packScope'
import {
  DEFAULT_MAX_SHEET_AXIS,
  DEFAULT_MAX_SHEET_PIXELS,
  DEFAULT_SHEET_GUTTER,
  DEFAULT_SOLID_ISLAND_SIZE,
} from '../paint/packTextureSheet'
import { AssetCheckError, analyzeAsset } from './assetCheck'
import { facePaintBounds, paintFacePixels } from '../paint/fillFace'
import type { PixelPoint } from '../paint/pixelCoordinates'
import { drawShapePixels } from '../paint/shapes'
import {
  createHeightMap,
  drawHeightShapePixels,
  withHeightPixels,
} from '../paint/heightMap'
import { previewHeightSeed } from '../paint/heightSeed'
import {
  createNormalMapSessionHandlers,
  pinNormalMapCommit,
  referencedPartsForTexturePage,
  removeNormalMap,
  setNormalMapEnabled,
  setNormalMapStrength,
  type NormalMapCommitPin,
} from '../paint/normalMap'
import { texturePageLockedBlock } from '../editor/editPolicy'
import {
  computeCameraFraming,
  DEFAULT_SCENE_RENDER_FOV_DEGREES,
  parseFrameNodesRequest,
  parseSceneRenderRequest,
  posedBoundsForPartIds,
  renderScenePng,
  resolveTargetPartIds,
  SceneRenderError,
  type CameraFraming,
  type FrameNodesResult,
  type RestoreViewResult,
  type SceneRenderFailure,
  type SceneRenderOptions,
  type SceneRenderResult,
} from './sceneRender'
import type {
  ViewportCameraPoseInput,
  ViewportCameraState,
} from '../viewport/cameraControls'
import {
  DITHER_AMBIENT_FLOOR,
  DITHER_LIGHT_DIRECTION,
} from '../viewport/ditheredLighting'
import { visiblePosedBounds } from '../export/turntableFraming'
import { countModelExport } from '../export/exportGlb'
import {
  buildSceneGlb,
  MAX_SCENE_EXPORT_BYTES,
  parseSceneExportRequest,
  SCENE_EXPORT_MEDIA_TYPE,
  SceneExportError,
  type SceneExportArtifact,
  type SceneExportDeliveryOutcome,
  type SceneExportDeliveryResult,
  type SceneExportOptions,
  type SceneExportResult,
} from './sceneExport'
import { inspectIntersections } from './sceneIntersections'
import {
  ContactGraphError,
  inspectContactGraph,
} from '../editor/contactGraph'
import { decodeProjectArchive } from '../storage/projectArchive'
import {
  decodeProjectArchiveAsync,
  encodeProjectArchiveAsync,
  type EncodeProjectArchiveAsyncOptions,
} from '../storage/projectArchiveWorker'
import {
  appendImportedModel,
  importModelFiles,
} from '../import/modelImport'
import { remapComponentDocument } from '../editor/componentInsert'
import { validateProjectDocument } from '../editor/document'
import type { GltfImportFile } from '../import/gltfImport'
import { projectFileName } from '../ui/projectFile'

/** Property name where the live API is published on a host object. */
export const LIVE_EDITOR_API_PROPERTY = 'lowpolyEditorApi' as const

/** Selection as reported by the human editor. */
export type LiveEditorSelection = SceneInspectionSelection

/** Outcome kinds `saveProject` can report without exposing any file path. */
export type SaveProjectOutcomeKind =
  | 'saved'
  | 'unsaved'
  | 'canceled'
  | 'busy'
  | 'stale'
  | 'failed'
  | 'unsupported-host'

const SAVE_PROJECT_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  'saved',
  'unsaved',
  'canceled',
  'busy',
  'stale',
  'failed',
  'unsupported-host',
])

/** Committed snapshot identity pinned at `saveProject` entry. */
export interface SaveActiveProjectPin {
  document: ProjectDocument
  revision: number
  generation: string
}

/**
 * Host-hook answer for one pinned save. The host owns the destination and
 * the saved baseline (the desktop app writes through the project lifecycle
 * to its active authorized destination); this layer never sees a path.
 * `error` text is never forwarded — a failed outcome reports a fixed,
 * path-free message instead.
 */
export interface SaveHostOutcome {
  outcome: SaveProjectOutcomeKind
  savedRevision?: number
  dirty?: boolean
  error?: string
}

/** Host-owned saved baseline, read fresh for every save outcome. */
export interface SaveBaselineState {
  savedRevision?: number
  dirty: boolean
}

export type SaveProjectResult =
  | {
      ok: true
      outcome: SaveProjectOutcomeKind
      /** Current session revision when the outcome was decided. */
      revision: number
      generation: string
      dirty: boolean
      savedRevision?: number
      error?: string
    }
  | { ok: false; code: 'invalid-arguments' | 'stale-revision'; message: string }

export type SnapshotProjectResult =
  | {
      ok: true
      revision: number
      generation: string
      filename: string
      mediaType: 'application/zip'
      byteLength: number
      /** Base64 `.lowpoly` archive (project.json + texture PNGs). */
      bytes: string
    }
  | {
      ok: false
      code: 'invalid-arguments' | 'stale-revision' | 'snapshot-failed'
      message: string
    }

/** Explicit retention state for the current project generation. */
export interface CheckpointCapacity {
  used: number
  max: number
}

export type CheckpointFailureCode =
  | 'invalid-arguments'
  | 'invalid-name'
  | 'busy'
  | 'stale-revision'
  | 'stale-checkpoint'
  | 'unknown-checkpoint'
  | 'duplicate-name'
  | 'capacity'
  | 'restore-failed'

export type CheckpointOperationResult =
  | {
      ok: true
      revision: number
      generation: string
      checkpoint: SessionCheckpoint
      capacity: CheckpointCapacity
      /** Restore only: false when the snapshot already matched the document. */
      applied?: boolean
    }
  | {
      ok: false
      code: CheckpointFailureCode
      message: string
      revision: number
      generation: string
      capacity: CheckpointCapacity
    }

export type CheckpointListResult =
  | {
      ok: true
      revision: number
      generation: string
      checkpoints: SessionCheckpoint[]
      capacity: CheckpointCapacity
    }
  | {
      ok: false
      code: 'invalid-arguments'
      message: string
      revision: number
      generation: string
      capacity: CheckpointCapacity
    }

/** Built-in template names accepted by `newProject` (no file paths, no force). */
export type NewProjectTemplate = ProjectTemplateId

/** Outcome kinds `newProject` can report. */
export type NewProjectOutcomeKind =
  | 'created'
  | 'confirmation-required'
  | 'busy'
  | 'unsupported-host'
  | 'failed'

const NEW_PROJECT_OUTCOME_KINDS: ReadonlySet<string> = new Set([
  'created',
  'confirmation-required',
  'busy',
  'unsupported-host',
  'failed',
])

/**
 * Host-hook answer for one guarded template replacement. The host owns the
 * project lifecycle (dirty/pending-save gates, generation, saved baseline
 * and destination clearing); this layer supplies only the validated
 * template id and never a document or path.
 */
export interface NewProjectHostOutcome {
  outcome: NewProjectOutcomeKind
}

export type NewProjectResult =
  | {
      ok: true
      outcome: NewProjectOutcomeKind
      /** Session revision when the outcome was decided (new after `created`). */
      revision: number
      generation: string
      template: NewProjectTemplate
      dirty: boolean
      savedRevision?: number
      error?: string
    }
  | { ok: false; code: 'invalid-arguments' | 'stale-revision'; message: string }

/** Outcome kinds `openProject` can report. */
export type OpenProjectOutcomeKind =
  | 'pending'
  | 'opened'
  | 'canceled'
  | 'stale'
  | 'failed'
  | 'busy'
  | 'confirmation-required'
  | 'unsupported-host'

/** Raw bytes from the host picker hook; `null` means the user canceled. */
export interface OpenProjectPick {
  bytes: Uint8Array
}

/** Host commit-hook answer for one decoded picked document. */
export interface OpenCommitOutcome {
  outcome: 'opened' | 'confirmation-required' | 'failed'
}

export type OpenProjectResult =
  | {
      ok: true
      outcome: OpenProjectOutcomeKind
      kind: 'open'
      /** Current session revision when the outcome was decided. */
      revision: number
      generation: string
      dirty: boolean
      savedRevision?: number
      /** Minted `open-<n>` id while pending/busy, and on terminal delivery. */
      requestId?: string
      error?: string
    }
  | { ok: false; code: 'invalid-arguments' | 'stale-revision'; message: string }

/** Outcome kinds `importModel` can report. */
export type ImportModelOutcomeKind =
  | 'pending'
  | 'imported'
  | 'canceled'
  | 'stale'
  | 'failed'
  | 'busy'
  | 'unsupported-host'

/** Files picked by the host importer hook (main model + companions). */
export interface PickedModelFiles {
  files: readonly { name: string; bytes: Uint8Array }[]
}

/** Exact appended-fragment counts for one successful import. */
export interface ImportModelCounts {
  parts: number
  groups: number
  faces: number
  textures: number
  materials: number
}

export type ImportModelResult =
  | {
      ok: true
      outcome: ImportModelOutcomeKind
      kind: 'import'
      /** Current session revision when the outcome was decided. */
      revision: number
      generation: string
      dirty: boolean
      savedRevision?: number
      /** Minted `import-<n>` id while pending/busy, and on delivery. */
      requestId?: string
      /** Imported root group id (only on `imported`). */
      rootId?: string
      counts?: ImportModelCounts
      /** Sanitized warnings, capped; `totalWarnings` is the exact count. */
      warnings?: string[]
      totalWarnings?: number
      /** Missing companion basenames only (only on `failed`). */
      missingResources?: string[]
      error?: string
    }
  | { ok: false; code: 'invalid-arguments' | 'stale-revision'; message: string }

/** Outcome kinds `insertComponent` can report. */
export type InsertComponentOutcomeKind =
  | 'pending'
  | 'inserted'
  | 'canceled'
  | 'stale'
  | 'failed'
  | 'busy'
  | 'unsupported-host'

/** Static-archive rejection reasons for a failed insert. */
export type InsertComponentRejectReason =
  | 'has-clips'
  | 'has-shared-rig'
  | 'locked-layout'

export interface InsertComponentWarning {
  kind: string
  message: string
}

export type InsertComponentResult =
  | {
      ok: true
      outcome: InsertComponentOutcomeKind
      kind: 'component'
      revision: number
      generation: string
      dirty: boolean
      savedRevision?: number
      requestId?: string
      /** Fresh wrapper group id (only on `inserted`). */
      rootId?: string
      counts?: ImportModelCounts
      warnings?: InsertComponentWarning[]
      totalWarnings?: number
      reason?: InsertComponentRejectReason
      error?: string
    }
  | { ok: false; code: 'invalid-arguments' | 'stale-revision'; message: string }

/** Outcome kinds `assignNormalMap` (MCP `assign_normal_map`) can report. */
export type AssignNormalMapOutcomeKind =
  | 'pending'
  | 'assigned'
  | 'canceled'
  | 'stale'
  | 'failed'
  | 'busy'
  | 'unsupported-host'

/** Raw picked PNG handed from the host picker hook to the api. */
export interface PickedNormalMapPng {
  /** Display name only (extension-checked here; never echoed to callers). */
  filename: string
  bytes: Uint8Array
}

export type AssignNormalMapResult =
  | {
      ok: true
      outcome: AssignNormalMapOutcomeKind
      kind: 'normal-map'
      revision: number
      generation: string
      dirty: boolean
      savedRevision?: number
      requestId?: string
      /** Target paint page (only on `assigned`). */
      textureId?: string
      /** Applied page dimensions (only on `assigned`). */
      width?: number
      height?: number
      /** DirectX green inversion applied (only on `assigned`). */
      directXInput?: boolean
      /** Stored layer strength/enabled (only on `assigned`). */
      strength?: number
      enabled?: boolean
      error?: string
    }
  | { ok: false; code: 'invalid-arguments' | 'stale-revision'; message: string }

/** Weld worker seam for {@link createLiveEditorApi}; production leaves this unset. */
export interface LiveEditorWeldOptions {
  /** Union runner override (tests); defaults to the bundled Weld worker. */
  runUnion?: WeldPartsCandidateInput['runUnion']
  /** Worker factory forwarded to the default union runner (tests). */
  workerFactory?: WeldPartsCandidateInput['workerFactory']
  /** Per-Weld union timeout in milliseconds; the request deadline also bounds it. */
  timeoutMs?: number
  /** Bake knobs forwarded to Weld surface baking. */
  bakeOptions?: WeldPartsCandidateInput['bakeOptions']
}

/** Normal-bake worker seam for {@link createLiveEditorApi}; production leaves this unset. */
export interface LiveEditorBakeOptions {
  /** Bake runner override (tests); defaults to the bundled local bake worker. */
  runBake?: NormalBakeJobDeps['runBake']
  /** Worker factory forwarded to the default bake runner (tests). */
  workerFactory?: NormalBakeJobDeps['workerFactory']
  /** Per-bake worker timeout in milliseconds. */
  timeoutMs?: number
  /** Bounded kernel limits forwarded to every bake job. */
  limits?: NormalBakeJobDeps['limits']
}

/**
 * Caller binding for one asynchronous execution. `signal` cancels in-flight
 * Weld work, `deadlineAt` (epoch milliseconds on the API clock) bounds it,
 * and `isCurrent` reports whether the caller's request grant still holds.
 * All three are rechecked synchronously immediately before commit.
 */
export interface LiveEditorExecutionContext {
  signal?: AbortSignal
  deadlineAt?: number
  isCurrent?: () => boolean
}

/** Dependencies for {@link createLiveEditorApi}. */
export interface LiveEditorApiOptions {
  /** Session bound to the currently open project. */
  session: EditorSession
  /** Current human selection; defaults to an empty selection. */
  getSelection?: () => LiveEditorSelection
  /**
   * Session-only part view state consulted by the shared edit policy.
   * Captured once per batch (and re-read before an asynchronous Weld
   * commit); omitted means every part is visible and unlocked.
   */
  getPartViewState?: () => PartViewState
  /**
   * Current project generation, when the host owns one (the desktop app
   * supplies its project lifecycle generation). Asynchronous Weld batches
   * capture it at entry and reject a changed generation before commit.
   */
  getProjectGeneration?: () => number
  /** Clock for request deadlines; defaults to `Date.now`. */
  now?: () => number
  /** Weld worker seam; omitted uses the bundled local Weld worker. */
  weld?: LiveEditorWeldOptions
  /**
   * Normal-bake worker seam for `bakeSurfaceNormals` (8ya.2); omitted
   * uses the bundled local geometry-to-normal bake worker. One registry
   * per API instance serves both the desktop panel and MCP.
   */
  bake?: LiveEditorBakeOptions
  /**
   * Archive encode worker seam for `snapshot_project`; omitted uses the
   * bundled local archive worker with the canonical fallback.
   */
  projectArchiveEncode?: EncodeProjectArchiveAsyncOptions
  /**
   * Host camera snapshot for the desktop-local `frameNodes`/`restoreView`
   * view actions. Omitted (or returning null) means framing is still
   * computed but no camera move can be saved/applied (`unsupported-host`).
   */
  getCameraState?: () => ViewportCameraState | null
  /** Host camera apply hook for `frameNodes`/`restoreView` (lens optional, R05). */
  setCameraState?: (state: ViewportCameraPoseInput) => void
  /**
   * Host live-viewport observation for `viewport-stats`: last completed
   * frame receipt, renderer availability and WebGL context loss state.
   * Omitted reports `unavailable` honestly; the hook is read-only and
   * never forces a redraw.
   */
  getViewportStats?: () => ViewportStatsObservation | null
  /**
   * Host save hook for `saveProject`: writes the pinned committed snapshot
   * to the host's active authorized destination (no dialog) and advances
   * the host saved baseline through the project lifecycle. Omitted means
   * `saveProject` reports `unsupported-host`. The hook never receives or
   * returns a filesystem path.
   */
  saveActiveProject?: (pinned: SaveActiveProjectPin) => Promise<SaveHostOutcome>
  /**
   * Host saved-baseline reader (dirty identity + baseline revision) used
   * to report `dirty`/`savedRevision` on every save outcome. The desktop
   * app wires this to its project lifecycle; omitted falls back to the
   * hook outcome and pinned-document identity.
   */
  getSaveBaseline?: () => SaveBaselineState | null | undefined
  /**
   * Host replacement hook for `newProject`: performs the guarded template
   * replacement through the host's project lifecycle (pending-save and
   * dirty gates, shared commit path, destination cleared on success only)
   * and reports the cleared outcome. Omitted means `newProject` reports
   * `unsupported-host`. The hook receives only the validated template id —
   * never a path, document bytes or a force flag.
   */
  replaceActiveProject?: (
    template: NewProjectTemplate,
  ) => Promise<NewProjectHostOutcome>
  /**
   * Host picker hook for `openProject`: shows the native open dialog and
   * returns the picked file's raw archive bytes, or `null` when the user
   * canceled. The desktop app wires this to the native dialog invoke
   * (which also remembers the picked file as the active destination
   * Rust-side). Omitted (or no `commitOpenedProject`) means `openProject`
   * reports `unsupported-host`. Never receives or returns a path to the
   * MCP caller.
   */
  openProjectFile?: (
    requestId: string,
  ) => Promise<OpenProjectPick | null>
  /**
   * Host commit hook for `openProject`: commits one already-decoded and
   * validated document through the host project lifecycle's open path
   * (prepare → dirty gate → commit; the picked file stays the active
   * destination — nothing is cleared). Synchronous, so no edit can land
   * between the api's resolve-time guards and the commit.
   */
  commitOpenedProject?: (document: ProjectDocument) => OpenCommitOutcome
  /**
   * Asks the host to restore the destination remembered before the MCP
   * picker read its file. Called only when picked bytes were read but the
   * outcome was not `opened` (failed/stale/confirmation-required/busy),
   * so a discarded pick can never strand the save destination.
   */
  restoreProjectDestination?: () => void | Promise<void>
  /** Whether a host project save is currently pending (open guard). */
  isSavePending?: () => boolean
  /**
   * Host picker hook for `importModel`: shows the same native model
   * picker as the manual importer and returns the picked main file plus
   * companions as raw bytes, or `null` when the user canceled. The
   * desktop app wires this to the manual importer's file input.
   * Omitted means `importModel` reports `unsupported-host`.
   */
  importModelFile?: (
    requestId: string,
  ) => Promise<PickedModelFiles | null>
  /**
   * Host picker hook for `insertComponent`: shows the native project
   * picker and returns the picked archive's raw bytes, or `null` when
   * the user canceled. The desktop app wires this to the same native
   * dialog invoke as `openProjectFile` (bytes only; decoding happens
   * here through the production archive validation path).
   */
  insertComponentFile?: (
    requestId: string,
  ) => Promise<Uint8Array | null>
  /**
   * Host picker hook for `assignNormalMap` (MCP `assign_normal_map`):
   * shows a native PNG picker and returns the picked file's display name
   * and raw bytes, or `null` when the user canceled. The picked file
   * never becomes the active project destination and no path reaches
   * the MCP caller. Omitted means `assignNormalMap` reports
   * `unsupported-host`.
   */
  assignNormalMapFile?: (
    requestId: string,
  ) => Promise<PickedNormalMapPng | null>
  /** Test seam forwarded to the revision-pinned PNG renderer. */
  renderOptions?: SceneRenderOptions
  /** Test seam forwarded to the revision-pinned GLB exporter. */
  exportOptions?: SceneExportOptions
  /**
   * Host delivery hook for an oversized `export_scene` result: writes the
   * already-encoded GLB through the editor-owned native save picker and
   * returns its display name, or `null` when the user canceled. The hook
   * never receives or returns a filesystem path, never changes the active
   * project destination, and must publish no partial destination on failure.
   * Omitted means an oversized export keeps the legacy `scene-too-large`
   * failure (no native delivery available).
   */
  exportGlbFile?: (
    file: SceneExportDeliveryFile,
  ) => Promise<SceneExportDeliveryHostOutcome>
}

/** Exact encoded GLB handed to the host delivery hook. */
export interface SceneExportDeliveryFile {
  /** Suggested `.glb` name derived from the committed project name. */
  filename: string
  /** Exact encoded GLB bytes; the host writes them verbatim. */
  bytes: Uint8Array
}

/**
 * Host answer for one native GLB delivery. `null` is a canceled picker;
 * `{filename}` is the saved file's display name only. Thrown failures map to
 * the fixed, path-free `failed` outcome.
 */
export type SceneExportDeliveryHostOutcome = { filename: string } | null

/** Inspection and revision-checked execution surface for agents. */
export interface LiveEditorApi {
  /** Snapshot of the open revision, selection, hierarchy and faces. */
  inspect(): SceneInspection
  /**
   * Read one summary, scoped parts/faces, geometry budgets, simplify-preview,
   * edit-batch-preflight, socket-fit, changes-since-revision, clip, key,
   * lighting, face-paint, intersections, shared-rig or part-topology page at
   * the committed revision. Invalid arguments and stale cursors throw a typed
   * `InspectionError`. The `weld-preview` query needs the asynchronous desktop
   * worker path (`inspectDetailsAsync`); this synchronous method rejects it
   * with `worker-unavailable`.
   */
  inspectDetails(value: unknown): SceneInspectionQueryResult
  /**
   * Asynchronous inspection form: identical to `inspectDetails` for every
   * synchronous query kind, and runs `weld-preview` through the shared
   * cancellable desktop Weld candidate path with the same execution binding
   * (signal, deadline and `isCurrent` guard) as `executeAsync`. The candidate
   * is discarded after measuring removed/retained ids, geometry, paint
   * mapping, material assignments, relief and animation; cancellation,
   * project replacement and stale guards publish no predictions, and the
   * document, revision, selection, history and dirty state never move.
   * Hosts without the worker path omit this method; callers report
   * `worker-unavailable` honestly.
   */
  inspectDetailsAsync?(
    value: unknown,
    execution?: LiveEditorExecutionContext,
  ): Promise<SceneInspectionQueryResult>
  /**
   * Render one PNG pinned to `baseRevision`; omitting `clipId` and `frame`
   * renders the committed rest pose, while supplying both samples that clip
   * frame, including keyed scale. Read-only: never changes revision, selection,
   * viewport, playhead or Undo history.
   */
  renderScene(value: unknown): Promise<SceneRenderResult>
  /**
   * Dispatch one normal-bake job action (`start`/`status`/`cancel`/
   * `commit`, 8ya.2) through the shared editor-side registry. `start`
   * pins the committed document/generation and returns immediately with
   * an opaque job id; `status` reports progress or the ready candidate
   * summary; `cancel` releases the job leaving the project untouched;
   * `commit` rechecks pins and publishes one undoable normal edit, and
   * replaying a completed commit returns its recorded outcome. Typed
   * failures carry `{ok:false, code, message}`; project and history are
   * untouched on every failure. Controller failures never throw.
   */
  bakeSurfaceNormals(value: unknown): Record<string, unknown>
  /**
   * Explicit desktop-local view action: frame rest-pose bounds of the given
   * targets (or the whole scene) in the editor viewport via the host camera
   * hooks, saving the previous camera for `restoreView`. Never touches the
   * document, revision, history, selection or playhead. Not exposed over the
   * scene socket/MCP transport (fixed-action protocol).
   */
  frameNodes(value: unknown): FrameNodesResult
  /** Reapply the camera saved by the last successful `frameNodes`. */
  restoreView(): RestoreViewResult
  /**
   * Export one GLB of the committed document pinned to `baseRevision`.
   * Omitted mode keeps the legacy bundled model; `model-only` and
   * `animation-library` (with stored `clipIds`) select the other editor
   * export shapes. Small payloads (at or below the 8 MiB inline cap) keep
   * the legacy inline shape. A larger payload with a host `exportGlbFile`
   * hook returns `{ok:true,outcome:'pending',requestId}` and is delivered
   * locally through the editor-owned native save picker; poll with exactly
   * `{baseRevision, requestId}` for the terminal `delivered`, `canceled`,
   * `failed` or `stale` outcome (each token delivers once). A `busy` start
   * names the picker already holding the slot and never opens a second
   * dialog. No caller path is accepted or returned, and the active project
   * save destination is never changed. Read-only: never changes revision,
   * selection, viewport, Undo history or dirty baseline.
   */
  exportScene(value: unknown): Promise<SceneExportResult>
  /**
   * Save the pinned committed snapshot to the host's active authorized
   * destination via `options.saveActiveProject`, reporting a cleared
   * outcome (`saved`, `unsaved`, `canceled`, `busy`, `stale`, `failed` or
   * `unsupported-host`) with the current revision, baseline revision and
   * dirty flag — never a path. A concurrent save returns `busy`
   * immediately and is never queued. An edit committed during the write
   * stays dirty at the pinned `savedRevision`; a project replacement
   * during the write reports `stale` and leaves the new baseline alone.
   */
  saveProject(value: unknown): Promise<SaveProjectResult>
  /**
   * Serialize the pinned committed document as a standalone native
   * `.lowpoly` snapshot (base64 bytes + suggested filename). Read-only:
   * never writes, never moves the dirty baseline, revision, selection or
   * history, and works for never-saved projects. May run concurrently
   * with an in-flight save; it reads only its pinned immutable document.
   */
  snapshotProject(value: unknown): Promise<SnapshotProjectResult>
  /**
   * Capture the committed snapshot as a named, generation-scoped session
   * checkpoint. Exactly `{name}` is accepted; names are trimmed, unique in
   * the generation, and capped at 120 code points. Retention is bounded and
   * explicit: a full ring reports `capacity` with the exact used/max counts,
   * and a repeated name reports `duplicate-name`. Active gestures report
   * `busy`. Checkpoints never enter the saved document, archive or export and
   * are dropped when the project is replaced.
   */
  createCheckpoint(value: unknown): CheckpointOperationResult
  /**
   * List current-generation checkpoints in creation order with explicit
   * capacity. Reads the committed identity only; never changes revision,
   * selection, history or the saved baseline.
   */
  listCheckpoints(): CheckpointListResult
  /**
   * Restore a checkpoint as one ordinary undoable edit pinned to
   * `{checkpointId, baseRevision}`. A stale revision, an id from an earlier
   * project generation (`stale-checkpoint`), an unknown id, or an active
   * gesture (`busy`) changes nothing. A restore that differs from the open
   * document advances the revision, adds one Undo step and invalidates Redo.
   */
  restoreCheckpoint(value: unknown): CheckpointOperationResult
  /**
   * Remove one checkpoint by exactly `{checkpointId}`. Removing it drops the
   * retained snapshot only — document, revision, Undo history and the saved
   * baseline are untouched. A repeated removal reports `unknown-checkpoint`.
   */
  removeCheckpoint(value: unknown): CheckpointOperationResult
  /**
   * Replace the open project with a built-in template (`blank` or
   * `prop-starter`) through the host's guarded lifecycle replacement —
   * the same path as the UI New command. Guard order: malformed
   * arguments (`invalid-arguments`), stale `baseRevision`
   * (`stale-revision`), active edit gesture (`busy`), then the host's
   * pending-save (`busy`) and dirty (`confirmation-required`, no
   * mutation) gates. Success reports `created` with the new revision and
   * generation token, resets Undo/Redo history and selection, and clears
   * the prior save destination; rejection paths change nothing. There is
   * no force flag and no path input.
   */
  newProject(value: unknown): Promise<NewProjectResult>
  /**
   * Open a locally chosen native project file through the host's native
   * picker, as a bounded two-phase request. Start with `{baseRevision}`
   * (guards: malformed → `invalid-arguments`; a live or undelivered
   * request → `busy`; stale pin → `stale-revision`; active gesture or
   * pending save → `busy`; dirty → `confirmation-required` immediately,
   * no picker), which mints an opaque `open-<n>` requestId and returns
   * `pending`. Poll with `{baseRevision, requestId}` (any baseRevision is
   * accepted on poll; the pin only guards the start) until a terminal
   * outcome is delivered exactly once: `opened` (generation/revision
   * advanced, history reset, clean baseline at the new revision, picked
   * file is the save destination), `canceled`, `stale` (project replaced
   * while the picker was open), `confirmation-required` (edits landed
   * while the picker was open — picked bytes discarded, destination
   * restored), or `failed` (corrupt bytes, destination restored, fixed
   * path-free message). Never accepts a caller-supplied path.
   */
  openProject(value: unknown): Promise<OpenProjectResult>
  /**
   * Append a locally chosen glTF/GLB model (plus companions) to the open
   * project through the same bounded pending/poll protocol as
   * `openProject`, sharing the single picker slot: starting either tool
   * while the other is pending or undelivered returns
   * `{outcome:'busy', requestId:<active>, kind:<active kind>}`, and a
   * poll by requestId via either tool delivers that request's outcome.
   * Unlike open/new there is no dirty gate — appending preserves current
   * work: edits landing while the picker is open are kept and the import
   * appends onto the latest document as exactly one revision. Terminal
   * `imported` reports `rootId`, exact fragment `counts`, and bounded
   * sanitized `warnings` (+ exact `totalWarnings`); `failed` reports
   * missing companion basenames only. The save destination and saved
   * baseline are never touched.
   */
  importModel(value: unknown): Promise<ImportModelResult>
  /**
   * Insert a saved static native component archive (picked locally)
   * through the same shared picker slot (kind `component`): decode with
   * production validation, reject archives carrying clips
   * (`has-clips`), a Shared Rig (`has-shared-rig`) or locked texture
   * layouts (`locked-layout`), remap every group/part/vertex/face/
   * texture/material id behind one fresh prefix (pixels cloned,
   * intra-component sharing preserved, assetProfiles on fragment roots
   * stripped under the fresh wrapper with warnings), and append as
   * exactly one revision on the latest document. The destination and
   * saved baseline are never touched.
   */
  insertComponent(value: unknown): Promise<InsertComponentResult>
  /**
   * Assign a user-picked normal PNG to one named paint page through the
   * same shared picker slot (kind `normal-map`): start with
   * `{baseRevision, textureId, directXInput?, strength?, enabled?}`
   * (guards: malformed → `invalid-arguments`; stale pin →
   * `stale-revision`; unknown page or shared page with hidden/locked
   * parts → `failed`, no picker; active gesture/pending save or a live
   * picker request → `busy`; no host hook → `unsupported-host`), then
   * poll `{baseRevision, requestId}` for the terminal outcome delivered
   * exactly once. The PNG is validated by the Paint assignment path
   * (8-bit RGB/RGBA, exact page dimensions, canonical OpenGL unless
   * `directXInput` explicitly inverts green once) and committed under
   * a revision+generation pin as exactly one undo step; cancellation,
   * stale drift, invalid/corrupt/mismatched bytes and lock changes
   * preserve the previous layer, document and history. No machine
   * path or image bytes cross the MCP protocol, and the picked file
   * never becomes the save destination.
   */
  assignNormalMap(value: unknown): Promise<AssignNormalMapResult>
  /**
   * Validate, plan and apply one batch or bounded transaction as a single
   * undo step. A request carrying `chunks` instead of `commands` plans every
   * chunk on one detached working document with shared budgets and commits
   * exactly one revision. The synchronous path cannot run the cancellable
   * Weld worker, so `weld-parts` is rejected with `weld-async-required`; use
   * `executeAsync` (the desktop `apply_edits` path) for single Weld batches.
   */
  execute(value: unknown): EditBatchResult
  /**
   * Asynchronous form of `execute`: plans commands in order on an immutable
   * candidate, awaits any Weld worker union, rechecks the request binding
   * (grant, generation, deadline, revision and lock/visibility immediately
   * before commit), and publishes exactly once. Batches without Weld keep
   * the synchronous planning behaviour; a chunked transaction plans
   * synchronously and still runs the binding gates before its one commit.
   */
  executeAsync(
    value: unknown,
    execution?: LiveEditorExecutionContext,
  ): Promise<EditBatchResult>
}

/** Minimal shape of the object that receives the installed API. */
type LiveEditorApiHost = Record<string, unknown>

const EMPTY_SELECTION: LiveEditorSelection = {
  partIds: [],
  groupIds: [],
  faceIds: [],
}

/** A planning failure that maps to one structured DSL issue. */
class EditPlanError extends Error {
  readonly issue: EditDslIssue

  constructor(issue: EditDslIssue) {
    super(issue.message)
    this.name = 'EditPlanError'
    this.issue = issue
  }
}

interface PlannedBatch {
  document: ProjectDocument
  affected: Required<EditBatchAffectedIds>
  /** Gross generated expansion charged across this batch (preflight cost). */
  expansion: {
    generatedParts: number
    generatedFaces: number
    generatedVertices: number
  }
  /** Cumulative iterative modifier work charged across this batch. */
  modifierWork: number
}

/** Insertion-ordered ID sets accumulated while planning one batch. */
interface MutableAffected {
  partIds: Set<string>
  faceIds: Set<string>
  groupIds: Set<string>
  clipIds: Set<string>
  textureIds: Set<string>
  materialIds: Set<string>
  cameraIds: Set<string>
  vertexIds: Set<string>
  sharedRigChanged: boolean
  /**
   * Gross generated totals across the commands planned so far in this
   * batch (new part/face/vertex ids per command, summed). Expansion
   * commands preflight against these before creating anything, and the
   * planner rechecks the shared batch caps after every command so
   * ordinary commands count toward the same budget.
   */
  expansion: {
    generatedParts: number
    generatedFaces: number
    generatedVertices: number
  }
  /**
   * Cumulative modifier work (design B: vertex visits plus
   * neighbour entries per iterative pass) charged by iterative
   * commands such as `smooth-part` across this batch, preflighted
   * against {@link MAX_SMOOTH_WORK_PER_BATCH} before any pass runs.
   * Separate from the generated-expansion ledger above.
   */
  modifierWork: number
}

/**
 * Every command family added by the animation and texturing epic. Unexpected
 * planner or commit errors in a batch that uses one of these report a generic
 * edit failure instead of leaking an internal message.
 */
const NEW_COMMAND_TYPES = new Set<EditCommand['type']>([
  'create-group',
  'reparent-node',
  'transform-group',
  'set-part',
  'set-pivot',
  'delete-part',
  'delete-group',
  'duplicate-part',
  'allocate-face-region',
  'create-clip',
  'update-clip',
  'delete-clip',
  'set-key',
  'move-key',
  'delete-key',
  'make-face-paintable',
  'draw-face-shape',
  'draw-height-shape',
  'generate-height-from-paint',
  'set-relief-strength',
  'set-relief-enabled',
  'remove-relief',
  'set-group-pivot',
  'capture-shared-rig',
  'clear-shared-rig',
  'close-loop',
  'set-edge-length',
  'set-face-shading',
  'cut-face',
  'bevel-edge',
  'transform-parts',
  'group-parts',
  'weld-parts',
  'linear-array',
  'radial-array',
  'radial-group-array',
  'mirror-group',
  'duplicate-group',
  'scatter-parts',
  'create-arc',
  'create-shape',
  'update-annular-recipe',
  'bake-recipe',
  'update-radial-assembly',
  'create-surface',
  'lathe-profile',
  'sweep-profile',
  'extrude-profile',
  'panelize-quad',
  'wrap-around',
  'recolor-faces',
  'paint-gradient',
  'paint-stripes',
  'create-material',
  'update-material',
  'delete-material',
  'assign-material',
  'detach-material',
  'animate-rotation',
  'animate-orbit',
  'animate-oscillate',
  'animate-pulse',
  'simplify-parts',
  'loft-profile',
  'add-mesh',
  'move-vertices',
  'randomize-vertices',
  'pull-face',
  'inset-face',
  'align-parts',
  'set-dimensions',
  'create-paint-sheet',
  'set-metadata',
  'project-uv',
  'transform-uv',
  'set-sheet-layout',
])

function issue(
  code: EditDslIssueCode,
  path: string,
  commandIndex: number | null,
  field: string,
  message: string,
): EditDslIssue {
  return { code, path, commandIndex, field, message }
}

function fail(issueValue: EditDslIssue): never {
  throw new EditPlanError(issueValue)
}

/**
 * Reject a command whose shared-policy resolver reported locked parts.
 * The block is resolved against the working document, so earlier
 * commands in the batch are taken into account, and throwing here
 * leaves the whole batch unapplied.
 */
function requireUnlocked(
  block: EditPolicyBlock | null,
  commandPath: string,
  index: number,
  field: string,
): void {
  if (block !== null) {
    fail(issue('part-locked', `${commandPath}.${field}`, index, field, block.message))
  }
}

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function cloneRgba(value: Rgba): Rgba {
  return [value[0], value[1], value[2], value[3]]
}

function cloneQuaternion(value: Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

/**
 * Normalize a supplied rotation. The DSL rejects zero-length quaternions, and
 * scale is irrelevant to a rotation, so any non-zero input becomes a unit
 * quaternion deterministically.
 */
function normalizeQuaternion(value: Quaternion): Quaternion {
  const length = Math.hypot(value.x, value.y, value.z, value.w)
  if (Math.abs(length - 1) <= 1e-12) {
    return cloneQuaternion(value)
  }
  return {
    x: value.x / length,
    y: value.y / length,
    z: value.z / length,
    w: value.w / length,
  }
}

const IDENTITY_ROTATION: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const UNIT_SCALE: Vec3 = { x: 1, y: 1, z: 1 }
const ZERO_PIVOT: Vec3 = { x: 0, y: 0, z: 0 }

/** Stable, readable default name for a generated primitive part. */
function primitiveDisplayName(primitive: PrimitiveKind): string {
  return primitive
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/**
 * Deterministic id for a part created by one command.
 *
 * The open revision plus the command index identify the creation event, so
 * replaying the same inspected document and batch produces the same id. Any
 * collision with an existing group or part (for example an imported id in a
 * fresh session) is resolved with a deterministic numeric suffix.
 */
function generatePartId(
  document: ProjectDocument,
  primitive: PrimitiveKind | 'arc' | 'lathe' | 'sweep' | 'loft' | 'extrude' | 'mesh',
  baseRevision: number,
  commandIndex: number,
): string {
  return generatedCreationPartId(
    usedNodeIds(document),
    primitive,
    baseRevision,
    commandIndex,
  )
}

/**
 * Resolve a creation command's part id on the working document (D01): a
 * caller-supplied `partId` is checked against parts and groups created
 * earlier in the batch before any mesh id is created (duplicate rejects
 * here and the whole batch rolls back); an omitted `partId` keeps the
 * legacy generated id exactly.
 */
function resolvePlannerCreationPartId(
  working: ProjectDocument,
  partId: string | undefined,
  kind: string,
  baseRevision: number,
  index: number,
  commandPath: string,
): string {
  const resolved = resolveCreationPartId({
    partId,
    usedNodeIds: usedNodeIds(working),
    kind,
    baseRevision,
    commandIndex: index,
  })
  if (!resolved.ok) {
    fail(
      issue(
        'duplicate-id',
        `${commandPath}.partId`,
        index,
        'partId',
        `id "${resolved.partId}" is already used by another node`,
      ),
    )
  }
  return resolved.id
}

function rgbaEqual(left: Rgba, right: Rgba): boolean {
  return (
    left[0] === right[0] &&
    left[1] === right[1] &&
    left[2] === right[2] &&
    left[3] === right[3]
  )
}

function vec3Equal(left: Vec3, right: Vec3): boolean {
  return left.x === right.x && left.y === right.y && left.z === right.z
}

function quaternionEqual(left: Quaternion, right: Quaternion): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.z === right.z &&
    left.w === right.w
  )
}

function negateQuaternion(value: Quaternion): Quaternion {
  return { x: -value.x, y: -value.y, z: -value.z, w: -value.w }
}

function findClip(
  document: ProjectDocument,
  clipId: string,
) {
  return document.clips.find((clip) => clip.id === clipId)
}

function findNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord | undefined {
  return (
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId)
  )
}

/**
 * Whether a supplied key is exactly the stored pose, or its sign-negated
 * quaternion equivalent. Comparisons are component-exact and use the same
 * full normalization as `setKey` so a raw and a normalized spelling both
 * count. Scale is compared by effective value, so an omitted scale matches a
 * stored rest scale and vice versa. The legacy transform normalizer is
 * deliberately not used here.
 */
function poseMatchesStoredKey(
  stored: { position: Vec3; rotation: Quaternion; scale?: Vec3 },
  command: { position: Vec3; rotation: Quaternion; scale?: Vec3 },
  restScale: Vec3,
): boolean {
  if (!vec3Equal(stored.position, command.position)) {
    return false
  }

  if (!vec3Equal(stored.scale ?? restScale, command.scale ?? restScale)) {
    return false
  }

  const normalized = normalizePoseQuaternion(command.rotation)
  const storedRotations = [
    stored.rotation,
    negateQuaternion(stored.rotation),
  ]
  for (const candidate of [normalized, command.rotation]) {
    if (storedRotations.some((rotation) => quaternionEqual(candidate, rotation))) {
      return true
    }
  }
  return false
}

/** Local-space bounds of a part mesh, or `null` when it has no vertices. */
function partBounds(
  part: PartRecord,
): { min: Vec3; max: Vec3 } | null {
  if (part.mesh.vertices.length === 0) {
    return null
  }

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  for (const vertex of part.mesh.vertices) {
    minX = Math.min(minX, vertex.position.x)
    minY = Math.min(minY, vertex.position.y)
    minZ = Math.min(minZ, vertex.position.z)
    maxX = Math.max(maxX, vertex.position.x)
    maxY = Math.max(maxY, vertex.position.y)
    maxZ = Math.max(maxZ, vertex.position.z)
  }

  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  }
}

function inspectionNode(
  node: GroupRecord | PartRecord,
  recipe?: AnnularRecipeRecord,
): SceneInspectionNode {
  const result: SceneInspectionNode = {
    id: node.id,
    name: node.name,
    parentGroupId: node.parentGroupId,
    position: cloneVec3(node.position),
    rotation: { ...node.rotation },
    scale: cloneVec3(node.scale),
    pivot: cloneVec3(node.pivot),
  }

  if ('mesh' in node) {
    const bounds = partBounds(node)
    if (bounds !== null) {
      result.bounds = bounds
    }
    if (recipe !== undefined) {
      result.recipe = {
        kind: recipe.kind,
        version: recipe.version,
        partId: recipe.partId,
        signature: recipe.signature,
        stale: annularPartSignature(node) !== recipe.signature,
      }
    }
  }

  return result
}

function inspectionFace(
  partId: string,
  face: Face,
  textureIds: ReadonlySet<string>,
): SceneInspectionFace {
  return {
    id: face.id,
    partId,
    baseColor: cloneRgba(face.baseColor),
    textureId: face.textureId,
    materialId: face.materialId ?? null,
    paintable: face.textureId !== null && textureIds.has(face.textureId),
  }
}

/** Fail one inspection query with a renderer-safe typed error. */
function failInspection(code: InspectionErrorCode, message: string): never {
  throw new InspectionError(code, message)
}

/**
 * A cursor from another revision cannot be resolved against this document.
 * Reject it before looking up the selected clip or offset.
 */
function requireCursorRevision(
  cursor: SceneInspectionCursor | undefined,
  revision: number,
): void {
  if (cursor !== undefined && cursor.revision !== revision) {
    failInspection('stale-revision', 'inspection cursor belongs to another revision')
  }
}

/** Resolve a page offset, rejecting an offset outside the current row set. */
function pageOffset(
  cursor: SceneInspectionCursor | undefined,
  rowCount: number,
): number {
  const offset = cursor?.offset ?? 0
  if (cursor !== undefined && offset >= rowCount) {
    failInspection(
      'invalid-arguments',
      'cursor offset is outside the current result set',
    )
  }
  return offset
}

/** Map the shared exporter eligibility onto the inspection wire shape. */
function inspectionLibraryEligibility(
  document: ProjectDocument,
  clip: ProjectDocument['clips'][number],
): SceneInspectionLibraryEligibility {
  const eligibility = evaluateSharedRigClipEligibility(document, clip)
  if (eligibility.eligible) {
    return { eligible: true }
  }
  return {
    eligible: false,
    reason: eligibility.reason!,
    ...(eligibility.nodeId !== undefined ? { nodeId: eligibility.nodeId } : {}),
  }
}

const utf8Encoder = new TextEncoder()

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length
}

interface MutableGroupCount {
  partCount: number
  groupCount: number
  faceCount: number
  paintableFaceCount: number
}

/**
 * Global scene totals counted directly from the document arrays, exactly as
 * the summary query reports them: face totals from array lengths and the
 * paintable total from each face's `textureId` against the texture set. No
 * inspection rows are built. Used by the opt-in compact edit result (the
 * changes path) so both always reconcile; the summary query accumulates the
 * same totals during its own single face pass instead of calling this.
 */
function sceneTotals(document: ProjectDocument): SceneSummaryTotals {
  const textureIds = new Set(document.textures.map((texture) => texture.id))
  let faceCount = 0
  let paintableFaceCount = 0
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      const textureId = face.textureId
      if (textureId !== null && textureIds.has(textureId)) {
        paintableFaceCount += 1
      }
    }
    faceCount += part.mesh.faces.length
  }
  return {
    partCount: document.parts.length,
    groupCount: document.groups.length,
    faceCount,
    paintableFaceCount,
    clipCount: document.clips.length,
    materialCount: document.materials?.length ?? 0,
  }
}

/**
 * Compact summary counted directly from the committed document arrays.
 *
 * No full-inspection rows are built: face totals come from array lengths
 * and the paintable total reads only each face's `textureId`, once per face
 * in the same pass that accumulates the direct-child group counters, so
 * {@link sceneTotals} is never re-scanned here. Group rows
 * carry direct-child counts in document order and are bounded by both the
 * shared 64-row page limit and {@link MAX_SUMMARY_GROUPS_PAGE_BYTES} of
 * serialized rows, so the first page stays small even with many groups.
 */
function inspectSummary(
  document: ProjectDocument,
  revision: number,
  generation: string,
  query: Extract<SceneInspectionQuery, { kind: 'summary' }>,
  selection: LiveEditorSelection,
): SummaryInspectionResult {
  requireCursorRevision(query.cursor, revision)
  const offset = pageOffset(query.cursor, document.groups.length)

  const textureIds = new Set(document.textures.map((texture) => texture.id))
  const countsByGroupId = new Map<string, MutableGroupCount>()
  for (const group of document.groups) {
    countsByGroupId.set(group.id, {
      partCount: 0,
      groupCount: 0,
      faceCount: 0,
      paintableFaceCount: 0,
    })
  }
  for (const group of document.groups) {
    if (group.parentGroupId !== null) {
      const parent = countsByGroupId.get(group.parentGroupId)
      if (parent !== undefined) {
        parent.groupCount += 1
      }
    }
  }

  // Single face pass (F08): scene totals accumulate alongside the
  // direct-child counters, including root and dangling-parent parts that
  // belong to no group row. `textureId` is read once per face.
  let totalFaceCount = 0
  let totalPaintableFaceCount = 0
  for (const part of document.parts) {
    let partPaintableFaceCount = 0
    for (const face of part.mesh.faces) {
      const textureId = face.textureId
      if (textureId !== null && textureIds.has(textureId)) {
        partPaintableFaceCount += 1
      }
    }
    totalFaceCount += part.mesh.faces.length
    totalPaintableFaceCount += partPaintableFaceCount
    if (part.parentGroupId !== null) {
      const parent = countsByGroupId.get(part.parentGroupId)
      if (parent !== undefined) {
        parent.partCount += 1
        parent.faceCount += part.mesh.faces.length
        parent.paintableFaceCount += partPaintableFaceCount
      }
    }
  }

  const groups: SceneInspectionGroupCount[] = []
  let groupsBytes = 0
  for (let index = offset; index < document.groups.length; index += 1) {
    if (groups.length >= MAX_INSPECTION_PAGE_ROWS) {
      break
    }
    const group = document.groups[index]
    const counts = countsByGroupId.get(group.id)!
    const row: SceneInspectionGroupCount = {
      groupId: group.id,
      parentGroupId: group.parentGroupId,
      partCount: counts.partCount,
      groupCount: counts.groupCount,
      faceCount: counts.faceCount,
      paintableFaceCount: counts.paintableFaceCount,
    }
    const rowBytes = utf8ByteLength(JSON.stringify(row))
    if (groups.length > 0 && groupsBytes + rowBytes > MAX_SUMMARY_GROUPS_PAGE_BYTES) {
      break
    }
    groups.push(row)
    groupsBytes += rowBytes
  }
  const nextOffset = offset + groups.length

  return {
    kind: 'summary',
    revision,
    projectName: document.name,
    generation,
    selection: {
      partCount: selection.partIds.length,
      groupCount: selection.groupIds.length,
      faceCount: selection.faceIds.length,
    },
    totals: {
      partCount: document.parts.length,
      groupCount: document.groups.length,
      faceCount: totalFaceCount,
      paintableFaceCount: totalPaintableFaceCount,
      clipCount: document.clips.length,
      materialCount: document.materials?.length ?? 0,
    },
    groups,
    nextCursor:
      nextOffset < document.groups.length
        ? { revision, offset: nextOffset }
        : null,
  }
}

/**
 * Stored group rows in document order with parent-local transforms and pivot.
 * Scope resolves by optional parent group id (direct children, or all
 * descendant subgroups when `includeDescendants` is true); rows are bounded by
 * the shared 64-row cap and {@link MAX_GROUPS_PAGE_BYTES} of serialized rows.
 * Read-only: returned transforms are clones.
 */
function inspectGroups(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'groups' }>,
): GroupsInspectionResult {
  requireCursorRevision(query.cursor, revision)
  const includeDescendants = query.includeDescendants === true

  let scoped: GroupRecord[]
  if (query.parentGroupId !== undefined) {
    const parent = document.groups.find(
      (candidate) => candidate.id === query.parentGroupId,
    )
    if (parent === undefined) {
      failInspection('unknown-group', `unknown group "${query.parentGroupId}"`)
    }
    if (includeDescendants) {
      const groupIds = new Set<string>([parent!.id])
      let expanded = true
      while (expanded) {
        expanded = false
        for (const candidate of document.groups) {
          if (
            candidate.parentGroupId !== null
            && groupIds.has(candidate.parentGroupId)
            && !groupIds.has(candidate.id)
          ) {
            groupIds.add(candidate.id)
            expanded = true
          }
        }
      }
      scoped = document.groups.filter(
        (candidate) => candidate.id !== parent!.id && groupIds.has(candidate.id),
      )
    } else {
      scoped = document.groups.filter(
        (candidate) => candidate.parentGroupId === parent!.id,
      )
    }
  } else {
    scoped = [...document.groups]
  }

  const offset = pageOffset(query.cursor, scoped.length)
  const items: GroupsInspectionResult['items'] = []
  let itemsBytes = 0
  for (let index = offset; index < scoped.length; index += 1) {
    if (items.length >= MAX_INSPECTION_PAGE_ROWS) {
      break
    }
    const candidate = scoped[index]
    const row: GroupsInspectionResult['items'][number] = {
      id: candidate.id,
      name: candidate.name,
      parentGroupId: candidate.parentGroupId,
      position: cloneVec3(candidate.position),
      rotation: cloneQuaternion(candidate.rotation),
      scale: cloneVec3(candidate.scale),
      pivot: cloneVec3(candidate.pivot),
    }
    const rowBytes = utf8ByteLength(JSON.stringify(row))
    if (
      items.length > 0
      && itemsBytes + rowBytes > MAX_GROUPS_PAGE_BYTES
    ) {
      break
    }
    items.push(row)
    itemsBytes += rowBytes
  }
  const nextOffset = offset + items.length
  return {
    kind: 'groups',
    revision,
    scope: {
      parentGroupId: query.parentGroupId ?? null,
      includeDescendants,
    },
    items,
    nextCursor:
      nextOffset < scoped.length
        ? { revision, offset: nextOffset }
        : null,
  }
}

/**
 * Compact paint-page relief summaries (7t3.8), one bounded page in
 * document order with the shared revision-pinned cursor. Rows never
 * carry source bytes: `authoredBytes` is the stored source length and
 * `runtimeNormalBytes` the decoded RGBA normals a lit page holds
 * (0 when flat, disabled, or strength 0). Referenced counts come from
 * one face pass over the document.
 */
function inspectReliefPages(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'relief-pages' }>,
): ReliefPagesInspectionResult {
  requireCursorRevision(query.cursor, revision)
  const offset = pageOffset(query.cursor, document.textures.length)

  const referencedByTexture = new Map<string, { parts: Set<string>; faces: number }>()
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId === null) continue
      let entry = referencedByTexture.get(face.textureId)
      if (entry === undefined) {
        entry = { parts: new Set<string>(), faces: 0 }
        referencedByTexture.set(face.textureId, entry)
      }
      entry.parts.add(part.id)
      entry.faces += 1
    }
  }

  let reliefPageCount = 0
  const rows: ReliefPageSummary[] = document.textures.map((texture) => {
    const layer = texture.normalMap
    if (layer !== undefined) reliefPageCount += 1
    const referenced = referencedByTexture.get(texture.id)
    const active =
      layer !== undefined && layer.enabled && layer.strength > 0
    return {
      textureId: texture.id,
      // TextureRecord carries no display name; imported pages expose
      // their source name, atlas pages fall back to the stable id.
      name: texture.source?.name ?? texture.id,
      width: texture.width,
      height: texture.height,
      sourceKind: layer?.kind ?? 'none',
      enabled: layer?.enabled ?? null,
      strength: layer?.strength ?? null,
      referencedPartCount: referenced?.parts.size ?? 0,
      referencedFaceCount: referenced?.faces ?? 0,
      authoredBytes: layer?.sourceBytes.length ?? 0,
      runtimeNormalBytes: active ? texture.width * texture.height * 4 : 0,
      colorBytes: texture.width * texture.height * 4,
    }
  })

  const pages: ReliefPageSummary[] = []
  let pageBytes = 0
  for (let index = offset; index < rows.length; index += 1) {
    if (pages.length >= MAX_INSPECTION_PAGE_ROWS) {
      break
    }
    const row = rows[index]!
    const rowBytes = utf8ByteLength(JSON.stringify(row))
    if (pages.length > 0 && pageBytes + rowBytes > MAX_RELIEF_PAGES_PAGE_BYTES) {
      break
    }
    pages.push(row)
    pageBytes += rowBytes
  }
  const nextOffset = offset + pages.length

  return {
    kind: 'relief-pages',
    revision,
    pages,
    totalPageCount: document.textures.length,
    reliefPageCount,
    nextCursor:
      nextOffset < rows.length ? { revision, offset: nextOffset } : null,
  }
}

/** Stored clip page. Clip ordering is the document order. */
function inspectClips(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'clips' }>,
): ClipsInspectionResult {
  const cursor = query.cursor
  requireCursorRevision(cursor, revision)
  const offset = pageOffset(cursor, document.clips.length)
  const page = document.clips.slice(
    offset,
    offset + MAX_INSPECTION_PAGE_ROWS,
  )
  const items: SceneInspectionClip[] = page.map((clip) => {
    const closure = clip.loop ? evaluateLoopClosure(document, clip) : null
    const row: SceneInspectionClip = {
      clipId: clip.id,
      name: clip.name,
      endFrame: clip.endFrame,
      loop: clip.loop,
      trackCount: clip.tracks.length,
      loopClosed: closure === null ? null : closure.closed,
      loopMismatches: (closure?.mismatches ?? []).map((mismatch) => ({
        nodeId: mismatch.nodeId,
        nodeName: mismatch.nodeName,
        position: mismatch.position,
        rotation: mismatch.rotation,
        scale: mismatch.scale,
      })),
    }
    if (query.includeLibraryEligibility === true) {
      row.libraryEligibility = inspectionLibraryEligibility(document, clip)
    }
    return row
  })
  const nextOffset = offset + items.length

  return {
    kind: 'clips',
    revision,
    fps: ANIMATION_FPS,
    items,
    nextCursor:
      nextOffset < document.clips.length
        ? { revision, offset: nextOffset }
        : null,
  }
}

/**
 * Page named camera records (R15) with the shared inspection cursor:
 * revision-pinned offset paging, stale cursors reject via
 * requireCursorRevision. Rows resolve effective pose/lens defaults
 * (up +Y, projection from lens fields, perspective FOV 45) mirroring
 * the fixed-camera render request. `isDefault` mirrors the committed
 * startup selection (`presentation.defaultCameraId`, R08): exactly one
 * row is true when the stored id names a saved camera; a missing or
 * dangling id yields no default row.
 */
function inspectCameras(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'cameras' }>,
): CamerasInspectionResult {
  const cursor = query.cursor
  requireCursorRevision(cursor, revision)
  const cameras = namedCameras(document)
  const defaultCameraId = document.presentation?.defaultCameraId
  const offset = pageOffset(cursor, cameras.length)
  const items = cameras
    .slice(offset, offset + MAX_INSPECTION_PAGE_ROWS)
    .map((camera) => {
      const projection =
        camera.projection ??
        (camera.orthoHeight !== undefined ? 'orthographic' : 'perspective')
      return {
        id: camera.id,
        name: camera.name,
        position: { ...camera.position },
        target: { ...camera.target },
        up: camera.up === undefined ? { x: 0, y: 1, z: 0 } : { ...camera.up },
        projection,
        fovDegrees:
          projection === 'perspective'
            ? (camera.fovDegrees ?? 45)
            : null,
        orthoHeight:
          projection === 'orthographic' ? (camera.orthoHeight ?? null) : null,
        isDefault: defaultCameraId !== undefined && camera.id === defaultCameraId,
      }
    })
  const nextOffset = offset + items.length
  return {
    kind: 'cameras',
    revision,
    items,
    nextCursor:
      nextOffset < cameras.length ? { revision, offset: nextOffset } : null,
  }
}

/** Clone an sRGB byte triple so a reply never aliases stored colour arrays. */
function cloneColorBytes(
  color: readonly [number, number, number],
): [number, number, number] {
  return [color[0], color[1], color[2]]
}

/** Clone one point-light record (colour tuple and position object copied). */
function clonePointLight(light: PointLightRecord): PointLightRecord {
  return {
    id: light.id,
    color: cloneColorBytes(light.color),
    position: cloneVec3(light.position),
    intensity: light.intensity,
    range: light.range,
  }
}

/**
 * Normalize a key-light direction for the effective lighting snapshot.
 * A missing or degenerate authored direction falls back to the
 * normalized legacy key direction, mirroring `resolveLightingRig`.
 */
function normalizedLightingDirection(
  direction: Vec3 | undefined,
): Vec3 {
  const fallback = {
    x: DITHER_LIGHT_DIRECTION[0],
    y: DITHER_LIGHT_DIRECTION[1],
    z: DITHER_LIGHT_DIRECTION[2],
  }
  const source = direction ?? fallback
  const length = Math.hypot(source.x, source.y, source.z)
  if (!Number.isFinite(length) || length === 0) {
    const fallbackLength = Math.hypot(fallback.x, fallback.y, fallback.z)
    return {
      x: fallback.x / fallbackLength,
      y: fallback.y / fallbackLength,
      z: fallback.z / fallbackLength,
    }
  }
  return {
    x: source.x / length,
    y: source.y / length,
    z: source.z / length,
  }
}

/**
 * Compact committed lighting snapshot (M01): authored records cloned
 * present-only, effective rig resolved over the legacy defaults.
 * Reads only `document.presentation` — no geometry is scanned, so the
 * reply size is bounded by the light list regardless of scene size.
 * Every nested array/object is a fresh clone: mutating the reply
 * cannot reach the committed document.
 */
function inspectLighting(
  document: ProjectDocument,
  revision: number,
): LightingInspectionResult {
  const presentation = document.presentation

  const authored: LightingInspectionResult['authored'] = {
    ...(presentation?.ditheredLighting === undefined
      ? {}
      : { ditheredLighting: presentation.ditheredLighting }),
    ...(presentation?.grain === undefined
      ? {}
      : {
          grain: {
            cellPx: presentation.grain.cellPx,
            strength: presentation.grain.strength,
            bands: presentation.grain.bands,
          },
        }),
    ...(presentation?.directionSpace === undefined
      ? {}
      : { directionSpace: presentation.directionSpace }),
    ...(presentation?.ambient === undefined
      ? {}
      : {
          ambient: {
            color: cloneColorBytes(presentation.ambient.color),
            intensity: presentation.ambient.intensity,
          },
        }),
    ...(presentation?.directional === undefined
      ? {}
      : {
          directional: {
            color: cloneColorBytes(presentation.directional.color),
            intensity: presentation.directional.intensity,
            direction: cloneVec3(presentation.directional.direction),
          },
        }),
    ...(presentation?.pointLights === undefined
      ? {}
      : { pointLights: presentation.pointLights.map(clonePointLight) }),
    ...(presentation?.glow === undefined
      ? {}
      : { glow: presentation.glow }),
  }

  const direction = normalizedLightingDirection(
    presentation?.directional?.direction,
  )
  const effective: LightingInspectionResult['effective'] = {
    enabled: presentation?.ditheredLighting ?? true,
    grain:
      presentation?.grain === undefined
        ? null
        : {
            cellPx: presentation.grain.cellPx,
            strength: presentation.grain.strength,
            bands: presentation.grain.bands,
          },
    space: presentation?.directionSpace ?? 'world',
    direction: { ...direction },
    directional: {
      color:
        presentation?.directional === undefined
          ? [255, 255, 255]
          : cloneColorBytes(presentation.directional.color),
      intensity: presentation?.directional?.intensity ?? 1,
      direction: { ...direction },
    },
    ambient: {
      color:
        presentation?.ambient === undefined
          ? [255, 255, 255]
          : cloneColorBytes(presentation.ambient.color),
      intensity: presentation?.ambient?.intensity ?? 0,
    },
    ambientFloor:
      presentation?.ambient === undefined ? DITHER_AMBIENT_FLOOR : 0,
    pointLights: (presentation?.pointLights ?? [])
      .slice(0, MAX_POINT_LIGHTS)
      .map(clonePointLight),
    glow: presentation?.glow ?? false,
  }

  return { kind: 'lighting', revision, authored, effective }
}

/** Deep-copy one rest-layout diagnostic onto the inspection wire shape. */
function inspectionSharedRigDiagnostic(
  diagnostic: SharedRigDiagnostic,
): SharedRigDiagnostic {
  const cloneValue = (
    value: SharedRigDiagnostic['expected'],
  ): SharedRigDiagnostic['expected'] => {
    if (value === null || value === undefined || typeof value === 'string') {
      return value
    }
    return 'w' in value ? cloneQuaternion(value) : cloneVec3(value)
  }
  const result: SharedRigDiagnostic = {
    kind: diagnostic.kind,
    bindingName: diagnostic.bindingName,
    groupId: diagnostic.groupId,
    message: diagnostic.message,
  }
  if (diagnostic.field !== undefined) {
    result.field = diagnostic.field
  }
  if ('expected' in diagnostic) {
    result.expected = cloneValue(diagnostic.expected)
  }
  if ('actual' in diagnostic) {
    result.actual = cloneValue(diagnostic.actual)
  }
  return result
}

/**
 * Fallback carrier paths for a structurally invalid declaration whose parent
 * chain cycles, so inspection can still report `changed` instead of throwing
 * the exporter's cycle error. Valid declarations always use
 * {@link sharedRigControlPaths}.
 */
function fallbackSharedRigPaths(
  definition: NonNullable<ProjectDocument['sharedRig']>,
): SharedRigControlExportPath[] {
  const byGroupId = new Map(
    definition.controls.map((control) => [control.groupId, control] as const),
  )
  const containerName = sharedRigContainerName(definition)
  return definition.controls.map((control) => {
    const chain: SharedRigControl[] = []
    const seen = new Set<string>()
    let current: SharedRigControl | undefined = control
    while (current !== undefined && !seen.has(current.groupId)) {
      seen.add(current.groupId)
      chain.unshift(current)
      current =
        current.parentGroupId === null
          ? undefined
          : byGroupId.get(current.parentGroupId)
    }
    const segments = [containerName]
    chain.forEach((ancestor, index) => {
      segments.push(sharedRigPivotName(ancestor))
      if (index < chain.length - 1) {
        segments.push(sharedRigContentsName(ancestor))
      }
    })
    return {
      groupId: control.groupId,
      bindingName: control.bindingName,
      parentGroupId: control.parentGroupId,
      containerName,
      pivotName: sharedRigPivotName(control),
      contentsName: sharedRigContentsName(control),
      path: segments.join('/'),
      rest: {
        position: cloneVec3(control.rest.position),
        rotation: cloneQuaternion(control.rest.rotation),
        scale: cloneVec3(control.rest.scale),
        pivot: cloneVec3(control.rest.pivot),
      },
    }
  })
}

/**
 * Declared Shared Rig page: readiness, canonical carrier paths, recorded rest
 * poses and per-control diagnostics, all derived from the same helpers as the
 * exporter. Controls are paged in captured tree order.
 */
function inspectSharedRig(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'shared-rig' }>,
): SharedRigInspectionResult {
  requireCursorRevision(query.cursor, revision)

  const definition = document.sharedRig
  if (definition === undefined) {
    pageOffset(query.cursor, 0)
    return {
      kind: 'shared-rig',
      revision,
      rig: null,
      items: [],
      nextCursor: null,
    }
  }

  const compatibility = evaluateSharedRigCompatibility(document)!
  const structurallyValid =
    validateSharedRigDefinition(definition).length === 0
  const status =
    structurallyValid && compatibility.status === 'compatible'
      ? 'compatible'
      : 'changed'

  let paths: SharedRigControlExportPath[]
  try {
    paths = sharedRigControlPaths(definition)
  } catch {
    paths = fallbackSharedRigPaths(definition)
  }
  const pathByGroupId = new Map(
    paths.map((entry) => [entry.groupId, entry] as const),
  )

  const diagnosticsByGroupId = new Map<string, SharedRigDiagnostic[]>()
  for (const diagnostic of compatibility.diagnostics) {
    const rows = diagnosticsByGroupId.get(diagnostic.groupId) ?? []
    rows.push(inspectionSharedRigDiagnostic(diagnostic))
    diagnosticsByGroupId.set(diagnostic.groupId, rows)
  }

  const offset = pageOffset(query.cursor, definition.controls.length)
  const page = definition.controls.slice(
    offset,
    offset + MAX_INSPECTION_PAGE_ROWS,
  )
  const items: SceneInspectionSharedRigControl[] = page.map((control) => {
    const entry = pathByGroupId.get(control.groupId)!
    return {
      groupId: control.groupId,
      parentGroupId: control.parentGroupId,
      bindingName: control.bindingName,
      path: entry.path,
      rest: {
        position: cloneVec3(control.rest.position),
        rotation: cloneQuaternion(control.rest.rotation),
        scale: cloneVec3(control.rest.scale),
        pivot: cloneVec3(control.rest.pivot),
      },
      diagnostics: diagnosticsByGroupId.get(control.groupId) ?? [],
    }
  })
  const nextOffset = offset + items.length

  return {
    kind: 'shared-rig',
    revision,
    rig: {
      rootGroupId: definition.rootGroupId,
      exportNamespace: definition.exportNamespace,
      controlCount: definition.controls.length,
      status,
    },
    items,
    nextCursor:
      nextOffset < definition.controls.length
        ? { revision, offset: nextOffset }
        : null,
  }
}

/**
 * Stored track order, then ascending frame. Iteration stops after the
 * requested page so one page does not flatten every key in the clip.
 *
 * Optional `nodeId` filtering precedes counting and offsets, so cursor
 * offsets address only matching rows. `includeDescendants` folds a group's
 * descendant groups and parts into the filter; missing filtered node ids
 * reject `unknown-node`. Filtered rows report `authoredScale`; unfiltered
 * rows keep the legacy response and row shape.
 */
function inspectKeys(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'keys' }>,
): KeysInspectionResult {
  requireCursorRevision(query.cursor, revision)

  const clip = findClip(document, query.clipId)
  if (clip === undefined) {
    failInspection('unknown-clip', 'unknown clip')
  }

  const filtered = query.nodeId !== undefined
  let targetNodeIds: Set<string> | null = null
  if (filtered) {
    const target = findNode(document, query.nodeId!)
    if (target === undefined) {
      failInspection('unknown-node', `unknown node "${query.nodeId}"`)
    }
    targetNodeIds = new Set<string>([target!.id])
    if (
      query.includeDescendants === true
      && !('mesh' in target!)
    ) {
      const groupIds = new Set<string>([target!.id])
      let expanded = true
      while (expanded) {
        expanded = false
        for (const candidate of document.groups) {
          if (
            candidate.parentGroupId !== null
            && groupIds.has(candidate.parentGroupId)
            && !groupIds.has(candidate.id)
          ) {
            groupIds.add(candidate.id)
            expanded = true
          }
        }
      }
      for (const groupId of groupIds) {
        targetNodeIds.add(groupId)
      }
      for (const candidate of document.parts) {
        if (
          candidate.parentGroupId !== null
          && groupIds.has(candidate.parentGroupId)
        ) {
          targetNodeIds.add(candidate.id)
        }
      }
    }
  }

  let rowCount = 0
  for (const track of clip.tracks) {
    if (targetNodeIds !== null && !targetNodeIds.has(track.nodeId)) {
      continue
    }
    rowCount += track.keys.length
  }
  const offset = pageOffset(query.cursor, rowCount)

  const items: SceneInspectionKey[] = []
  let row = 0
  for (const track of clip.tracks) {
    if (targetNodeIds !== null && !targetNodeIds.has(track.nodeId)) {
      continue
    }
    for (const key of track.keys) {
      if (row < offset) {
        row += 1
        continue
      }
      if (items.length === MAX_INSPECTION_PAGE_ROWS) {
        break
      }
      items.push({
        nodeId: track.nodeId,
        frame: key.frame,
        position: cloneVec3(key.position),
        rotation: cloneQuaternion(key.rotation),
        scale: cloneVec3(
          key.scale ?? findNode(document, track.nodeId)?.scale ?? UNIT_SCALE,
        ),
        ...(filtered ? { authoredScale: key.scale !== undefined } : {}),
      })
      row += 1
    }
    if (items.length === MAX_INSPECTION_PAGE_ROWS) {
      break
    }
  }

  const nextOffset = offset + items.length
  return {
    kind: 'keys',
    revision,
    clipId: clip.id,
    items,
    nextCursor:
      nextOffset < rowCount ? { revision, offset: nextOffset } : null,
  }
}

/** Texture identity and paint rectangle for one face, without buffers or UVs. */
function inspectUvLayout(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'uv-layout' }>,
): UvLayoutInspectionResult {
  requireCursorRevision(query.cursor, revision)
  const analysis = analyzeUvLayout(document, query.textureId)
  if (analysis === null) {
    failInspection('missing-texture', 'missing texture')
  }
  const offset = pageOffset(query.cursor, analysis.faces.length)
  const faces = analysis.faces.slice(offset, offset + MAX_INSPECTION_PAGE_ROWS)
  const nextOffset = offset + faces.length
  return {
    kind: 'uv-layout',
    revision,
    textureId: analysis.textureId,
    width: analysis.width,
    height: analysis.height,
    layout: analysis.layout,
    digest: analysis.digest,
    totals: analysis.totals,
    faces,
    overlaps: analysis.overlaps,
    nextCursor:
      nextOffset < analysis.faces.length
        ? { revision, offset: nextOffset }
        : null,
  }
}

function inspectAssetCheck(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'asset-check' }>,
): AssetCheckInspectionResult {
  let result: ReturnType<typeof analyzeAsset>
  try {
    result = analyzeAsset(document, query.rootGroupId, query.limits ?? {})
  } catch (error) {
    if (error instanceof AssetCheckError) {
      failInspection(error.code, error.message)
    }
    throw error
  }
  return {
    kind: 'asset-check',
    revision,
    rootGroupId: result.rootGroupId,
    assetId: result.assetId,
    pass: result.pass,
    checks: result.checks,
    diagnostics: result.diagnostics,
  }
}

function inspectSheetLayoutType(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'sheet-layout' }>,
): SheetLayoutInspectionResult {
  const texture = document.textures.find(
    (candidate) => candidate.id === query.textureId,
  )
  if (texture === undefined) {
    failInspection('missing-texture', 'missing texture')
  }
  return {
    kind: 'sheet-layout',
    revision,
    textureId: texture.id,
    layout:
      texture.layout === undefined
        ? null
        : {
            regions: texture.layout.regions.map((region) => ({ ...region })),
            locked: texture.layout.locked,
          },
    digest: sheetLayoutDigest(document, texture.id),
  }
}

function inspectFacePaint(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'face-paint' }>,
): FacePaintInspectionResult {
  let faceId = query.faceId
  if (query.faceRef !== undefined) {
    const { partId, name } = query.faceRef
    const lookup = lookupFaceRef(document, query.faceRef)
    if (lookup.status === 'missing-part') {
      failInspection(
        'unknown-part',
        lookup.isGroup ? `"${partId}" is a group, not a part` : `unknown part "${partId}"`,
      )
    }
    if (lookup.status === 'missing-face') {
      failInspection('unknown-face', `part "${partId}" has no face named "${name}"`)
    }
    if (lookup.status === 'ambiguous') {
      failInspection(
        'unknown-face',
        `ambiguous face name "${name}" on part "${partId}" matches ${lookup.count} faces`,
      )
    }
    faceId = lookup.faceId
  }
  const located = locateFace(document, faceId!)
  if (located === null) {
    failInspection('unknown-face', 'unknown face')
  }

  const face = located.face
  const partId = document.parts[located.partIndex].id

  if (face.textureId === null) {
    return {
      kind: 'face-paint',
      revision,
      faceId: face.id,
      partId,
      texture: null,
      paintBounds: null,
    }
  }

  const texture = document.textures.find(
    (candidate) => candidate.id === face.textureId,
  )
  if (texture === undefined) {
    failInspection('missing-texture', 'missing texture')
  }

  const kind: SceneInspectionTextureKind = isImportedTexture(texture)
    ? 'imported'
    : isProjectAtlasTexture(texture)
      ? 'atlas'
      : 'legacy-slot'
  const textureResult: SceneInspectionTexture = {
    textureId: texture.id,
    width: texture.width,
    height: texture.height,
    kind,
    slot: kind === 'atlas' ? face.slot : null,
  }
  const bounds = facePaintBounds(texture, face)

  return {
    kind: 'face-paint',
    revision,
    faceId: face.id,
    partId,
    texture: textureResult,
    paintBounds:
      bounds === null
        ? null
        : {
            x: bounds.x,
            y: bounds.y,
            width: bounds.width,
            height: bounds.height,
          },
  }
}

/**
 * One part's topology page: vertices in mesh order, canonical edges from
 * the shared mesh adjacency, or face loops with their authored shading and
 * sidedness flags in mesh order. Rows are cloned so mutating a returned
 * page cannot reach the committed mesh.
 */
function inspectPartTopology(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'part-topology' }>,
): PartTopologyInspectionResult {
  requireCursorRevision(query.cursor, revision)

  const part = document.parts.find((candidate) => candidate.id === query.partId)
  if (part === undefined) {
    failInspection('unknown-part', 'unknown part')
  }

  const mesh = part.mesh

  if (query.element === 'vertices') {
    const offset = pageOffset(query.cursor, mesh.vertices.length)
    const items: SceneInspectionVertex[] = mesh.vertices
      .slice(offset, offset + MAX_INSPECTION_PAGE_ROWS)
      .map((vertex) => ({
        vertexId: vertex.id,
        position: cloneVec3(vertex.position),
      }))
    const nextOffset = offset + items.length
    return {
      kind: 'part-topology',
      revision,
      partId: part.id,
      element: 'vertices',
      items,
      nextCursor:
        nextOffset < mesh.vertices.length
          ? { revision, offset: nextOffset }
          : null,
    }
  }

  if (query.element === 'edges') {
    const adjacency = getMeshAdjacency(mesh)
    const positionByVertexId = new Map(
      mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
    )
    const offset = pageOffset(query.cursor, adjacency.edges.length)
    const items: SceneInspectionTopologyEdge[] = adjacency.edges
      .slice(offset, offset + MAX_INSPECTION_PAGE_ROWS)
      .map((edge) => {
        const first = positionByVertexId.get(edge.vertexIds[0])!
        const second = positionByVertexId.get(edge.vertexIds[1])!
        return {
          vertexIds: [edge.vertexIds[0], edge.vertexIds[1]],
          faceIds: [...edge.faceIds],
          length: Math.hypot(
            first.x - second.x,
            first.y - second.y,
            first.z - second.z,
          ),
        }
      })
    const nextOffset = offset + items.length
    return {
      kind: 'part-topology',
      revision,
      partId: part.id,
      element: 'edges',
      items,
      nextCursor:
        nextOffset < adjacency.edges.length
          ? { revision, offset: nextOffset }
          : null,
    }
  }

  const offset = pageOffset(query.cursor, mesh.faces.length)
  const items: SceneInspectionTopologyFace[] = mesh.faces
    .slice(offset, offset + MAX_INSPECTION_PAGE_ROWS)
    .map((face) => ({
      faceId: face.id,
      vertexIds: [...face.vertexIds],
      smoothShading: isFaceSmoothShading(face),
      twoSided: isFaceTwoSided(face),
      effectivelyTwoSided: isEffectivelyTwoSided(face, mesh),
    }))
  const nextOffset = offset + items.length
  return {
    kind: 'part-topology',
    revision,
    partId: part.id,
    element: 'faces',
    items,
    nextCursor:
      nextOffset < mesh.faces.length
        ? { revision, offset: nextOffset }
        : null,
  }
}

/** Group ids in the subtree rooted at `rootGroupId` (inclusive), cycle-safe. */
function descendantGroupIds(
  document: ProjectDocument,
  rootGroupId: string,
): Set<string> {
  const childrenByParentId = new Map<string, string[]>()
  for (const group of document.groups) {
    if (group.parentGroupId !== null) {
      const siblings = childrenByParentId.get(group.parentGroupId) ?? []
      siblings.push(group.id)
      childrenByParentId.set(group.parentGroupId, siblings)
    }
  }
  const result = new Set<string>()
  const stack = [rootGroupId]
  while (stack.length > 0) {
    const groupId = stack.pop()!
    if (result.has(groupId)) {
      continue
    }
    result.add(groupId)
    for (const childId of childrenByParentId.get(groupId) ?? []) {
      stack.push(childId)
    }
  }
  return result
}

interface ScopedPartQuery {
  groupId?: string
  partId?: string
  includeDescendants?: boolean
}

/**
 * Parts named by one scoped query, in document order. Scope resolution reads
 * only part ids and parent links: no mesh or face fields are touched, so an
 * unscoped part's faces are never read. An unknown part scope is
 * `unknown-part` (including a group id) and an unknown group scope is
 * `unknown-group` (including a part id); a valid scope with no parts simply
 * resolves to an empty list. Group scopes are direct children unless
 * `includeDescendants` folds in the whole subtree.
 */
function resolveScopedParts(
  document: ProjectDocument,
  query: ScopedPartQuery,
): PartRecord[] {
  if (query.partId !== undefined) {
    const part = document.parts.find((candidate) => candidate.id === query.partId)
    if (part === undefined) {
      failInspection('unknown-part', 'unknown part')
    }
    return [part]
  }
  if (query.groupId !== undefined) {
    const group = document.groups.find((candidate) => candidate.id === query.groupId)
    if (group === undefined) {
      failInspection('unknown-group', 'unknown group')
    }
    if (query.includeDescendants === true) {
      const groupIds = descendantGroupIds(document, query.groupId)
      return document.parts.filter(
        (part) => part.parentGroupId !== null && groupIds.has(part.parentGroupId),
      )
    }
    return document.parts.filter((part) => part.parentGroupId === query.groupId)
  }
  return [...document.parts]
}

/** Normalized scope echoed on scoped parts and faces results. */
function scopedEcho(query: ScopedPartQuery) {
  return {
    groupId: query.groupId ?? null,
    partId: query.partId ?? null,
    includeDescendants: query.includeDescendants ?? false,
  }
}

/**
 * One projected part row. Only requested fields are read from the part;
 * `bounds` (the only field that inspects the mesh) is computed only when
 * requested, and omitted for a vertex-less part as in full inspection.
 */
function scopedPartRow(
  part: PartRecord,
  fields: ReadonlySet<string>,
): SceneInspectionPartRow {
  const row: SceneInspectionPartRow = { id: part.id }
  if (fields.has('name')) {
    row.name = part.name
  }
  if (fields.has('parentGroupId')) {
    row.parentGroupId = part.parentGroupId
  }
  if (fields.has('position')) {
    row.position = cloneVec3(part.position)
  }
  if (fields.has('rotation')) {
    row.rotation = { ...part.rotation }
  }
  if (fields.has('scale')) {
    row.scale = cloneVec3(part.scale)
  }
  if (fields.has('pivot')) {
    row.pivot = cloneVec3(part.pivot)
  }
  if (fields.has('bounds')) {
    const bounds = partBounds(part)
    if (bounds !== null) {
      row.bounds = bounds
    }
  }
  return row
}

/**
 * One projected face row. Only `id` plus requested fields are read from the
 * face; `paintable` consults the prebuilt texture-id set only when requested.
 */
function scopedFaceRow(
  partId: string,
  face: Face,
  fields: ReadonlySet<string>,
  textureIds: ReadonlySet<string> | null,
): SceneInspectionFaceRow {
  const row: SceneInspectionFaceRow = { id: face.id, partId }
  if (fields.has('baseColor')) {
    row.baseColor = cloneRgba(face.baseColor)
  }
  if (fields.has('materialId')) {
    row.materialId = face.materialId ?? null
  }
  const wantsTextureId = fields.has('textureId')
  const wantsPaintable = fields.has('paintable')
  if (wantsTextureId || wantsPaintable) {
    const textureId = face.textureId
    if (wantsTextureId) {
      row.textureId = textureId
    }
    if (wantsPaintable) {
      row.paintable = textureId !== null && textureIds!.has(textureId)
    }
  }
  return row
}

/**
 * Scoped parts page in document order. Scope resolution and counting read
 * only part ids and parent links; mesh data is touched only for `bounds` on
 * rows actually returned.
 */
function inspectParts(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'parts' }>,
): PartsInspectionResult {
  requireCursorRevision(query.cursor, revision)
  const scoped = resolveScopedParts(document, query)
  const offset = pageOffset(query.cursor, scoped.length)
  const fields = new Set<string>(query.fields ?? PART_INSPECTION_FIELDS)

  const items: SceneInspectionPartRow[] = []
  let itemsBytes = 0
  for (let index = offset; index < scoped.length; index += 1) {
    if (items.length >= MAX_INSPECTION_PAGE_ROWS) {
      break
    }
    const row = scopedPartRow(scoped[index], fields)
    const rowBytes = utf8ByteLength(JSON.stringify(row))
    if (items.length > 0 && itemsBytes + rowBytes > MAX_PARTS_FACES_PAGE_BYTES) {
      break
    }
    items.push(row)
    itemsBytes += rowBytes
  }
  const nextOffset = offset + items.length

  return {
    kind: 'parts',
    revision,
    scope: scopedEcho(query),
    items,
    nextCursor:
      nextOffset < scoped.length ? { revision, offset: nextOffset } : null,
  }
}

/**
 * Scoped faces page in document order (parts in document order, then mesh
 * order). Totals and skipping use face-array lengths of scoped parts only;
 * face fields are read only for rows on the returned page, so unrelated
 * parts' faces are never touched.
 */
function inspectFaces(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'faces' }>,
): FacesInspectionResult {
  requireCursorRevision(query.cursor, revision)
  const scoped = resolveScopedParts(document, query)

  let total = 0
  for (const part of scoped) {
    total += part.mesh.faces.length
  }
  const offset = pageOffset(query.cursor, total)
  const fields = new Set<string>(query.fields ?? FACE_INSPECTION_FIELDS)
  const textureIds = fields.has('paintable')
    ? new Set(document.textures.map((texture) => texture.id))
    : null

  const items: SceneInspectionFaceRow[] = []
  let itemsBytes = 0
  let skip = offset
  pageLoop: for (const part of scoped) {
    const faces = part.mesh.faces
    if (skip >= faces.length) {
      skip -= faces.length
      continue
    }
    const start = skip
    skip = 0
    for (let index = start; index < faces.length; index += 1) {
      if (items.length >= MAX_INSPECTION_PAGE_ROWS) {
        break pageLoop
      }
      const row = scopedFaceRow(part.id, faces[index], fields, textureIds)
      const rowBytes = utf8ByteLength(JSON.stringify(row))
      if (items.length > 0 && itemsBytes + rowBytes > MAX_PARTS_FACES_PAGE_BYTES) {
        break pageLoop
      }
      items.push(row)
      itemsBytes += rowBytes
    }
  }
  const nextOffset = offset + items.length

  return {
    kind: 'faces',
    revision,
    scope: scopedEcho(query),
    items,
    nextCursor: nextOffset < total ? { revision, offset: nextOffset } : null,
  }
}

/** Absolute tolerance for geometry-query world AABB containment/overlap. */
const GEOMETRY_AABB_EPS = 1e-9

interface GeometryPartCounts {
  polygonCount: number
  triangleCount: number
  vertexCount: number
  uniqueEdgeCount: number
}

/**
 * Per-part geometry counts from the local mesh only. Triangles use the
 * fan-equivalent `max(0, vertexCount - 2)` per face, matching the GLB
 * exporter's triangulation of simple polygons; unique edges reuse the
 * shared mesh adjacency (per-part undirected vertex-id dedupe only).
 */
function geometryPartCounts(part: PartRecord): GeometryPartCounts {
  let triangleCount = 0
  for (const face of part.mesh.faces) {
    triangleCount += Math.max(0, face.vertexIds.length - 2)
  }
  return {
    polygonCount: part.mesh.faces.length,
    triangleCount,
    vertexCount: part.mesh.vertices.length,
    uniqueEdgeCount: getMeshAdjacency(part.mesh).edges.length,
  }
}

function geometryNumberKey(value: number): string {
  return Object.is(value, -0) ? '-0' : String(value)
}

/**
 * Full local-mesh signature for duplicate detection: exact vertex
 * positions in mesh order, then each face loop as vertex indices (unknown
 * ids keep their id), plus authored smooth-shading/two-sided flags.
 * Base colour, texture mapping, material, ids, names and transforms are
 * excluded by design; see {@link GeometryDuplicateCandidate}.
 */
function geometryMeshSignature(part: PartRecord): string {
  const indexByVertexId = new Map(
    part.mesh.vertices.map((vertex, index) => [vertex.id, index] as const),
  )
  const vertices = part.mesh.vertices
    .map(
      (vertex) =>
        `${geometryNumberKey(vertex.position.x)},${geometryNumberKey(vertex.position.y)},${geometryNumberKey(vertex.position.z)}`,
    )
    .join(';')
  const faces = part.mesh.faces
    .map((face) => {
      const loop = face.vertexIds
        .map((vertexId) => {
          const index = indexByVertexId.get(vertexId)
          return index === undefined ? `?${vertexId}` : String(index)
        })
        .join('.')
      const shading = isFaceSmoothShading(face) ? 's' : 'f'
      const sidedness = isFaceTwoSided(face) ? 't' : 'o'
      return `${loop}#${shading}${sidedness}`
    })
    .join(';')
  return `v[${vertices}]f[${faces}]`
}

/** Short deterministic FNV-1a hash (8 hex chars) of a duplicate signature. */
function geometrySignatureHash(signature: string): string {
  let hash = 2166136261
  for (let index = 0; index < signature.length; index += 1) {
    hash ^= signature.charCodeAt(index)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

interface GeometryWorldPart {
  entryIndex: number
  part: PartRecord
  min: Vec3
  max: Vec3
  volume: number
  sphereCenter: Vec3
  sphereRadius: number
  containers: { containerIndex: number; containment: 'aabb' | 'sphere-in-aabb' }[]
  intersecting: Set<number>
}

/**
 * Rest-pose world AABB (parent chain composed, animation keys ignored)
 * and the AABB-centre bounding sphere through the farthest world vertex.
 * Returns null for a vertex-less part, which can neither contain nor be
 * enclosed. Mirrors the world-bounds derivation in sceneIntersections.
 */
function geometryWorldPart(
  entryIndex: number,
  part: PartRecord,
  document: ProjectDocument,
  groupsById: ReadonlyMap<string, GroupRecord>,
): GeometryWorldPart | null {
  if (part.mesh.vertices.length === 0) {
    return null
  }
  const matrix = createPartWorldMatrix(part, document, undefined, groupsById)
  const min: Vec3 = { x: Infinity, y: Infinity, z: Infinity }
  const max: Vec3 = { x: -Infinity, y: -Infinity, z: -Infinity }
  const points: Vec3[] = []
  for (const vertex of part.mesh.vertices) {
    const point = new THREE.Vector3(
      vertex.position.x,
      vertex.position.y,
      vertex.position.z,
    ).applyMatrix4(matrix)
    const vec = { x: point.x, y: point.y, z: point.z }
    points.push(vec)
    min.x = Math.min(min.x, vec.x)
    min.y = Math.min(min.y, vec.y)
    min.z = Math.min(min.z, vec.z)
    max.x = Math.max(max.x, vec.x)
    max.y = Math.max(max.y, vec.y)
    max.z = Math.max(max.z, vec.z)
  }
  const sphereCenter: Vec3 = {
    x: (min.x + max.x) / 2,
    y: (min.y + max.y) / 2,
    z: (min.z + max.z) / 2,
  }
  let sphereRadius = 0
  for (const point of points) {
    sphereRadius = Math.max(
      sphereRadius,
      Math.hypot(
        point.x - sphereCenter.x,
        point.y - sphereCenter.y,
        point.z - sphereCenter.z,
      ),
    )
  }
  return {
    entryIndex,
    part,
    min,
    max,
    volume:
      Math.max(0, max.x - min.x) *
      Math.max(0, max.y - min.y) *
      Math.max(0, max.z - min.z),
    sphereCenter,
    sphereRadius,
    containers: [],
    intersecting: new Set(),
  }
}

function geometryAabbContains(container: GeometryWorldPart, part: GeometryWorldPart): boolean {
  return (
    part.min.x >= container.min.x - GEOMETRY_AABB_EPS &&
    part.min.y >= container.min.y - GEOMETRY_AABB_EPS &&
    part.min.z >= container.min.z - GEOMETRY_AABB_EPS &&
    part.max.x <= container.max.x + GEOMETRY_AABB_EPS &&
    part.max.y <= container.max.y + GEOMETRY_AABB_EPS &&
    part.max.z <= container.max.z + GEOMETRY_AABB_EPS
  )
}

function geometrySphereInsideAabb(part: GeometryWorldPart, container: GeometryWorldPart): boolean {
  const { sphereCenter: center, sphereRadius: radius } = part
  return (
    center.x - radius >= container.min.x - GEOMETRY_AABB_EPS &&
    center.y - radius >= container.min.y - GEOMETRY_AABB_EPS &&
    center.z - radius >= container.min.z - GEOMETRY_AABB_EPS &&
    center.x + radius <= container.max.x + GEOMETRY_AABB_EPS &&
    center.y + radius <= container.max.y + GEOMETRY_AABB_EPS &&
    center.z + radius <= container.max.z + GEOMETRY_AABB_EPS
  )
}

function geometryAabbsOverlap(first: GeometryWorldPart, second: GeometryWorldPart): boolean {
  return (
    first.min.x <= second.max.x + GEOMETRY_AABB_EPS &&
    second.min.x <= first.max.x + GEOMETRY_AABB_EPS &&
    first.min.y <= second.max.y + GEOMETRY_AABB_EPS &&
    second.min.y <= first.max.y + GEOMETRY_AABB_EPS &&
    first.min.z <= second.max.z + GEOMETRY_AABB_EPS &&
    second.min.z <= first.max.z + GEOMETRY_AABB_EPS
  )
}

/** Ancestor group ids of one part (cycle-safe), excluding the part itself. */
function geometryAncestorGroupIds(
  part: PartRecord,
  groupsById: ReadonlyMap<string, GroupRecord>,
): Set<string> {
  const result = new Set<string>()
  const visited = new Set<string>([part.id])
  let parentId = part.parentGroupId
  while (parentId !== null && !visited.has(parentId)) {
    visited.add(parentId)
    const group = groupsById.get(parentId)
    if (group === undefined) {
      break
    }
    result.add(group.id)
    parentId = group.parentGroupId
  }
  return result
}

function geometryRankMetric(counts: GeometryPartCounts, rankBy: GeometryRankBy): number {
  if (rankBy === 'polygons') {
    return counts.polygonCount
  }
  if (rankBy === 'vertices') {
    return counts.vertexCount
  }
  return counts.triangleCount
}

/** Rows of one list fitting the shared row/byte page caps from `offset` (always ≥1 when rows remain). */
function geometryFittingCount<T>(
  rows: readonly T[],
  offset: number,
  pageBytes: number = MAX_GEOMETRY_PAGE_BYTES,
): number {
  let count = 0
  let bytes = 0
  for (let index = offset; index < rows.length; index += 1) {
    if (count >= MAX_INSPECTION_PAGE_ROWS) {
      break
    }
    const rowBytes = utf8ByteLength(JSON.stringify(rows[index]))
    if (count > 0 && bytes + rowBytes > pageBytes) {
      break
    }
    bytes += rowBytes
    count += 1
  }
  return count
}

/**
 * Ranked geometry budgets and redundant-mesh candidates for one scope.
 * Scope resolution reuses {@link resolveScopedParts} exactly (unknown
 * group/part codes included); only scoped parts' meshes are read —
 * counts, duplicate signatures and rest-pose world AABBs. Hidden flags
 * come from the host `PartViewState` captured by `inspectDetails` (the
 * document record has no hidden field). The enclosed search is bounded
 * by {@link MAX_GEOMETRY_PAIR_CHECKS} document-order AABB pair
 * comparisons; nothing is mutated or deleted. See
 * {@link GeometryInspectionResult} for paging and candidate semantics.
 */
/**
 * Export-budget query: decoded-GLB-equal counts for the committed
 * model-only export, counted by `countModelExport` without encoding
 * images or building export materials. Read-only.
 */
function inspectExportBudget(
  document: ProjectDocument,
  revision: number,
): ExportBudgetInspectionResult {
  return {
    kind: 'export-budget',
    revision,
    mode: 'model-only',
    ...countModelExport(document),
  }
}

/**
 * Compute one spatial row (N04/N05/N06): the node's world transform,
 * composed with the sceneMath pivot convention along the working parent
 * chain, at the sampled pose when overrides are supplied. Bounds measure
 * the node itself for a part; descendant parts are included only when
 * `measureDescendants` is set for a group.
 */
function computeSpatialRow(
  document: ProjectDocument,
  found: PartRecord | GroupRecord,
  poseOverrides: PoseOverrideMap | undefined,
  measureDescendants: boolean,
): SpatialNodeRow {
  const nodeKind: 'part' | 'group' = 'mesh' in found ? 'part' : 'group'
  const worldMatrix = createNodeWorldMatrix(found, document, poseOverrides)
  const parentMatrix = createParentWorldMatrix(found, document, poseOverrides)
  const analysis = analyzeWorldMatrix(worldMatrix)
  const worldPivot = new THREE.Vector3(
    found.pivot.x,
    found.pivot.y,
    found.pivot.z,
  ).applyMatrix4(worldMatrix)
  const pose = poseOverrides?.get(found.id)

  // Measured bounds (N05) over transformed mesh vertices: the node itself
  // for a part; descendant parts only when includeDescendants was asked
  // for on a group (a bare group has no mesh and stays null-bounds).
  const measuredParts: PartRecord[] = nodeKind === 'part'
    ? [found as PartRecord]
    : measureDescendants
      ? collectGroupPartIds(document, found.id)
          .map((partId) => document.parts.find((candidate) => candidate.id === partId))
          .filter((candidate): candidate is PartRecord => candidate !== undefined)
      : []
  const localPoints: Array<{ x: number; y: number; z: number }> = []
  const worldPoints: Array<{ x: number; y: number; z: number }> = []
  for (const measured of measuredParts) {
    const relativeMatrix = nodeKind === 'part'
      ? null
      : createNodeMatrixRelativeToAncestor(measured, found.id, document, poseOverrides)
    const measuredWorld = createNodeWorldMatrix(measured, document, poseOverrides)
    for (const vertex of measured.mesh.vertices) {
      const local = new THREE.Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      )
      if (relativeMatrix !== null) {
        local.applyMatrix4(relativeMatrix)
      }
      localPoints.push({ x: local.x, y: local.y, z: local.z })
      const world = new THREE.Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ).applyMatrix4(measuredWorld)
      worldPoints.push({ x: world.x, y: world.y, z: world.z })
    }
  }
  const localBounds = axisAlignedBounds(localPoints)
  const worldBounds = axisAlignedBounds(worldPoints)
  const oriented = localBounds === null || analysis.trs === null
    ? null
    : orientedBoundsFromPoints(worldPoints, analysis.basis)
  const bounds = localBounds === null || worldBounds === null
    ? null
    : {
        local: localBounds,
        world: worldBounds,
        oriented,
        orientedDiagnostic: oriented === null ? analysis.diagnostic : null,
        vertexCount: worldPoints.length,
      }
  return {
    nodeId: found.id,
    nodeKind,
    name: found.name,
    parentGroupId: found.parentGroupId,
    local: {
      position: { ...(pose?.position ?? found.position) },
      rotation: { ...(pose?.rotation ?? found.rotation) },
      scale: { ...(pose?.scale ?? found.scale) },
      pivot: { ...found.pivot },
    },
    parentMatrix: [...parentMatrix.elements],
    worldMatrix: [...worldMatrix.elements],
    worldPivot: { x: worldPivot.x, y: worldPivot.y, z: worldPivot.z },
    basis: analysis.basis,
    determinant: analysis.determinant,
    worldTrs: analysis.trs,
    worldTrsDiagnostic: analysis.diagnostic,
    bounds,
  }
}

/**
 * Sampled pose overrides for a spatial query (N06), mirroring render
 * sampling: a named clip requires its frame, and a bare frame samples
 * every committed clip with per-clip clamping. No frame/clip returns
 * undefined (rest pose).
 */
function spatialPoseOverrides(
  document: ProjectDocument,
  query: { readonly clipId?: string; readonly frame?: number },
): PoseOverrideMap | undefined {
  if (query.frame === undefined) {
    return undefined
  }
  const frame = query.frame
  const poses = new Map<string, { position: { x: number; y: number; z: number }; rotation: { x: number; y: number; z: number; w: number }; scale?: { x: number; y: number; z: number } }>()
  if (query.clipId !== undefined) {
    const clip = document.clips.find((candidate) => candidate.id === query.clipId)
    if (clip === undefined) {
      failInspection('unknown-clip', 'unknown clip')
    }
    if (frame > clip!.endFrame) {
      failInspection(
        'invalid-arguments',
        `frame must be within the clip end frame ${clip!.endFrame}`,
      )
    }
    for (const [nodeId, pose] of sampleClipPose(resolveClipTracks(document, clip!), frame)) {
      poses.set(nodeId, pose)
    }
    return poses
  }
  for (const clip of document.clips) {
    for (const [nodeId, pose] of sampleClipPose(resolveClipTracks(document, clip), frame)) {
      poses.set(nodeId, pose)
    }
  }
  return poses
}

/** Resolve one spatial node by exact stored id (ambiguous ids reject). */
function resolveSpatialNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord {
  const part = document.parts.find((candidate) => candidate.id === nodeId)
  const group = document.groups.find((candidate) => candidate.id === nodeId)
  if (part !== undefined && group !== undefined) {
    failInspection(
      'unknown-node',
      `ambiguous node "${nodeId}" matches both a part and a group`,
    )
  }
  const node = part ?? group
  if (node === undefined) {
    failInspection('unknown-node', `unknown node "${nodeId}"`)
  }
  return node!
}

/** Spatial rows page bound: serialized row bytes per page (N06). */
const SPATIAL_PAGE_MAX_BYTES = 16 * 1024

/**
 * Group-scope spatial rows (N06): the scope group plus its child nodes
 * (descendants with `includeDescendants`), paged by a cursor pinned to
 * revision, frame and clip — a cursor replayed at another frame/clip or
 * revision fails stale. Rows measure bounds with the same descendants
 * option as single-node queries.
 */
function inspectSpatialRows(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'spatial' }>,
  poseOverrides: PoseOverrideMap | undefined,
): SpatialRowsInspectionResult {
  const cursor = query.cursor
  requireCursorRevision(cursor, revision)
  if (
    cursor !== undefined
    && ((cursor.frame ?? null) !== (query.frame ?? null)
      || (cursor.clipId ?? null) !== (query.clipId ?? null))
  ) {
    failInspection('stale-revision', 'inspection cursor belongs to another frame or clip')
  }
  const group = resolveSpatialNode(document, query.groupId!) as GroupRecord
  // resolveSpatialNode may hand back a part for a groupId scope: rows mode
  // requires an actual group.
  const scopeGroup = document.groups.find((candidate) => candidate.id === group.id)
  if (scopeGroup === undefined) {
    failInspection('unknown-group', `unknown group "${query.groupId}"`)
  }
  const includeDescendants = query.includeDescendants === true
  const descendantGroupIds = new Set<string>()
  if (includeDescendants) {
    let expanded = true
    while (expanded) {
      expanded = false
      for (const candidate of document.groups) {
        if (
          candidate.parentGroupId !== null
          && (candidate.parentGroupId === scopeGroup!.id || descendantGroupIds.has(candidate.parentGroupId))
          && !descendantGroupIds.has(candidate.id)
          && candidate.id !== scopeGroup!.id
        ) {
          descendantGroupIds.add(candidate.id)
          expanded = true
        }
      }
    }
  }
  const inScope = (parentGroupId: string | null): boolean =>
    parentGroupId !== null
    && (parentGroupId === scopeGroup!.id
      || (includeDescendants && descendantGroupIds.has(parentGroupId)))
  const nodes: Array<PartRecord | GroupRecord> = [
    scopeGroup!,
    ...document.groups.filter(
      (candidate) => candidate.id !== scopeGroup!.id && inScope(candidate.parentGroupId),
    ),
    ...document.parts.filter((candidate) => inScope(candidate.parentGroupId)),
  ]
  const offset = pageOffset(cursor, nodes.length)

  const items: SpatialNodeRow[] = []
  let pageBytes = 0
  for (let index = offset; index < nodes.length; index += 1) {
    if (items.length >= MAX_INSPECTION_PAGE_ROWS) break
    const row = computeSpatialRow(document, nodes[index], poseOverrides, includeDescendants)
    const rowBytes = new TextEncoder().encode(JSON.stringify(row)).length
    if (items.length > 0 && pageBytes + rowBytes > SPATIAL_PAGE_MAX_BYTES) break
    items.push(row)
    pageBytes += rowBytes
  }
  const nextOffset = offset + items.length
  return {
    kind: 'spatial',
    revision,
    scope: { groupId: scopeGroup!.id, includeDescendants },
    clipId: query.clipId ?? null,
    frame: query.frame ?? null,
    items,
    nextCursor: nextOffset < nodes.length
      ? {
          revision,
          offset: nextOffset,
          frame: query.frame ?? null,
          clipId: query.clipId ?? null,
        }
      : null,
  }
}

/**
 * Spatial query dispatch (N04–N06): single-node mode (`nodeId`) returns
 * one row at the sampled pose; group-scope mode (`groupId`) pages rows.
 */
function inspectSpatial(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'spatial' }>,
): SpatialInspectionResult | SpatialRowsInspectionResult {
  const poseOverrides = spatialPoseOverrides(document, query)
  if (query.groupId !== undefined) {
    return inspectSpatialRows(document, revision, query, poseOverrides)
  }
  const found = resolveSpatialNode(document, query.nodeId!)
  const nodeKind: 'part' | 'group' = 'mesh' in found ? 'part' : 'group'
  if (query.includeDescendants === true && nodeKind === 'part') {
    failInspection(
      'invalid-arguments',
      'spatial includeDescendants is only valid for a group node',
    )
  }
  return {
    kind: 'spatial',
    revision,
    clipId: query.clipId ?? null,
    frame: query.frame ?? null,
    ...computeSpatialRow(
      document,
      found,
      poseOverrides,
      query.includeDescendants === true,
    ),
  }
}

/**
 * Screen-layout query (V01): normalized top-left rectangles for
 * explicit node ids under one fixed camera (saved `cameraId` or
 * explicit `camera`), with triangles clipped to the frustum in
 * homogeneous space. Pose sampling reuses the spatial clip rules;
 * clip planes derive from rest-pose scene depth so the camera is
 * identical at every sampled frame. Read-only.
 */
function inspectScreenLayout(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'screen-layout' }>,
): ScreenLayoutInspectionResult {
  const width = query.width ?? 512
  const height = query.height ?? 512
  const aspect = width / height

  let position: Vec3
  let target: Vec3
  let up: Vec3
  let projection: 'perspective' | 'orthographic'
  let fovDegrees: number | undefined
  let orthoHeight: number | undefined
  if (query.cameraId !== undefined) {
    const record = namedCameras(document).find(
      (candidate) => candidate.id === query.cameraId,
    )
    if (record === undefined) {
      failInspection('unknown-camera', `unknown camera "${query.cameraId}"`)
    }
    position = { ...record!.position }
    target = { ...record!.target }
    up = record!.up === undefined ? { x: 0, y: 1, z: 0 } : { ...record!.up }
    projection = record!.projection
      ?? (record!.orthoHeight !== undefined ? 'orthographic' : 'perspective')
    fovDegrees = record!.fovDegrees
    orthoHeight = record!.orthoHeight
  } else {
    const camera = query.camera!
    position = { ...camera.position }
    target = { ...camera.target }
    up = camera.up === undefined ? { x: 0, y: 1, z: 0 } : { ...camera.up }
    projection = camera.projection
      ?? (camera.orthoHeight !== undefined ? 'orthographic' : 'perspective')
    fovDegrees = camera.fovDegrees
    orthoHeight = camera.orthoHeight
  }
  if (projection === 'orthographic' && orthoHeight === undefined) {
    failInspection(
      'invalid-arguments',
      'camera.orthoHeight is required for an orthographic camera',
    )
  }
  const viewDirection = new THREE.Vector3(
    target.x - position.x,
    target.y - position.y,
    target.z - position.z,
  )
  const distance = viewDirection.length()
  if (!(distance > 1e-12)) {
    failInspection(
      'invalid-arguments',
      'camera.target must differ from camera.position',
    )
  }
  viewDirection.divideScalar(distance)
  const upVector = new THREE.Vector3(up.x, up.y, up.z)
  const upLength = upVector.length()
  if (!(upLength > 1e-12)) {
    failInspection('invalid-arguments', 'camera.up must be nonzero')
  }
  const parallel = new THREE.Vector3().crossVectors(
    viewDirection,
    upVector.clone().divideScalar(upLength),
  )
  if (parallel.length() <= 1e-9) {
    failInspection(
      'invalid-arguments',
      'camera.up must not be parallel to the view direction',
    )
  }

  // Clip from rest-pose VERTEX depths (not AABB corners, whose nearest
  // corner can sit far behind an intra-scene near-crossing object):
  // near = half the closest in-front vertex depth, far = twice the
  // farthest — frame-invariant like the R04 derivation.
  const restDepths: number[] = []
  for (const part of document.parts) {
    const restWorld = createNodeWorldMatrix(part, document)
    for (const vertex of part.mesh.vertices) {
      const point = new THREE.Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ).applyMatrix4(restWorld)
      const depth = new THREE.Vector3(
        point.x - position.x,
        point.y - position.y,
        point.z - position.z,
      ).dot(viewDirection)
      if (depth > 0) {
        restDepths.push(depth)
      }
    }
  }
  const clip = restDepths.length === 0
    ? { near: 0.1, far: 1000 }
    : {
        near: Math.min(...restDepths) / 2,
        far: Math.max(...restDepths) * 2,
      }
  const camera: THREE.OrthographicCamera | THREE.PerspectiveCamera =
    projection === 'perspective'
      ? new THREE.PerspectiveCamera(
          fovDegrees ?? DEFAULT_SCENE_RENDER_FOV_DEGREES,
          aspect,
          clip.near,
          clip.far,
        )
      : new THREE.OrthographicCamera(
          (-orthoHeight! * aspect) / 2,
          (orthoHeight! * aspect) / 2,
          orthoHeight! / 2,
          -orthoHeight! / 2,
          clip.near,
          clip.far,
        )
  camera.position.set(position.x, position.y, position.z)
  camera.up.copy(upVector)
  camera.lookAt(target.x, target.y, target.z)
  camera.updateMatrixWorld(true)
  camera.updateProjectionMatrix()
  const viewProjection = new THREE.Matrix4().multiplyMatrices(
    camera.projectionMatrix,
    camera.matrixWorldInverse,
  )

  const poseOverrides = spatialPoseOverrides(document, query)
  const items = query.nodeIds.map((nodeId) => {
    const node = resolveSpatialNode(document, nodeId)
    const nodeKind: 'part' | 'group' = 'mesh' in node ? 'part' : 'group'
    const measuredParts: PartRecord[] = nodeKind === 'part'
      ? [node as PartRecord]
      : collectGroupPartIds(document, node.id)
          .map((partId) => document.parts.find((candidate) => candidate.id === partId))
          .filter((candidate): candidate is PartRecord => candidate !== undefined)
    const triangles: Array<readonly Vec3[]> = []
    for (const measured of measuredParts) {
      const world = createNodeWorldMatrix(measured, document, poseOverrides)
      const worldOf = (vertexId: string) => {
        const vertex = measured.mesh.vertices.find(
          (candidate) => candidate.id === vertexId,
        )
        if (vertex === undefined) {
          return null
        }
        const point = new THREE.Vector3(
          vertex.position.x,
          vertex.position.y,
          vertex.position.z,
        ).applyMatrix4(world)
        return { x: point.x, y: point.y, z: point.z }
      }
      for (const face of measured.mesh.faces) {
        if (face.vertexIds.length < 3) {
          continue
        }
        const first = worldOf(face.vertexIds[0])
        if (first === null) {
          continue
        }
        for (let index = 1; index + 1 < face.vertexIds.length; index += 1) {
          const second = worldOf(face.vertexIds[index])
          const third = worldOf(face.vertexIds[index + 1])
          if (second !== null && third !== null) {
            triangles.push([first, second, third])
          }
        }
      }
    }
    const projected = projectTrianglesToScreenRect(triangles, viewProjection)
    return {
      nodeId: node.id,
      nodeKind,
      rect: projected.rect,
      clipped: projected.clipped,
    }
  })

  return {
    kind: 'screen-layout',
    revision,
    sampleSize: { width, height },
    clipId: query.clipId ?? null,
    frame: query.frame ?? null,
    items,
  }
}

/** Node-metadata query (B5): one node's cloned extras, or null when absent. */
function inspectNodeMetadata(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'node-metadata' }>,
): NodeMetadataInspectionResult {
  const node = findNode(document, query.nodeId)
  if (node === undefined) {
    failInspection('unknown-node', `unknown node "${query.nodeId}"`)
  }
  const found = node!
  return {
    kind: 'node-metadata',
    revision,
    nodeId: found.id,
    nodeKind: 'mesh' in found ? 'part' : 'group',
    name: found.name,
    extras: found.extras === undefined ? null : cloneJsonRecord(found.extras),
  }
}

/**
 * Materials query (M5): named materials sorted by id ascending, one
 * bounded page per cursor. Effective flags are the stored record
 * fields normalized (black emissive / identity tint → null); cutoff
 * resolves MASK ?? 0.5. Usage counts cover all referencing faces.
 */
/** All linked-instance status rows sorted by copy root (I03/I11 shared core). */
export function inspectInstanceLinks(
  document: ProjectDocument,
): InstanceInspectionRow[] {
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.inspectionPasses += 1
  const signatureCache = createSourceSignatureCache('inspection')
  const sorted = [...(document.instanceLinks ?? [])].sort((a, b) =>
    a.copyRootId < b.copyRootId ? -1 : a.copyRootId > b.copyRootId ? 1 : 0,
  )
  const groupIds = new Set(document.groups.map((group) => group.id))
  const partIds = new Set(document.parts.map((part) => part.id))
  const faceIds = new Set<string>()
  for (const part of document.parts) {
    for (const face of part.mesh.faces) faceIds.add(face.id)
  }
  const rows = sorted.map((link) => {
    const sourceMissing = !groupIds.has(link.sourceGroupId)
    const copyMissing = !groupIds.has(link.copyRootId)
    const mappedMissing =
      Object.values(link.nodeIds).some((id) => !groupIds.has(id) && !partIds.has(id)) ||
      Object.values(link.faceIds).some((id) => !faceIds.has(id))
    let status: InstanceInspectionRow['status']
    if (sourceMissing || copyMissing || mappedMissing) {
      status = 'broken'
    } else {
      const current = cachedInstanceSourceSignature(
        document,
        link.sourceGroupId,
        signatureCache,
      )
      status = current === link.signature ? 'current' : 'stale'
    }
    return {
      copyRootId: link.copyRootId,
      sourceGroupId: link.sourceGroupId,
      status,
      signature: link.signature,
      nodeCount: Object.keys(link.nodeIds).length,
      faceCount: Object.keys(link.faceIds).length,
      paintOverrideCount: Object.values(link.paintOverrides ?? {}).reduce(
        (total, faceIds) => total + faceIds.length,
        0,
      ),
      paintOverridePartIds: Object.entries(link.paintOverrides ?? {})
        .filter(([, faceIds]) => faceIds.length > 0)
        .map(([partId]) => partId)
        .sort(),
    }
  })
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.inspectionRows += rows.length
  return rows
}

function inspectInstances(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'instances' }>,
): InstancesInspectionResult {
  requireCursorRevision(query.cursor, revision)
  const rows = inspectInstanceLinks(document)
  const offset = pageOffset(query.cursor, rows.length)
  const items: InstancesInspectionResult['items'] = []
  let pageBytes = 0
  for (let i = offset; i < rows.length; i += 1) {
    if (items.length >= MAX_INSPECTION_PAGE_ROWS) break
    const row = rows[i]
    const rowBytes = utf8ByteLength(JSON.stringify(row))
    if (items.length > 0 && pageBytes + rowBytes > MAX_SUMMARY_GROUPS_PAGE_BYTES) {
      break
    }
    items.push(row)
    pageBytes += rowBytes
  }
  const nextOffset = offset + items.length
  return {
    kind: 'instances',
    revision,
    items,
    nextCursor: nextOffset < rows.length
      ? { revision, offset: nextOffset }
      : null,
  }
}

function inspectMaterials(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'materials' }>,
): MaterialsInspectionResult {
  requireCursorRevision(query.cursor, revision)
  const sorted = [...workingMaterials(document)].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )
  const offset = pageOffset(query.cursor, sorted.length)

  const usage = new Map<string, { faceCount: number; partIds: Set<string> }>()
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      const materialId = face.materialId ?? null
      if (materialId === null) continue
      const entry = usage.get(materialId) ?? { faceCount: 0, partIds: new Set<string>() }
      entry.faceCount += 1
      entry.partIds.add(part.id)
      usage.set(materialId, entry)
    }
  }

  const items: MaterialsInspectionResult['items'] = []
  let pageBytes = 0
  for (let i = offset; i < sorted.length; i += 1) {
    if (items.length >= MAX_INSPECTION_PAGE_ROWS) break
    const material = sorted[i]
    const counts = usage.get(material.id)
    const row: MaterialsInspectionResult['items'][number] = {
      id: material.id,
      name: material.name,
      color: cloneRgba(material.color),
      unlit: material.unlit === true,
      emissive: normalizeEmissiveField(material.emissive) ?? null,
      emissiveStrength: resolveEmissiveStrength(material),
      mapTint: normalizeMapTintField(material.mapTint) ?? null,
      alphaMode: material.alphaMode ?? null,
      alphaCutoff:
        material.alphaMode === 'MASK'
          ? (material.alphaCutoff ?? 0.5)
          : (material.alphaCutoff ?? null),
      metallic: resolveMetallic(material),
      roughness: resolveRoughness(material),
      doubleSided: material.doubleSided ?? null,
      faceCount: counts?.faceCount ?? 0,
      partCount: counts?.partIds.size ?? 0,
    }
    const rowBytes = utf8ByteLength(JSON.stringify(row))
    if (items.length > 0 && pageBytes + rowBytes > MAX_SUMMARY_GROUPS_PAGE_BYTES) {
      break
    }
    items.push(row)
    pageBytes += rowBytes
  }
  const nextOffset = offset + items.length
  return {
    kind: 'materials',
    revision,
    items,
    nextCursor: nextOffset < sorted.length ? { revision, offset: nextOffset } : null,
  }
}

function inspectGeometry(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'geometry' }>,
  partViewState: PartViewState,
): GeometryInspectionResult {
  requireCursorRevision(query.cursor, revision)
  const scoped = resolveScopedParts(document, query)
  const rankBy: GeometryRankBy = query.rankBy ?? 'triangles'

  const groupsById = new Map(document.groups.map((group) => [group.id, group] as const))
  const groupDocumentIndex = new Map(
    document.groups.map((group, index) => [group.id, index] as const),
  )

  interface ScopedEntry {
    part: PartRecord
    scopedIndex: number
    counts: GeometryPartCounts
    hidden: boolean
    ancestorGroupIds: Set<string>
  }
  const entries: ScopedEntry[] = scoped.map((part, scopedIndex) => ({
    part,
    scopedIndex,
    counts: geometryPartCounts(part),
    hidden: isPartHidden(part.id, partViewState),
    ancestorGroupIds: geometryAncestorGroupIds(part, groupsById),
  }))

  // Groups listed for this scope (see GeometryInspectionTotals.groupCount).
  let listedGroups: GroupRecord[]
  if (query.partId !== undefined) {
    const parent = entries[0]?.part.parentGroupId
    const parentGroup = parent !== null && parent !== undefined
      ? groupsById.get(parent)
      : undefined
    listedGroups = parentGroup !== undefined ? [parentGroup] : []
  } else if (query.groupId !== undefined) {
    if (query.includeDescendants === true) {
      const groupIds = descendantGroupIds(document, query.groupId)
      listedGroups = document.groups.filter((group) => groupIds.has(group.id))
    } else {
      listedGroups = [groupsById.get(query.groupId)!]
    }
  } else {
    listedGroups = [...document.groups]
  }

  const totals: GeometryInspectionTotals = {
    partCount: entries.length,
    groupCount: listedGroups.length,
    polygonCount: 0,
    triangleCount: 0,
    vertexCount: 0,
    uniqueEdgeCount: 0,
    hiddenPartCount: 0,
  }
  for (const entry of entries) {
    totals.polygonCount += entry.counts.polygonCount
    totals.triangleCount += entry.counts.triangleCount
    totals.vertexCount += entry.counts.vertexCount
    totals.uniqueEdgeCount += entry.counts.uniqueEdgeCount
    if (entry.hidden) {
      totals.hiddenPartCount += 1
    }
  }

  // Ranked part rows: descending by the rank metric, document-order ties.
  const rankedEntries = [...entries].sort((first, second) => {
    const byMetric =
      geometryRankMetric(second.counts, rankBy) -
      geometryRankMetric(first.counts, rankBy)
    return byMetric !== 0 ? byMetric : first.scopedIndex - second.scopedIndex
  })
  const partRows: GeometryPartBudgetRow[] = rankedEntries.map((entry) => ({
    partId: entry.part.id,
    name: entry.part.name,
    parentGroupId: entry.part.parentGroupId,
    hidden: entry.hidden,
    polygonCount: entry.counts.polygonCount,
    triangleCount: entry.counts.triangleCount,
    vertexCount: entry.counts.vertexCount,
    uniqueEdgeCount: entry.counts.uniqueEdgeCount,
  }))

  // Ranked group rows: subtree-inclusive rollups over scoped parts.
  interface MutableGroupRollup {
    partCount: number
    polygonCount: number
    triangleCount: number
    vertexCount: number
    hiddenPartCount: number
  }
  const groupRows: GeometryGroupBudgetRow[] = listedGroups
    .map((group) => {
      const rollup: MutableGroupRollup = {
        partCount: 0,
        polygonCount: 0,
        triangleCount: 0,
        vertexCount: 0,
        hiddenPartCount: 0,
      }
      for (const entry of entries) {
        if (!entry.ancestorGroupIds.has(group.id)) {
          continue
        }
        rollup.partCount += 1
        rollup.polygonCount += entry.counts.polygonCount
        rollup.triangleCount += entry.counts.triangleCount
        rollup.vertexCount += entry.counts.vertexCount
        if (entry.hidden) {
          rollup.hiddenPartCount += 1
        }
      }
      return { group, rollup }
    })
    .sort((first, second) => {
      const byTriangles = second.rollup.triangleCount - first.rollup.triangleCount
      return byTriangles !== 0
        ? byTriangles
        : groupDocumentIndex.get(first.group.id)! -
            groupDocumentIndex.get(second.group.id)!
    })
    .map(({ group, rollup }) => ({
      groupId: group.id,
      name: group.name,
      parentGroupId: group.parentGroupId,
      partCount: rollup.partCount,
      polygonCount: rollup.polygonCount,
      triangleCount: rollup.triangleCount,
      vertexCount: rollup.vertexCount,
      hiddenPartCount: rollup.hiddenPartCount,
    }))

  // Candidates, in deterministic kind order: duplicates, hidden, enclosed.
  const candidates: GeometryCandidate[] = []

  const signatureGroups = new Map<string, number[]>()
  entries.forEach((entry, entryIndex) => {
    const signature = geometryMeshSignature(entry.part)
    const groupIndices = signatureGroups.get(signature) ?? []
    groupIndices.push(entryIndex)
    signatureGroups.set(signature, groupIndices)
  })
  for (const [signature, entryIndices] of signatureGroups) {
    if (entryIndices.length < 2) {
      continue
    }
    const first = entries[entryIndices[0]]
    const candidate: GeometryDuplicateCandidate = {
      kind: 'duplicate-mesh',
      signatureHash: geometrySignatureHash(signature),
      evidence: {
        partIds: entryIndices.map((entryIndex) => entries[entryIndex].part.id),
        polygonCount: first.counts.polygonCount,
        triangleCount: first.counts.triangleCount,
        vertexCount: first.counts.vertexCount,
        potentialSavingsTriangles:
          (entryIndices.length - 1) * first.counts.triangleCount,
      },
    }
    candidates.push(candidate)
  }

  for (const entry of entries) {
    if (!entry.hidden) {
      continue
    }
    candidates.push({
      kind: 'hidden-part',
      partId: entry.part.id,
      hidden: true,
      evidence: {
        hidden: true,
        polygonCount: entry.counts.polygonCount,
        triangleCount: entry.counts.triangleCount,
        vertexCount: entry.counts.vertexCount,
      },
    })
  }

  const animatedNodeIds = new Set<string>()
  for (const clip of document.clips) {
    for (const track of clip.tracks) {
      animatedNodeIds.add(track.nodeId)
    }
  }

  const worlds: GeometryWorldPart[] = []
  entries.forEach((entry, entryIndex) => {
    const world = geometryWorldPart(entryIndex, entry.part, document, groupsById)
    if (world !== null) {
      worlds.push(world)
    }
  })

  let pairChecksPerformed = 0
  let searchTruncated = false
  pairLoop: for (let firstIndex = 0; firstIndex < worlds.length; firstIndex += 1) {
    for (let secondIndex = firstIndex + 1; secondIndex < worlds.length; secondIndex += 1) {
      if (pairChecksPerformed >= MAX_GEOMETRY_PAIR_CHECKS) {
        searchTruncated = true
        break pairLoop
      }
      pairChecksPerformed += 1
      const first = worlds[firstIndex]
      const second = worlds[secondIndex]
      if (geometryAabbsOverlap(first, second)) {
        first.intersecting.add(secondIndex)
        second.intersecting.add(firstIndex)
      }
      if (geometryAabbContains(first, second)) {
        second.containers.push({
          containerIndex: firstIndex,
          containment: geometrySphereInsideAabb(second, first)
            ? 'sphere-in-aabb'
            : 'aabb',
        })
      }
      if (geometryAabbContains(second, first)) {
        first.containers.push({
          containerIndex: secondIndex,
          containment: geometrySphereInsideAabb(first, second)
            ? 'sphere-in-aabb'
            : 'aabb',
        })
      }
    }
  }

  for (const world of worlds) {
    if (world.containers.length === 0) {
      continue
    }
    let chosen = world.containers[0]
    for (const candidate of world.containers) {
      const candidateVolume = worlds[candidate.containerIndex].volume
      const chosenVolume = worlds[chosen.containerIndex].volume
      if (
        candidateVolume < chosenVolume ||
        (candidateVolume === chosenVolume &&
          candidate.containerIndex < chosen.containerIndex)
      ) {
        chosen = candidate
      }
    }
    const container = worlds[chosen.containerIndex]
    const entry = entries[world.entryIndex]
    const intersectingPartIds = [...world.intersecting]
      .filter((index) => index !== chosen.containerIndex)
      .sort((first, second) => first - second)
      .map((index) => worlds[index].part.id)
    const confidence: GeometryEnclosedCandidate['confidence'] =
      chosen.containment === 'sphere-in-aabb' && intersectingPartIds.length === 0
        ? 'likely'
        : 'possible'
    const candidate: GeometryEnclosedCandidate = {
      kind: 'enclosed-part',
      partId: world.part.id,
      containerPartId: container.part.id,
      containment: chosen.containment,
      confidence,
      possiblyVisibleRisk: confidence === 'possible',
      evidence: {
        partAabb: {
          min: [world.min.x, world.min.y, world.min.z],
          max: [world.max.x, world.max.y, world.max.z],
        },
        containerAabb: {
          min: [container.min.x, container.min.y, container.min.z],
          max: [container.max.x, container.max.y, container.max.z],
        },
        intersectingPartIds,
        volumeRatio: container.volume > 0 ? world.volume / container.volume : 0,
        potentialSavingsTriangles: entry.counts.triangleCount,
        triangleCount: entry.counts.triangleCount,
        underAnimatedAncestor:
          animatedNodeIds.has(world.part.id) ||
          [...entry.ancestorGroupIds].some((groupId) => animatedNodeIds.has(groupId)),
      },
    }
    candidates.push(candidate)
  }

  const totalCandidateCount = candidates.length

  // One shared cursor offset advances both ranked lists by the same count.
  const rowCount = Math.max(partRows.length, groupRows.length)
  const offset = pageOffset(query.cursor, rowCount)
  const partsRemain = offset < partRows.length
  const groupsRemain = offset < groupRows.length
  const fittingParts = geometryFittingCount(partRows, offset)
  const fittingGroups = geometryFittingCount(groupRows, offset)
  const pageCount =
    partsRemain && groupsRemain
      ? Math.min(fittingParts, fittingGroups)
      : Math.max(fittingParts, fittingGroups)
  const nextOffset = offset + pageCount
  const surfaceEvidence = measureSurfaceEvidence(document, {
    surfaceNodeIds: query.surfaceNodeIds,
    detailPairs: query.detailPairs,
    surfaceTolerance: query.surfaceTolerance,
    surfaceAngleToleranceDegrees: query.surfaceAngleToleranceDegrees,
  })

  return {
    kind: 'geometry',
    revision,
    scope: scopedEcho(query),
    rankBy,
    totals,
    parts: partRows.slice(offset, nextOffset),
    groups: groupRows.slice(offset, nextOffset),
    candidates: candidates.slice(0, MAX_GEOMETRY_CANDIDATES),
    totalCandidateCount,
    candidatesTruncated: totalCandidateCount > MAX_GEOMETRY_CANDIDATES,
    pairChecksPerformed,
    searchTruncated,
    ...(surfaceEvidence === undefined ? {} : { surfaceEvidence }),
    nextCursor:
      nextOffset < partRows.length || nextOffset < groupRows.length
        ? { revision, offset: nextOffset }
        : null,
  }
}

/** Per-part mesh aggregates in preview-row shape (same counting as geometry). */
function simplifyPartCounts(part: PartRecord): SimplifyPreviewRow['before'] {
  const counts = geometryPartCounts(part)
  return {
    polygons: counts.polygonCount,
    triangles: counts.triangleCount,
    vertices: counts.vertexCount,
    uniqueEdges: counts.uniqueEdgeCount,
  }
}

/** Classification of one scoped part, shared by preview and `simplify-parts`. */
interface SimplifyClassification {
  row: SimplifyPreviewRow
  /** Material-restored simplified part copy; present only when `simplifiable`. */
  simplifiedPart: PartRecord | null
  /**
   * Texture records of the document the part was simplified against; the
   * legacy paint-baking merge can allocate/copy into new texture records, so
   * an apply must adopt these or the survivor's texture reference dangles.
   * Present only when `simplifiable`.
   */
  simplifiedTextures: ProjectDocument['textures'] | null
}

function skippedClassification(
  part: PartRecord,
  before: SimplifyPreviewRow['before'],
  skipReason: SimplifySkipReason,
): SimplifyClassification {
  return {
    row: {
      partId: part.id,
      name: part.name,
      status: 'skipped',
      skipReason,
      before,
      savedTriangles: 0,
    },
    simplifiedPart: null,
    simplifiedTextures: null,
  }
}

/**
 * Classify one part by running the editor `simplifyModel` seam merge on a
 * copy of the part (parts are independent in `simplifyModel`, so a
 * single-part scope is exact). Hidden/locked parts skip by host view state,
 * mirroring `isPartEditable` (hidden reported first, as in
 * `editableBlockReason`). A part whose mesh `simplifyModel` cannot even
 * analyse (it throws, e.g. a face referencing a missing vertex) skips as
 * `unsupported`. Material guard: the join helpers behind a merge rebuild
 * the surviving face from its anchor and drop `materialId`, so when every
 * face a merged region consumes agrees on one material assignment it is
 * restored onto the survivor, and when they disagree the part skips as
 * `nonuniform-material` instead of silently dropping an assignment.
 * Component-level refusals inside `simplifyModel` (nonmanifold seams,
 * split shells with no clean seam, differing solid colours, detailed or
 * mixed paint) never reach this layer: they surface as `unchanged`, or as
 * `simplifiable` when a different clean seam still merges.
 */
function classifySimplifyPart(
  document: ProjectDocument,
  part: PartRecord,
  viewState: PartViewState,
): SimplifyClassification {
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.simplifyPartClassifications += 1
  const before = simplifyPartCounts(part)
  if (isPartHidden(part.id, viewState)) {
    return skippedClassification(part, before, 'hidden')
  }
  if (isPartLocked(part.id, viewState)) {
    return skippedClassification(part, before, 'locked')
  }

  const clonedPart = structuredClone(part)
  const cloneDocument: ProjectDocument = { ...document, parts: [clonedPart] }
  let result: ReturnType<typeof simplifyModel>
  try {
    result = simplifyModel(cloneDocument, viewState, [part.id])
  } catch {
    return skippedClassification(part, before, 'unsupported')
  }

  const appearanceConflict =
    result.appearanceConflicts.find(
      (conflict) => conflict === 'nonuniform-material',
    ) ??
    result.appearanceConflicts.find(
      (conflict) => conflict === 'nonuniform-appearance',
    )
  if (appearanceConflict !== undefined) {
    return skippedClassification(part, before, appearanceConflict)
  }

  if (!result.changed) {
    return {
      row: {
        partId: part.id,
        name: part.name,
        status: 'unchanged',
        before,
        after: before,
        savedTriangles: 0,
      },
      simplifiedPart: null,
      simplifiedTextures: null,
    }
  }

  const simplifiedRaw = result.document.parts.find((candidate) => candidate.id === part.id)
  if (simplifiedRaw === undefined) {
    return skippedClassification(part, before, 'unsupported')
  }

  // Consumed-face groups per survivor, from the merge remap.
  const groupsBySurvivor = new Map<string, Face[]>()
  for (const originalFace of part.mesh.faces) {
    const survivorId = result.faceRemap.get(originalFace.id) ?? originalFace.id
    const group = groupsBySurvivor.get(survivorId) ?? []
    group.push(originalFace)
    groupsBySurvivor.set(survivorId, group)
  }

  let restoredFaces: Face[] | null = null
  for (const survivor of simplifiedRaw.mesh.faces) {
    const group = groupsBySurvivor.get(survivor.id)
    if (group === undefined || group.length < 2) {
      continue
    }
    const materialIds = new Set(group.map((face) => faceMaterialId(face)))
    if (materialIds.size > 1) {
      return skippedClassification(part, before, 'nonuniform-material')
    }
    const [agreed] = materialIds
    if (agreed !== null && agreed !== undefined && survivor.materialId !== agreed) {
      restoredFaces ??= [...simplifiedRaw.mesh.faces]
      const at = restoredFaces.findIndex((face) => face.id === survivor.id)
      restoredFaces[at] = { ...survivor, materialId: agreed }
    }
  }

  const simplifiedPart: PartRecord = restoredFaces === null
    ? simplifiedRaw
    : { ...simplifiedRaw, mesh: { ...simplifiedRaw.mesh, faces: restoredFaces } }
  const after = simplifyPartCounts(simplifiedPart)
  return {
    row: {
      partId: part.id,
      name: part.name,
      status: 'simplifiable',
      before,
      after,
      savedTriangles: before.triangles - after.triangles,
    },
    simplifiedPart,
    simplifiedTextures: result.document.textures,
  }
}

/**
 * Read-only delete-group impact preview. The descendant inventory and
 * protected-reference blockers come from the same editor helpers the
 * `delete-group` planner uses, and locked nodes come from the host
 * `PartViewState` captured at inspection. Counts describe the requested
 * scope even when blockers refuse it, so an impact prompt can show what a
 * recursive removal would touch. Nothing is mutated and no cursor is
 * involved.
 */
function inspectDeleteGroupPreview(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'delete-group-preview' }>,
  partViewState: PartViewState,
): DeleteGroupPreviewResult {
  const group = document.groups.find(
    (candidate) => candidate.id === query.groupId,
  )
  if (group === undefined) {
    failInspection('unknown-group', `unknown group "${query.groupId}"`)
  }

  const subtree = query.subtree === true
  const inventory = deleteGroupInventory(document, group.id, subtree)
  const removedNodeIds = [...inventory.groupIds, ...inventory.partIds]
  const lockedNodeIds = removedNodeIds.filter((nodeId) =>
    isPartLocked(nodeId, partViewState),
  )
  const blockers: DeleteGroupPreviewResult['blockers'] = []
  const block = deleteGroupDeletionBlock(document, group.id, subtree)
  if (block !== null) {
    blockers.push({ code: block.code, message: block.message })
  }
  if (lockedNodeIds.length > 0) {
    blockers.push({
      code: 'part-locked',
      message:
        lockedNodeIds.length === 1
          ? `node "${lockedNodeIds[0]}" in the deletion scope is locked`
          : `${lockedNodeIds.length} nodes in the deletion scope are locked`,
    })
  }

  return {
    kind: 'delete-group-preview',
    revision,
    groupId: group.id,
    subtree,
    groupCount: inventory.groupIds.length,
    partCount: inventory.partIds.length,
    faceCount: inventory.faceCount,
    textureCount: inventory.textureIds.length,
    clipCount: inventory.clipIds.length,
    trackCount: inventory.trackCount,
    keyCount: inventory.keyCount,
    lockedNodeIds: lockedNodeIds.slice(0, MAX_DELETE_GROUP_PREVIEW_LOCKS),
    lockedNodeCount: lockedNodeIds.length,
    blockers,
    deletable: blockers.length === 0,
  }
}

/**
 * Read-only socket-fit preview (2qk.1). Resolves both socket groups and
 * the explicit moving assembly exactly like the snap-sockets command,
 * then reports pre-fit distance/angle/span differences and the solved
 * parent-local pose. Locked moving assemblies report a typed failure the
 * command would also refuse. Nothing is mutated and no cursor is involved.
 */
function inspectSocketFit(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'socket-fit' }>,
  partViewState: PartViewState,
): SocketFitPreviewResult {
  const rootNode = findNode(document, query.movingRootId)
  if (rootNode !== undefined) {
    const lockBlock = nodeLockedBlock(document, rootNode.id, partViewState)
    if (lockBlock !== null) {
      return {
        kind: 'socket-fit',
        revision,
        ok: false,
        code: 'part-locked',
        field: 'movingRootId',
        message: lockBlock.message,
      }
    }
  }
  const plan = planSocketFit(document, {
    movingRootId: query.movingRootId,
    movingSocketId: query.movingSocketId,
    targetSocketId: query.targetSocketId,
    ...(query.rollDegrees !== undefined
      ? { rollDegrees: query.rollDegrees }
      : {}),
    ...(query.offset !== undefined ? { offset: query.offset } : {}),
  })
  if (!plan.ok) {
    return {
      kind: 'socket-fit',
      revision,
      ok: false,
      code: plan.code,
      field: plan.field,
      message: plan.message,
    }
  }
  return {
    kind: 'socket-fit',
    revision,
    ok: true,
    movingRootId: plan.movingRootId,
    movingSocketId: plan.movingSocketId,
    targetSocketId: plan.targetSocketId,
    movingRole: plan.movingRole,
    targetRole: plan.targetRole,
    distanceM: plan.distanceM,
    angleDegrees: plan.angleDegrees,
    span: plan.span,
    rollDegrees: plan.rollDegrees,
    plan: plan.plan,
    changed: plan.changed,
    residual: plan.residual,
  }
}

/**
 * Read-only preflight of one edit batch against the real planner. Validation
 * and planning are the same functions the synchronous apply path uses, so a
 * rejected batch reports the same issue objects and paths; success reports
 * resulting counts, limits, expansion and affected totals from the planned
 * working document. Nothing in the session is touched.
 */
function inspectEditBatchPreflight(
  document: ProjectDocument,
  revision: number,
  query: EditBatchPreflightQuery,
  partViewState: PartViewState,
  isEditing: boolean,
): EditBatchPreflightResult {
  const chunked = query.chunks !== undefined
  const addressed = chunked
    ? addressEditBatchChunks(query.chunks ?? [])
    : addressEditBatchCommands(query.commands ?? [])
  const commandCount = addressed.length
  const limits = EDIT_BATCH_PREFLIGHT_LIMITS
  const chunkCount = chunked ? (query.chunks?.length ?? 0) : undefined
  const envelope: EditBatchEnvelope = chunked
    ? {
        dslVersion: EDIT_DSL_VERSION,
        baseRevision: query.baseRevision,
        chunks: query.chunks ?? [],
      }
    : {
        dslVersion: EDIT_DSL_VERSION,
        baseRevision: query.baseRevision,
        commands: query.commands ?? [],
      }

  const failure = (
    code: 'invalid-batch' | 'stale-revision',
    issues: EditDslIssue[],
    unsupported?: {
      index: number
      type: string
      reason: 'worker-only'
      path?: string
    }[],
  ): EditBatchPreflightResult => ({
    kind: 'edit-batch-preflight',
    ok: false,
    complete: false,
    code,
    revision,
    commandCount,
    ...(chunkCount === undefined ? {} : { chunkCount }),
    limits,
    issues,
    ...(unsupported === undefined ? {} : { unsupported }),
  })

  const schemaIssues = chunked
    ? validateEditBatchTransaction(envelope)
    : validateEditBatch(envelope)
  if (schemaIssues.length > 0) {
    return failure('invalid-batch', schemaIssues)
  }

  if (query.baseRevision !== revision) {
    return failure('stale-revision', [])
  }

  if (isEditing) {
    return failure('invalid-batch', [
      issue(
        'editor-busy',
        '$',
        null,
        '$',
        'the editor is busy with an active transaction',
      ),
    ])
  }

  const unsupported = chunked
    ? findEditBatchPreflightUnsupportedAddressedCommands(addressed)
    : findEditBatchPreflightUnsupportedCommands(
        addressed.map((entry) => entry.command),
      )
  if (unsupported.length > 0) {
    const first = unsupported[0]
    return failure(
      'invalid-batch',
      [
        issue(
          'weld-async-required',
          first.path ?? `commands[${first.index}].type`,
          first.index,
          'type',
          'weld-parts requires the asynchronous desktop execution path (executeAsync through desktop apply_edits); the synchronous API cannot run the cancellable Weld worker',
        ),
      ],
      unsupported,
    )
  }

  let planned: PlannedBatch
  try {
    planned = planAddressedBatch(
      document,
      addressed,
      query.baseRevision,
      partViewState,
    )
  } catch (error) {
    if (error instanceof EditPlanError) {
      return failure('invalid-batch', [error.issue])
    }
    const newCommands = usesNewCommand(addressed.map((entry) => entry.command))
    return failure('invalid-batch', [
      newCommands
        ? issue('edit-failed', '$', null, '$', 'failed to plan the edit batch')
        : issue(
            'invalid-paint-region',
            '$',
            null,
            '$',
            error instanceof Error
              ? error.message
              : 'failed to plan the edit batch',
          ),
    ])
  }

  return {
    kind: 'edit-batch-preflight',
    ok: true,
    complete: true,
    revision,
    commandCount,
    ...(chunkCount === undefined ? {} : { chunkCount }),
    limits,
    ...buildEditBatchPreflightCosts(
      document,
      planned.document,
      planned.affected,
      planned.expansion,
      planned.modifierWork,
    ),
  }
}

/** Bound one id list and report whether it was capped. */
function weldPreviewBoundedIds(ids: readonly string[]): {
  ids: string[]
  truncated: boolean
} {
  if (ids.length <= MAX_WELD_PREVIEW_IDS) {
    return { ids: [...ids], truncated: false }
  }
  return { ids: ids.slice(0, MAX_WELD_PREVIEW_IDS), truncated: true }
}

/**
 * Measure the discarded weld candidate against its immutable input and echo
 * bounded consequences for a ready preview. The candidate document is never
 * published; every count is measured from the real planner output.
 */
function buildWeldPreviewImpact(
  document: ProjectDocument,
  candidate: ProjectDocument,
  command: WeldPartsCommand,
): WeldPreviewImpact {
  const selectedIds = new Set(command.partIds)
  const beforeParts = command.partIds
    .map((partId) => document.parts.find((part) => part.id === partId))
    .filter((part): part is PartRecord => part !== undefined)
  const destination = candidate.parts.find(
    (part) => part.id === command.destinationId,
  )
  const afterParts = destination === undefined ? [] : [destination]

  const countGeometry = (parts: readonly PartRecord[]) => ({
    partCount: parts.length,
    faceCount: parts.reduce((total, part) => total + part.mesh.faces.length, 0),
    triangleCount: parts.reduce(
      (total, part) =>
        total +
        part.mesh.faces.reduce(
          (sum, face) => sum + Math.max(0, face.vertexIds.length - 2),
          0,
        ),
      0,
    ),
    vertexCount: parts.reduce(
      (total, part) => total + part.mesh.vertices.length,
      0,
    ),
  })
  const beforeGeometry = countGeometry(beforeParts)
  const afterGeometry = countGeometry(afterParts)

  const beforeTextureIds = new Set(document.textures.map((texture) => texture.id))
  const referencedBySelected = new Set<string>()
  for (const part of beforeParts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== null) referencedBySelected.add(face.textureId)
    }
  }
  const sourceTextureIds = document.textures
    .filter(
      (texture) =>
        selectedIds.has(texture.ownerPartId) ||
        referencedBySelected.has(texture.id),
    )
    .map((texture) => texture.id)
  const candidateTextureIds = new Set(
    candidate.textures.map((texture) => texture.id),
  )
  const addedTextureIds = candidate.textures
    .map((texture) => texture.id)
    .filter((textureId) => !beforeTextureIds.has(textureId))
  const retainedSourceTextureIds = sourceTextureIds.filter((textureId) =>
    candidateTextureIds.has(textureId),
  )
  const removedSourceTextureIds = sourceTextureIds.filter(
    (textureId) => !candidateTextureIds.has(textureId),
  )
  const addedTextureSet = new Set(addedTextureIds)
  let solidFaceCount = 0
  let textureFaceCount = 0
  let bakedFaceCount = 0
  for (const face of destination?.mesh.faces ?? []) {
    if (face.textureId === null) {
      solidFaceCount += 1
    } else if (addedTextureSet.has(face.textureId)) {
      bakedFaceCount += 1
    } else {
      textureFaceCount += 1
    }
  }

  const materialIdsOf = (parts: readonly PartRecord[]) => {
    const ids = new Set<string>()
    let assigned = 0
    for (const part of parts) {
      for (const face of part.mesh.faces) {
        if (face.materialId !== undefined && face.materialId !== null) {
          assigned += 1
          ids.add(face.materialId)
        }
      }
    }
    return { assigned, ids: [...ids].sort() }
  }
  const beforeMaterials = materialIdsOf(beforeParts)
  const afterMaterials = materialIdsOf(afterParts)
  const beforeMaterialSet = new Set(beforeMaterials.ids)
  const afterMaterialSet = new Set(afterMaterials.ids)

  const normalMapTextureIds = new Set<string>()
  const candidateNormalMaps = new Map<string, boolean>()
  for (const texture of candidate.textures) {
    candidateNormalMaps.set(texture.id, texture.normalMap !== undefined)
  }
  const beforeNormalMaps = new Map<string, boolean>()
  for (const texture of document.textures) {
    beforeNormalMaps.set(texture.id, texture.normalMap !== undefined)
  }
  for (const textureId of sourceTextureIds) {
    if (
      beforeNormalMaps.get(textureId) === true &&
      candidateNormalMaps.get(textureId) === true
    ) {
      normalMapTextureIds.add(textureId)
    }
  }

  const affectedClipIds: string[] = []
  let affectedTrackCount = 0
  let affectedKeyCount = 0
  let preservedTrackCount = 0
  let preservedKeyCount = 0
  for (const clip of document.clips) {
    let clipAffected = false
    for (const track of clip.tracks) {
      preservedTrackCount += 1
      preservedKeyCount += track.keys.length
      if (selectedIds.has(track.nodeId)) {
        clipAffected = true
        affectedTrackCount += 1
        affectedKeyCount += track.keys.length
      }
    }
    if (clipAffected) affectedClipIds.push(clip.id)
  }

  const retainedPartIds = destination === undefined ? [] : [destination.id]
  const removedPartIds = command.partIds.filter(
    (partId) => partId !== command.destinationId,
  )
  const bounded = {
    retainedParts: weldPreviewBoundedIds(retainedPartIds),
    removedParts: weldPreviewBoundedIds(removedPartIds),
    addedTextures: weldPreviewBoundedIds(addedTextureIds),
    removedTextures: weldPreviewBoundedIds(removedSourceTextureIds),
    retainedTextures: weldPreviewBoundedIds(retainedSourceTextureIds),
    beforeMaterials: weldPreviewBoundedIds(beforeMaterials.ids),
    afterMaterials: weldPreviewBoundedIds(afterMaterials.ids),
    removedMaterials: weldPreviewBoundedIds(
      beforeMaterials.ids.filter((id) => !afterMaterialSet.has(id)),
    ),
    addedMaterials: weldPreviewBoundedIds(
      afterMaterials.ids.filter((id) => !beforeMaterialSet.has(id)),
    ),
    affectedClips: weldPreviewBoundedIds(affectedClipIds),
  }
  const idListsTruncated = Object.values(bounded).some(
    (entry) => entry.truncated,
  )

  return {
    destinationId: command.destinationId,
    retainedPartIds: bounded.retainedParts.ids,
    removedPartIds: bounded.removedParts.ids,
    retainedPartCount: retainedPartIds.length,
    removedPartCount: removedPartIds.length,
    addedTextureIds: bounded.addedTextures.ids,
    removedTextureIds: bounded.removedTextures.ids,
    retainedTextureIds: bounded.retainedTextures.ids,
    idListsTruncated,
    geometry: {
      before: beforeGeometry,
      after: afterGeometry,
      faceDelta: afterGeometry.faceCount - beforeGeometry.faceCount,
      triangleDelta:
        afterGeometry.triangleCount - beforeGeometry.triangleCount,
      vertexDelta: afterGeometry.vertexCount - beforeGeometry.vertexCount,
    },
    paint: { solidFaceCount, textureFaceCount, bakedFaceCount },
    materials: {
      beforeAssignedFaceCount: beforeMaterials.assigned,
      afterAssignedFaceCount: afterMaterials.assigned,
      beforeMaterialIds: bounded.beforeMaterials.ids,
      afterMaterialIds: bounded.afterMaterials.ids,
      removedMaterialIds: bounded.removedMaterials.ids,
      addedMaterialIds: bounded.addedMaterials.ids,
      materialRecordCountBefore: document.materials?.length ?? 0,
      materialRecordCountAfter: candidate.materials?.length ?? 0,
    },
    relief: {
      conflictingTextureIds: [],
      retainedNormalMapTextureIds: [...normalMapTextureIds].sort(),
    },
    animation: {
      affectedClipIds: bounded.affectedClips.ids,
      affectedClipCount: affectedClipIds.length,
      affectedTrackCount,
      affectedKeyCount,
      preservedClipCount: document.clips.length,
      preservedTrackCount,
      preservedKeyCount,
    },
  }
}

/** Remap one native command issue path onto the weld-preview `command` field. */
function weldPreviewIssue(issueValue: EditDslIssue): EditDslIssue {
  const path =
    issueValue.path === 'commands[0]'
      ? 'command'
      : issueValue.path.startsWith('commands[0].')
        ? `command${issueValue.path.slice('commands[0]'.length)}`
        : issueValue.path
  return { ...issueValue, path }
}

/**
 * Read-only bulk-edit impact preview (aff.4). Scope resolution is exactly
 * the apply planner's, so previewed matches match what an edit would touch.
 * Hidden/locked flags come from the host `PartViewState` captured at
 * inspection. Nothing is mutated and no cursor is involved.
 */
function inspectBulkEditPreview(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'bulk-edit-preview' }>,
  partViewState: PartViewState,
): BulkEditPreviewResult {
  const resolved = inspectBulkEditMatch(document, query.scope, partViewState)
  if (!resolved.ok) {
    const error = resolved.error
    const code: InspectionErrorCode =
      error.code === 'part-scope-too-large' ? 'part-scope-too-large' : error.code
    failInspection(code, error.message)
  }
  const report = resolved.report
  return {
    kind: 'bulk-edit-preview',
    revision,
    partCount: report.partIds.length,
    partIds: report.partIds.slice(0, MAX_BULK_EDIT_PREVIEW_IDS),
    faceCount: report.faceCount,
    mappedFaceCount: report.mappedFaceCount,
    hiddenPartIds: report.hiddenPartIds.slice(0, MAX_BULK_EDIT_PREVIEW_IDS),
    hiddenPartCount: report.hiddenPartIds.length,
    lockedPartIds: report.lockedPartIds.slice(0, MAX_BULK_EDIT_PREVIEW_IDS),
    lockedPartCount: report.lockedPartIds.length,
  }
}

const SIMPLIFY_SKIP_REASON_ORDER: readonly SimplifySkipReason[] = [
  'locked',
  'hidden',
  'nonuniform-material',
  'nonuniform-appearance',
  'unsupported',
]

/** Summarize simplify rows; `skipReasonCounts` appears only when skipped > 0. */
function summarizeSimplifyRows(
  rows: readonly SimplifyPreviewRow[],
): SimplifyPreviewResult['totals'] {
  const totals: SimplifyPreviewResult['totals'] = {
    beforeTriangles: 0,
    afterTriangles: 0,
    savedTriangles: 0,
    simplifiableCount: 0,
    skippedCount: 0,
    unchangedCount: 0,
  }
  const reasonCounts = new Map<SimplifySkipReason, number>()
  for (const row of rows) {
    if (row.status === 'skipped') {
      totals.skippedCount += 1
      if (row.skipReason !== undefined) {
        reasonCounts.set(
          row.skipReason,
          (reasonCounts.get(row.skipReason) ?? 0) + 1,
        )
      }
      continue
    }
    totals.beforeTriangles += row.before.triangles
    totals.afterTriangles += row.after!.triangles
    if (row.status === 'simplifiable') {
      totals.simplifiableCount += 1
    } else {
      totals.unchangedCount += 1
    }
  }
  totals.savedTriangles = totals.beforeTriangles - totals.afterTriangles
  if (totals.skippedCount > 0) {
    const counts: Partial<Record<SimplifySkipReason, number>> = {}
    for (const reason of SIMPLIFY_SKIP_REASON_ORDER) {
      const count = reasonCounts.get(reason)
      if (count !== undefined && count > 0) {
        counts[reason] = count
      }
    }
    totals.skipReasonCounts = counts
  }
  return totals
}

const PREVIEW_SCAN_TOKEN_VERSION = 'v1'

interface PreviewBatchQueryIdentity {
  kind: 'simplify-preview' | 'primitive-segments-preview'
  groupId?: string
  partId?: string
  includeDescendants?: boolean
  segments?: RoundPrimitiveSegments
}

/** Deterministic hash of the query identity (kind, normalized scope, segments). */
function previewQueryIdentityHash(query: PreviewBatchQueryIdentity): string {
  return sha256HexDigest(
    canonicalJson({
      kind: query.kind,
      scope: scopedEcho(query),
      ...(query.kind === 'primitive-segments-preview'
        ? { segments: query.segments }
        : {}),
    }),
  )
}

/** Opaque continuation token pinning project identity and query identity. */
function previewBatchToken(
  projectToken: string,
  query: PreviewBatchQueryIdentity,
): string {
  return `${PREVIEW_SCAN_TOKEN_VERSION}.${sha256HexDigest(projectToken)}.${previewQueryIdentityHash(query)}`
}

/**
 * Validate a batched continuation cursor: revision must match the committed
 * revision (`stale-revision`), token must parse and match both the issuing
 * query (`invalid-arguments`) and project identity (`stale-revision`).
 */
function requirePreviewBatchCursor(
  cursor: SceneInspectionCursor | undefined,
  revision: number,
  projectToken: string,
  query: PreviewBatchQueryIdentity,
): void {
  requireCursorRevision(cursor, revision)
  if (cursor === undefined) {
    return
  }
  const token = cursor.token
  if (typeof token !== 'string' || token.trim().length === 0) {
    failInspection(
      'invalid-arguments',
      'batched continuation requires a cursor token',
    )
  }
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== PREVIEW_SCAN_TOKEN_VERSION) {
    failInspection('invalid-arguments', 'batched continuation token is invalid')
  }
  if (parts[2] !== previewQueryIdentityHash(query)) {
    failInspection(
      'invalid-arguments',
      'continuation cursor does not match this query',
    )
  }
  if (parts[1] !== sha256HexDigest(projectToken)) {
    failInspection(
      'stale-revision',
      'continuation cursor belongs to another project',
    )
  }
}

/**
 * Classify one bounded batch page starting at `offset`: at most
 * {@link MAX_PREVIEW_BATCH_PARTS} classifier calls (also the shared row cap)
 * and serialized rows fitting `pageBytes` (always at least one row when the
 * scope is non-empty). Returns the rows and the next part offset.
 */
function fitPreviewBatchRows<T>(
  scoped: readonly PartRecord[],
  offset: number,
  pageBytes: number,
  classify: (part: PartRecord) => T,
): { rows: T[]; nextOffset: number } {
  const rows: T[] = []
  // JSON array brackets count against the page byte budget too.
  let bytes = 2
  let index = offset
  const end = Math.min(
    scoped.length,
    offset + MAX_PREVIEW_BATCH_PARTS,
    offset + MAX_INSPECTION_PAGE_ROWS,
  )
  while (index < end) {
    const row = classify(scoped[index]!)
    const rowBytes = utf8ByteLength(JSON.stringify(row))
    const addedBytes = rowBytes + (rows.length > 0 ? 1 : 0)
    if (rows.length > 0 && bytes + addedBytes > pageBytes) {
      break
    }
    rows.push(row)
    bytes += addedBytes
    index += 1
  }
  return { rows, nextOffset: index }
}

/**
 * Read-only simplify preview for one scope. Scope resolution reuses
 * {@link resolveScopedParts} exactly (unknown group/part codes included);
 * hidden/locked come from the host `PartViewState` captured by
 * `inspectDetails`. Each scoped part is classified on a copy, so the
 * document, revision, selection and undo history never move. Default mode
 * classifies the whole scope once (at most 512 parts) and reports full-scope
 * totals on every row page. `batched: true` traverses any scope size in
 * bounded pages, classifying only the returned batch from the cursor offset.
 */
function inspectSimplifyPreview(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'simplify-preview' }>,
  partViewState: PartViewState,
  projectToken: string,
): SimplifyPreviewResult {
  if (query.batched === true) {
    requirePreviewBatchCursor(query.cursor, revision, projectToken, query)
    const scoped = resolveScopedParts(document, query)
    const offset = pageOffset(query.cursor, scoped.length)
    const { rows, nextOffset } = fitPreviewBatchRows(
      scoped,
      offset,
      MAX_SIMPLIFY_PAGE_BYTES,
      (part) => classifySimplifyPart(document, part, partViewState).row,
    )
    return {
      kind: 'simplify-preview',
      revision,
      scope: scopedEcho(query),
      batched: true,
      scopePartCount: scoped.length,
      rows,
      totals: summarizeSimplifyRows(rows),
      nextCursor:
        nextOffset < scoped.length
          ? {
              revision,
              offset: nextOffset,
              token: previewBatchToken(projectToken, query),
            }
          : null,
    }
  }

  requireCursorRevision(query.cursor, revision)
  const scoped = resolveScopedParts(document, query)
  if (scoped.length > MAX_SIMPLIFY_PREVIEW_PARTS) {
    failInspection(
      'simplify-scope-too-large',
      `simplify preview scope has ${scoped.length} parts, exceeding the cap of ${MAX_SIMPLIFY_PREVIEW_PARTS}`,
    )
  }

  const rows = scoped.map((part) => classifySimplifyPart(document, part, partViewState).row)
  const totals = summarizeSimplifyRows(rows)

  const offset = pageOffset(query.cursor, rows.length)
  const pageCount = geometryFittingCount(rows, offset, MAX_SIMPLIFY_PAGE_BYTES)
  const nextOffset = offset + pageCount
  return {
    kind: 'simplify-preview',
    revision,
    scope: scopedEcho(query),
    rows: rows.slice(offset, nextOffset),
    totals,
    nextCursor: nextOffset < rows.length ? { revision, offset: nextOffset } : null,
  }
}

/** Cap one affected id list for a pack preview, reporting truncation. */
function capPackPreviewIds(ids: readonly string[]): {
  ids: string[]
  truncated: boolean
} {
  return ids.length > MAX_PACK_PREVIEW_IDS
    ? { ids: ids.slice(0, MAX_PACK_PREVIEW_IDS), truncated: true }
    : { ids: [...ids], truncated: false }
}

/**
 * Read-only pack preview for one scope. Scope resolution reuses
 * {@link resolveScopedParts} exactly; the shared classifier and sheet planner
 * run without allocating pixels. Rows page in document order, while the
 * projected sheet, affected ids and statuses always cover the full scope.
 */
function inspectPackPreview(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'pack-preview' }>,
  partViewState: PartViewState,
): PackPreviewResult {
  requireCursorRevision(query.cursor, revision)
  const scoped = resolveScopedParts(document, query)
  if (scoped.length > MAX_PACK_PREVIEW_PARTS) {
    failInspection(
      'pack-scope-too-large',
      `pack preview scope has ${scoped.length} parts, exceeding the cap of ${MAX_PACK_PREVIEW_PARTS}`,
    )
  }

  const options = {
    ...(query.solidIslandSize === undefined
      ? {}
      : { solidIslandSize: query.solidIslandSize }),
    ...(query.gutter === undefined ? {} : { gutter: query.gutter }),
  }
  const preview = previewPackScope(document, {
    parts: scoped,
    viewState: partViewState,
    options,
  })
  const effectiveOptions = {
    solidIslandSize:
      query.solidIslandSize ?? DEFAULT_SOLID_ISLAND_SIZE,
    gutter: query.gutter ?? DEFAULT_SHEET_GUTTER,
    maxAxis: DEFAULT_MAX_SHEET_AXIS,
    maxPixels: DEFAULT_MAX_SHEET_PIXELS,
  }

  let status: PackPreviewResult['status'] = 'ready'
  let sheet: PackPreviewResult['sheet'] = null
  let affected: PackPreviewResult['affected'] = null
  let required: PackPreviewResult['required'] = null
  let blockedTextureIds: string[] = []
  let failurePartId: string | undefined
  let failureFaceId: string | undefined
  let message: string | null = null

  if (preview.status === 'blocked') {
    status = 'blocked'
    blockedTextureIds = preview.blockedTextureIds
    message = preview.message
  } else if (preview.status === 'failed') {
    const failure = preview.failure
    if (failure.code === 'overflow') {
      status = 'overflow'
      required = { ...failure.required }
    } else if (failure.code === 'unsupported-uv') {
      status = 'unsupported-uv'
      failurePartId = failure.partId
      failureFaceId = failure.faceId
    } else {
      status = 'no-scope'
    }
    message = failure.message
  } else {
    const plan = preview.plan
    sheet = {
      width: plan.width,
      height: plan.height,
      usedWidth: plan.usedWidth,
      usedHeight: plan.usedHeight,
      usedArea: plan.usedArea,
      sheetArea: plan.sheetArea,
      sourceRegions: plan.sourceRegions,
      solidIslands: plan.solidIslands,
    }
    const partIds = capPackPreviewIds(plan.affectedPartIds)
    const faceIds = capPackPreviewIds(plan.affectedFaceIds)
    const textureIds = capPackPreviewIds(plan.affectedTextureIds)
    affected = {
      partIds: partIds.ids,
      faceIds: faceIds.ids,
      textureIds: textureIds.ids,
      removedTextureIds: [...plan.removedTextureIds],
      retainedTextureIds: [...plan.retainedTextureIds],
      partCount: plan.affectedPartIds.length,
      faceCount: plan.affectedFaceIds.length,
      textureCount: plan.affectedTextureIds.length,
      truncated: partIds.truncated || faceIds.truncated || textureIds.truncated,
    }
  }

  const rows: PackPreviewRow[] = preview.rows.map((row) => ({ ...row }))
  const offset = pageOffset(query.cursor, rows.length)
  const pageCount = geometryFittingCount(rows, offset, MAX_SIMPLIFY_PAGE_BYTES)
  const nextOffset = offset + pageCount
  return {
    kind: 'pack-preview',
    revision,
    scope: scopedEcho(query),
    options: effectiveOptions,
    status,
    sheet,
    ...(failurePartId === undefined ? {} : { failurePartId }),
    ...(failureFaceId === undefined ? {} : { failureFaceId }),
    required,
    blockedTextureIds,
    affected,
    rows: rows.slice(offset, nextOffset),
    message,
    nextCursor:
      nextOffset < rows.length ? { revision, offset: nextOffset } : null,
  }
}

/** Per-part mesh aggregates for primitive-segments rows (same triangle counting as geometry). */
function primitiveSegmentsPartCounts(
  part: PartRecord,
): PrimitiveSegmentsPreviewRow['before'] {
  let triangles = 0
  for (const face of part.mesh.faces) {
    triangles += Math.max(0, face.vertexIds.length - 2)
  }
  return {
    polygons: part.mesh.faces.length,
    triangles,
    vertices: part.mesh.vertices.length,
  }
}

/**
 * Structural signature for rebuild-recognition: exact vertex positions
 * in mesh order, face loops as vertex-index sequences, and authored
 * smooth-shading/two-sided flags per face. Ids, base colour, texture
 * mapping and material assignment are excluded (paint guards classify
 * those separately).
 */
function primitiveMeshStructureSignature(mesh: PartRecord['mesh']): string {
  const indexByVertexId = new Map(
    mesh.vertices.map((vertex, index) => [vertex.id, index] as const),
  )
  const vertices = mesh.vertices
    .map(
      (vertex) =>
        `${geometryNumberKey(vertex.position.x)},${geometryNumberKey(vertex.position.y)},${geometryNumberKey(vertex.position.z)}`,
    )
    .join(';')
  const faces = mesh.faces
    .map((face) => {
      const loop = face.vertexIds
        .map((vertexId) => {
          const index = indexByVertexId.get(vertexId)
          return index === undefined ? `?${vertexId}` : String(index)
        })
        .join('.')
      const shading = isFaceSmoothShading(face) ? 's' : 'f'
      const sidedness = isFaceTwoSided(face) ? 't' : 'o'
      return `${loop}#${shading}${sidedness}`
    })
    .join(';')
  return `v[${vertices}]f[${faces}]`
}

interface PrimitiveRecognition {
  /** Recognized primitive kind by count candidate, when identified. */
  candidateKind: PrimitiveKind | null
  /** Round candidate current segments, when a round topology matches by count. */
  roundSegments: RoundPrimitiveSegments | null
  /** Smooth-shading builder parameter that structurally matches, when recognized. */
  smoothShading: boolean | null
}

const primitiveRecognitionCache = new Map<string, PrimitiveRecognition>()

function roundCandidateForCounts(
  vertexCount: number,
  faceCount: number,
): { kind: RoundPrimitiveKind; segments: RoundPrimitiveSegments } | null {
  for (const kind of ROUND_PRIMITIVE_KINDS) {
    for (const segments of ROUND_PRIMITIVE_SEGMENT_VALUES) {
      const probe = createPrimitiveMesh(kind, {
        idPrefix: 'probe',
        segments,
        smoothShading: false,
      })
      if (probe.vertices.length === vertexCount && probe.faces.length === faceCount) {
        return { kind, segments }
      }
    }
  }
  return null
}

/**
 * Recognize a part mesh against builder output. Parts store no
 * primitive descriptor (PartRecord is node fields + mesh only), so
 * recognition is rebuild-compare: the (vertex, face) counts identify
 * at most one round candidate (segments ∈ {8,16,32} for every round
 * kind — cylinder radial with ngon caps, tube radial on both walls,
 * sphere width with rings = segments/2−1), and the structural
 * signature must then deep-equal builder output at that candidate for
 * smoothShading ∈ {false, true}. A count-matched round candidate with
 * no structural match is an edited mesh; a mesh matching a non-round
 * builder exactly (or no candidate at all) is an unsupported kind.
 * Results are cached by structural signature (builders are pure).
 */
function recognizePrimitivePart(part: PartRecord): PrimitiveRecognition {
  const signature = primitiveMeshStructureSignature(part.mesh)
  const cached = primitiveRecognitionCache.get(signature)
  if (cached !== undefined) {
    return cached
  }

  const round = roundCandidateForCounts(
    part.mesh.vertices.length,
    part.mesh.faces.length,
  )
  let result: PrimitiveRecognition
  if (round !== null) {
    let matchedSmooth: boolean | null = null
    for (const smoothShading of [false, true] as const) {
      const built = createPrimitiveMesh(round.kind, {
        idPrefix: 'probe',
        segments: round.segments,
        smoothShading,
      })
      if (primitiveMeshStructureSignature(built) === signature) {
        matchedSmooth = smoothShading
        break
      }
    }
    result = {
      candidateKind: round.kind,
      roundSegments: round.segments,
      smoothShading: matchedSmooth,
    }
  } else {
    let candidateKind: PrimitiveKind | null = null
    for (const kind of [
      'box',
      'chamfered-box',
      'plane',
      'wedge',
      'pyramid',
      'car-body',
    ] as const) {
      const built = createPrimitiveMesh(kind, { idPrefix: 'probe' })
      if (
        built.vertices.length === part.mesh.vertices.length &&
        built.faces.length === part.mesh.faces.length &&
        primitiveMeshStructureSignature(built) === signature
      ) {
        candidateKind = kind
        break
      }
    }
    result = { candidateKind, roundSegments: null, smoothShading: null }
  }
  primitiveRecognitionCache.set(signature, result)
  return result
}

/** Classification of one scoped part, shared by preview and `set-primitive-segments`. */
interface PrimitiveSegmentsClassification {
  row: PrimitiveSegmentsPreviewRow
  /** Rebuilt part copy (material reapplied); present only when `eligible`. */
  rebuiltPart: PartRecord | null
}

function skippedSegmentsClassification(
  part: PartRecord,
  before: PrimitiveSegmentsPreviewRow['before'],
  skipReason: PrimitiveSegmentsSkipReason,
  recognition: PrimitiveRecognition,
): PrimitiveSegmentsClassification {
  return {
    row: {
      partId: part.id,
      name: part.name,
      status: 'skipped',
      skipReason,
      ...(recognition.candidateKind !== null
        ? { primitiveKind: recognition.candidateKind }
        : {}),
      ...(recognition.roundSegments !== null
        ? { currentSegments: recognition.roundSegments }
        : {}),
      before,
      savedTriangles: 0,
    },
    rebuiltPart: null,
  }
}

/**
 * Classify one part for a primitive-segments preview/apply at the
 * target segment count. Precedence: hidden, locked, mapped-paint,
 * nonuniform-material, painted-mesh, nonuniform-appearance,
 * unsupported-kind, edited-mesh. Eligible rebuilds use the recognized
 * smooth-shading parameter and reapply the part's compatible uniform
 * authored appearance (base colour, material binding, unlit, emission,
 * map tint, alpha fields); the rebuilt mesh is fresh builder output with
 * `idPrefix = part.id`.
 */
function classifyPrimitiveSegmentsPart(
  part: PartRecord,
  targetSegments: RoundPrimitiveSegments,
  viewState: PartViewState,
): PrimitiveSegmentsClassification {
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.primitiveSegmentsPartClassifications += 1
  const before = primitiveSegmentsPartCounts(part)
  const recognition = recognizePrimitivePart(part)

  if (isPartHidden(part.id, viewState)) {
    return skippedSegmentsClassification(part, before, 'hidden', recognition)
  }
  if (isPartLocked(part.id, viewState)) {
    return skippedSegmentsClassification(part, before, 'locked', recognition)
  }
  if (part.mesh.faces.some((face) => face.textureId !== null)) {
    return skippedSegmentsClassification(part, before, 'mapped-paint', recognition)
  }
  const appearanceConflict = compareFaceAppearance(part.mesh.faces, {
    includeShadingFlags: false,
  })
  if (appearanceConflict === 'nonuniform-material') {
    return skippedSegmentsClassification(part, before, 'nonuniform-material', recognition)
  }
  if (appearanceConflict === 'painted-mesh') {
    return skippedSegmentsClassification(part, before, 'painted-mesh', recognition)
  }
  if (appearanceConflict === 'nonuniform-appearance') {
    return skippedSegmentsClassification(part, before, 'nonuniform-appearance', recognition)
  }
  if (recognition.roundSegments === null) {
    return skippedSegmentsClassification(part, before, 'unsupported-kind', recognition)
  }
  if (recognition.smoothShading === null || recognition.candidateKind === null) {
    return skippedSegmentsClassification(part, before, 'edited-mesh', recognition)
  }

  const kind = recognition.candidateKind as RoundPrimitiveKind
  const currentSegments = recognition.roundSegments
  const baseRow = {
    partId: part.id,
    name: part.name,
    primitiveKind: kind,
    currentSegments,
    before,
  }
  if (targetSegments === currentSegments) {
    return {
      row: { ...baseRow, status: 'unchanged', after: before, savedTriangles: 0 },
      rebuiltPart: null,
    }
  }

  const appearanceTemplate = part.mesh.faces[0]
  const uniformColor = appearanceTemplate?.baseColor ?? [200, 200, 200, 255]
  const builtMesh = createPrimitiveMesh(kind, {
    idPrefix: part.id,
    baseColor: [...uniformColor] as typeof uniformColor,
    segments: targetSegments,
    smoothShading: recognition.smoothShading,
  })
  const faces = builtMesh.faces.map((face) => ({
    ...face,
    ...(appearanceTemplate === undefined
      ? {}
      : faceAppearanceFields(appearanceTemplate)),
  }))
  const rebuiltPart: PartRecord = {
    ...part,
    mesh: { vertices: builtMesh.vertices, faces },
  }
  const after = primitiveSegmentsPartCounts(rebuiltPart)
  return {
    row: {
      ...baseRow,
      status: 'eligible',
      after,
      savedTriangles: before.triangles - after.triangles,
    },
    rebuiltPart,
  }
}

const PRIMITIVE_SEGMENTS_SKIP_REASON_ORDER: readonly PrimitiveSegmentsSkipReason[] = [
  'hidden',
  'locked',
  'mapped-paint',
  'nonuniform-material',
  'painted-mesh',
  'nonuniform-appearance',
  'unsupported-kind',
  'edited-mesh',
  'segments-out-of-range',
]

/** Summarize primitive-segments rows; `skipReasonCounts` appears only when skipped > 0. */
function summarizePrimitiveSegmentsRows(
  rows: readonly PrimitiveSegmentsPreviewRow[],
): PrimitiveSegmentsPreviewResult['totals'] {
  const totals: PrimitiveSegmentsPreviewResult['totals'] = {
    beforeTriangles: 0,
    afterTriangles: 0,
    savedTriangles: 0,
    eligibleCount: 0,
    skippedCount: 0,
    unchangedCount: 0,
  }
  const reasonCounts = new Map<PrimitiveSegmentsSkipReason, number>()
  for (const row of rows) {
    if (row.status === 'skipped') {
      totals.skippedCount += 1
      if (row.skipReason !== undefined) {
        reasonCounts.set(
          row.skipReason,
          (reasonCounts.get(row.skipReason) ?? 0) + 1,
        )
      }
      continue
    }
    totals.beforeTriangles += row.before.triangles
    totals.afterTriangles += row.after!.triangles
    if (row.status === 'eligible') {
      totals.eligibleCount += 1
    } else {
      totals.unchangedCount += 1
    }
  }
  totals.savedTriangles = totals.beforeTriangles - totals.afterTriangles
  if (totals.skippedCount > 0) {
    const counts: Partial<Record<PrimitiveSegmentsSkipReason, number>> = {}
    for (const reason of PRIMITIVE_SEGMENTS_SKIP_REASON_ORDER) {
      const count = reasonCounts.get(reason)
      if (count !== undefined && count > 0) {
        counts[reason] = count
      }
    }
    totals.skipReasonCounts = counts
  }
  return totals
}

/**
 * Read-only primitive-segments preview. Scope, paging, batched traversal
 * and totals mirror `simplify-preview`; classification is rebuild-recognition
 * on copies, so nothing mutates.
 */
function inspectPrimitiveSegmentsPreview(
  document: ProjectDocument,
  revision: number,
  query: Extract<SceneInspectionQuery, { kind: 'primitive-segments-preview' }>,
  partViewState: PartViewState,
  projectToken: string,
): PrimitiveSegmentsPreviewResult {
  if (query.batched === true) {
    requirePreviewBatchCursor(query.cursor, revision, projectToken, query)
    const scoped = resolveScopedParts(document, query)
    const offset = pageOffset(query.cursor, scoped.length)
    const { rows, nextOffset } = fitPreviewBatchRows(
      scoped,
      offset,
      MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES,
      (part) =>
        classifyPrimitiveSegmentsPart(part, query.segments, partViewState).row,
    )
    return {
      kind: 'primitive-segments-preview',
      revision,
      scope: scopedEcho(query),
      batched: true,
      scopePartCount: scoped.length,
      rows,
      totals: summarizePrimitiveSegmentsRows(rows),
      nextCursor:
        nextOffset < scoped.length
          ? {
              revision,
              offset: nextOffset,
              token: previewBatchToken(projectToken, query),
            }
          : null,
    }
  }

  requireCursorRevision(query.cursor, revision)
  const scoped = resolveScopedParts(document, query)
  if (scoped.length > MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS) {
    failInspection(
      'primitive-segments-scope-too-large',
      `primitive-segments preview scope has ${scoped.length} parts, exceeding the cap of ${MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS}`,
    )
  }

  const rows = scoped.map(
    (part) => classifyPrimitiveSegmentsPart(part, query.segments, partViewState).row,
  )
  const totals = summarizePrimitiveSegmentsRows(rows)

  const offset = pageOffset(query.cursor, rows.length)
  const pageCount = geometryFittingCount(rows, offset, MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES)
  const nextOffset = offset + pageCount
  return {
    kind: 'primitive-segments-preview',
    revision,
    scope: scopedEcho(query),
    rows: rows.slice(offset, nextOffset),
    totals,
    nextCursor: nextOffset < rows.length ? { revision, offset: nextOffset } : null,
  }
}

type AffectedKind =
  | 'part'
  | 'face'
  | 'group'
  | 'clip'
  | 'texture'
  | 'material'
  | 'camera'
  | 'vertex'

const AFFECTED_SET_BY_KIND: Record<
  AffectedKind,
  | 'partIds'
  | 'faceIds'
  | 'groupIds'
  | 'clipIds'
  | 'textureIds'
  | 'materialIds'
  | 'cameraIds'
  | 'vertexIds'
> = {
  part: 'partIds',
  face: 'faceIds',
  group: 'groupIds',
  clip: 'clipIds',
  texture: 'textureIds',
  material: 'materialIds',
  camera: 'cameraIds',
  vertex: 'vertexIds',
}

function recordAffected(
  affected: MutableAffected,
  kind: AffectedKind,
  id: string,
): void {
  affected[AFFECTED_SET_BY_KIND[kind]].add(id)
}

/** Emit optional ID families only when the commit changed at least one. */
function affectedIds(affected: Required<EditBatchAffectedIds>): EditBatchAffectedIds {
  const result: EditBatchAffectedIds = {
    partIds: affected.partIds,
    faceIds: affected.faceIds,
  }
  if (affected.clipIds.length > 0) {
    result.clipIds = affected.clipIds
  }
  if (affected.groupIds.length > 0) {
    result.groupIds = affected.groupIds
  }
  if (affected.textureIds.length > 0) {
    result.textureIds = affected.textureIds
  }
  if (affected.materialIds.length > 0) {
    result.materialIds = affected.materialIds
  }
  if (affected.cameraIds.length > 0) {
    result.cameraIds = affected.cameraIds
  }
  if (affected.vertexIds.length > 0) {
    result.vertexIds = affected.vertexIds
  }
  if (affected.sharedRigChanged) {
    result.sharedRigChanged = true
  }
  return result
}

/**
 * Ids present in `afterIds` but not `beforeIds` (created, in after-document
 * order) and ids present only in `beforeIds` (removed, in before-document
 * order), counted from the id sets themselves so the counts are exact even
 * when a later bounding step caps the returned lists.
 */
function diffIdLists(
  beforeIds: readonly string[],
  afterIds: readonly string[],
): { created: string[]; removed: string[] } {
  const beforeSet = new Set(beforeIds)
  const afterSet = new Set(afterIds)
  return {
    created: afterIds.filter((id) => !beforeSet.has(id)),
    removed: beforeIds.filter((id) => !afterSet.has(id)),
  }
}

function faceIdsOf(document: ProjectDocument): string[] {
  const ids: string[] = []
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      ids.push(face.id)
    }
  }
  return ids
}

/**
 * Bound the six compact id lists by the shared per-list row cap and the
 * shared byte budget, filled in list order. The first id overall is always
 * kept, mirroring the inspection-page convention of at least one row.
 */
function boundCompactIdLists(lists: readonly (readonly string[])[]): {
  bounded: string[][]
  truncated: boolean
} {
  const bounded: string[][] = []
  let truncated = false
  let bytes = 0
  let exhausted = false
  for (const list of lists) {
    const kept: string[] = []
    bounded.push(kept)
    for (const id of list) {
      if (exhausted) {
        truncated = true
        break
      }
      if (kept.length >= MAX_COMPACT_RESULT_IDS_PER_LIST) {
        // Row cap binds this list only; later lists may still fit the budget.
        truncated = true
        break
      }
      const cost = utf8ByteLength(JSON.stringify(id)) + 1
      if (bytes > 0 && bytes + cost > MAX_COMPACT_RESULT_BYTES) {
        truncated = true
        exhausted = true
        break
      }
      kept.push(id)
      bytes += cost
    }
  }
  return { bounded, truncated }
}

/**
 * Compact result for one committed batch, computed from the actual
 * before/after document diff rather than estimated from the commands: an
 * entity created and removed inside the same batch appears in neither list
 * and contributes no count, and a no-op batch reports zero counts with the
 * unchanged totals. Totals come from {@link sceneTotals}, the same counting
 * the summary query uses, so the two reconcile exactly.
 */
function compactEditResult(
  before: ProjectDocument,
  after: ProjectDocument,
  revision: number,
): CompactEditBatchResult {
  const parts = diffIdLists(
    before.parts.map((part) => part.id),
    after.parts.map((part) => part.id),
  )
  const groups = diffIdLists(
    before.groups.map((group) => group.id),
    after.groups.map((group) => group.id),
  )
  const clips = diffIdLists(
    before.clips.map((clip) => clip.id),
    after.clips.map((clip) => clip.id),
  )
  const faces = diffIdLists(faceIdsOf(before), faceIdsOf(after))
  const totals = sceneTotals(after)
  const beforeTotals = sceneTotals(before)
  const { bounded, truncated } = boundCompactIdLists([
    parts.created,
    groups.created,
    clips.created,
    parts.removed,
    groups.removed,
    clips.removed,
  ])
  const [
    createdPartIds,
    createdGroupIds,
    createdClipIds,
    removedPartIds,
    removedGroupIds,
    removedClipIds,
  ] = bounded
  return {
    revision,
    createdPartIds,
    createdGroupIds,
    createdClipIds,
    removedPartIds,
    removedGroupIds,
    removedClipIds,
    added: {
      partCount: parts.created.length,
      groupCount: groups.created.length,
      faceCount: faces.created.length,
      clipCount: clips.created.length,
    },
    removed: {
      partCount: parts.removed.length,
      groupCount: groups.removed.length,
      faceCount: faces.removed.length,
      clipCount: clips.removed.length,
    },
    faceDelta: totals.faceCount - beforeTotals.faceCount,
    totals,
    truncated,
  }
}

/**
 * Whether the stored Shared Rig declaration differs between two snapshots.
 * Live edits that merely make a declaration stale do not count: only a
 * committed capture, replacement or removal changes the stored definition.
 */
function sharedRigChangedBetween(
  before: ProjectDocument,
  after: ProjectDocument,
): boolean {
  const previous = before.sharedRig
  const next = after.sharedRig
  if (previous === undefined || next === undefined) {
    return previous !== next
  }
  return !sharedRigDefinitionsEqual(previous, next)
}

/**
 * One committed step of the changes journal: the net document diff between
 * consecutive committed snapshots. Entries are computed from before/after
 * snapshots (the same source as the compact edit result), never from
 * per-command affected lists, so an entity created and removed inside one
 * step appears in neither list and affected ids are never double-counted.
 * `bytes` is the UTF-8 length of the serialized entry lists and drives the
 * journal byte caps.
 */
interface ChangeJournalEntry {
  fromRevision: number
  toRevision: number
  createdPartIds: string[]
  modifiedPartIds: string[]
  removedPartIds: string[]
  createdGroupIds: string[]
  modifiedGroupIds: string[]
  removedGroupIds: string[]
  createdClipIds: string[]
  modifiedClipIds: string[]
  removedClipIds: string[]
  createdFaceIds: string[]
  modifiedFaceIds: string[]
  removedFaceIds: string[]
  createdTextureIds: string[]
  modifiedTextureIds: string[]
  removedTextureIds: string[]
  paintChanges: SceneInspectionPaintChange[]
  keyChanges: SceneInspectionKeyChange[]
  sharedRigChanged: boolean
  bytes: number
}

/** Id-list fields of a journal entry and of a changes result, in row order. */
const CHANGE_ID_LIST_KEYS = [
  'createdPartIds',
  'modifiedPartIds',
  'removedPartIds',
  'createdGroupIds',
  'modifiedGroupIds',
  'removedGroupIds',
  'createdClipIds',
  'modifiedClipIds',
  'removedClipIds',
  'createdFaceIds',
  'modifiedFaceIds',
  'removedFaceIds',
  'createdTextureIds',
  'modifiedTextureIds',
  'removedTextureIds',
] as const

type ChangeIdListKey = (typeof CHANGE_ID_LIST_KEYS)[number]

type ChangeEvent = 'created' | 'modified' | 'removed'

/**
 * Process-local deterministic work counters for the Meridian load and
 * lighting performance regressions (5az/7s9/p4t). Counters are test and
 * probe seams only; they never change behavior.
 */
export interface LiveEditorPerformanceCounters {
  sourceSignatureCalls: number
  sourceSignatureComputations: number
  sourceSignatureCacheHits: number
  sourceSignatureMissing: number
  inspectionPasses: number
  inspectionRows: number
  inspectionSourceSignatureComputations: number
  inspectionSourceSignatureCacheHits: number
  propagationCalls: number
  propagationSkippedUnchanged: number
  propagationRefreshes: number
  propagationSourceSignatureComputations: number
  propagationSourceSignatureCacheHits: number
  refreshSourceSignatureComputations: number
  refreshSourceSignatureCacheHits: number
  changeEntryFastPaths: number
  changeEntryFullPaths: number
  changeEntryFaceMapBuilds: number
  changeEntryRecordJsonComparisons: number
  changeEntryTexturePixelScans: number
  simplifyPartClassifications: number
  primitiveSegmentsPartClassifications: number
}

const OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS: LiveEditorPerformanceCounters = {
  sourceSignatureCalls: 0,
  sourceSignatureComputations: 0,
  sourceSignatureCacheHits: 0,
  sourceSignatureMissing: 0,
  inspectionPasses: 0,
  inspectionRows: 0,
  inspectionSourceSignatureComputations: 0,
  inspectionSourceSignatureCacheHits: 0,
  propagationCalls: 0,
  propagationSkippedUnchanged: 0,
  propagationRefreshes: 0,
  propagationSourceSignatureComputations: 0,
  propagationSourceSignatureCacheHits: 0,
  refreshSourceSignatureComputations: 0,
  refreshSourceSignatureCacheHits: 0,
  changeEntryFastPaths: 0,
  changeEntryFullPaths: 0,
  changeEntryFaceMapBuilds: 0,
  changeEntryRecordJsonComparisons: 0,
  changeEntryTexturePixelScans: 0,
  simplifyPartClassifications: 0,
  primitiveSegmentsPartClassifications: 0,
}

function emptyPerformanceCounters(): LiveEditorPerformanceCounters {
  return {
    sourceSignatureCalls: 0,
    sourceSignatureComputations: 0,
    sourceSignatureCacheHits: 0,
    sourceSignatureMissing: 0,
    inspectionPasses: 0,
    inspectionRows: 0,
    inspectionSourceSignatureComputations: 0,
    inspectionSourceSignatureCacheHits: 0,
    propagationCalls: 0,
    propagationSkippedUnchanged: 0,
    propagationRefreshes: 0,
    propagationSourceSignatureComputations: 0,
    propagationSourceSignatureCacheHits: 0,
    refreshSourceSignatureComputations: 0,
    refreshSourceSignatureCacheHits: 0,
    changeEntryFastPaths: 0,
    changeEntryFullPaths: 0,
    changeEntryFaceMapBuilds: 0,
    changeEntryRecordJsonComparisons: 0,
    changeEntryTexturePixelScans: 0,
    simplifyPartClassifications: 0,
    primitiveSegmentsPartClassifications: 0,
  }
}

/** Reset counters (tests/probes only); never affects live state. */
export function resetLiveEditorPerformanceCounters(): void {
  Object.assign(
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS,
    emptyPerformanceCounters(),
  )
}

/** Snapshot of deterministic work counters (tests/probes only). */
export function readLiveEditorPerformanceCounters(): LiveEditorPerformanceCounters {
  return { ...OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS }
}

type SourceSignatureScope = 'inspection' | 'propagation' | 'refresh'

interface SourceSignatureSnapshot {
  groups: readonly ProjectDocument['groups'][number][]
  parts: readonly PartRecord[]
  textures: ReadonlyArray<ProjectDocument['textures'][number] | undefined>
}

interface SourceSignatureCacheEntry extends SourceSignatureSnapshot {
  document: ProjectDocument
  signature: string | null
}

interface SourceSignatureCache {
  scope: SourceSignatureScope
  entries: Map<string, SourceSignatureCacheEntry[]>
}

function createSourceSignatureCache(
  scope: SourceSignatureScope,
): SourceSignatureCache {
  return { scope, entries: new Map() }
}

function recordSourceSignatureCacheHit(cache: SourceSignatureCache): void {
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.sourceSignatureCacheHits += 1
  if (cache.scope === 'inspection') {
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.inspectionSourceSignatureCacheHits += 1
  } else if (cache.scope === 'propagation') {
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.propagationSourceSignatureCacheHits += 1
  } else {
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.refreshSourceSignatureCacheHits += 1
  }
}

function recordSourceSignatureComputation(cache: SourceSignatureCache): void {
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.sourceSignatureCalls += 1
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.sourceSignatureComputations += 1
  if (cache.scope === 'inspection') {
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.inspectionSourceSignatureComputations += 1
  } else if (cache.scope === 'propagation') {
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.propagationSourceSignatureComputations += 1
  } else {
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.refreshSourceSignatureComputations += 1
  }
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

type TextureRecordOf = ProjectDocument['textures'][number]

/** Pixel-exact texture comparison (records also carry a byte buffer). */
function textureRecordChanged(
  before: TextureRecordOf,
  after: TextureRecordOf,
  compareJson: (left: unknown, right: unknown) => boolean,
): boolean {
  if (
    before.ownerPartId !== after.ownerPartId ||
    before.width !== after.width ||
    before.height !== after.height ||
    before.kind !== after.kind ||
    !compareJson(before.source, after.source) ||
    before.pixels.length !== after.pixels.length
  ) {
    return true
  }
  if (before.pixels.length > 0) {
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.changeEntryTexturePixelScans += 1
  }
  for (let index = 0; index < before.pixels.length; index += 1) {
    if (before.pixels[index] !== after.pixels[index]) {
      return true
    }
  }
  return false
}

interface LocatedFaceRecord {
  partId: string
  face: Face
}

function faceRecordsOf(document: ProjectDocument): Map<string, LocatedFaceRecord> {
  const records = new Map<string, LocatedFaceRecord>()
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      records.set(face.id, { partId: part.id, face })
    }
  }
  return records
}

/**
 * Empty journal entry with the exact serialized byte accounting of a full
 * diff that found no changes.
 */
function emptyChangeEntry(
  fromRevision: number,
  toRevision: number,
): ChangeJournalEntry {
  const entry: Omit<ChangeJournalEntry, 'bytes'> = {
    fromRevision,
    toRevision,
    createdPartIds: [],
    modifiedPartIds: [],
    removedPartIds: [],
    createdGroupIds: [],
    modifiedGroupIds: [],
    removedGroupIds: [],
    createdClipIds: [],
    modifiedClipIds: [],
    removedClipIds: [],
    createdFaceIds: [],
    modifiedFaceIds: [],
    removedFaceIds: [],
    createdTextureIds: [],
    modifiedTextureIds: [],
    removedTextureIds: [],
    paintChanges: [],
    keyChanges: [],
    sharedRigChanged: false,
  }
  return { ...entry, bytes: utf8ByteLength(JSON.stringify(entry)) }
}

/**
 * Diff two consecutive committed snapshots into one journal entry. Modified
 * means present on both sides with different JSON content (part/group/clip
 * records, face records plus owning part), with two content rules JSON
 * cannot see: a face whose texture pixels changed is modified and counts
 * as a paint change, and key changes are reported per clip target as the
 * frames created, modified or deleted in this step. Over-reporting a
 * modification is safe (the caller refetches); under-reporting is not, so
 * comparisons err toward `modified`.
 *
 * Presentation-only commits keep the immutable parts, groups, clips,
 * textures and sharedRig references identical. That fast path returns the
 * empty entry directly without building face maps, comparing per-record
 * JSON or scanning texture pixels.
 */
function buildChangeEntry(
  before: ProjectDocument,
  after: ProjectDocument,
  fromRevision: number,
  toRevision: number,
): ChangeJournalEntry {
  if (
    before.parts === after.parts &&
    before.groups === after.groups &&
    before.clips === after.clips &&
    before.textures === after.textures &&
    before.sharedRig === after.sharedRig
  ) {
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.changeEntryFastPaths += 1
    return emptyChangeEntry(fromRevision, toRevision)
  }

  let recordJsonComparisons = 0
  const compareJson = (left: unknown, right: unknown): boolean => {
    recordJsonComparisons += 1
    return jsonEqual(left, right)
  }

  const modifiedIds = <T extends { id: string }>(
    beforeRecords: readonly T[],
    afterRecords: readonly T[],
  ): string[] => {
    const beforeById = new Map(beforeRecords.map((record) => [record.id, record] as const))
    const modified: string[] = []
    for (const record of afterRecords) {
      const previous = beforeById.get(record.id)
      if (previous !== undefined && !compareJson(previous, record)) {
        modified.push(record.id)
      }
    }
    return modified
  }

  const partDiff = diffIdLists(
    before.parts.map((part) => part.id),
    after.parts.map((part) => part.id),
  )
  const groupDiff = diffIdLists(
    before.groups.map((group) => group.id),
    after.groups.map((group) => group.id),
  )
  const clipDiff = diffIdLists(
    before.clips.map((clip) => clip.id),
    after.clips.map((clip) => clip.id),
  )
  const textureDiff = diffIdLists(
    before.textures.map((texture) => texture.id),
    after.textures.map((texture) => texture.id),
  )
  const beforeTextures = new Map(
    before.textures.map((texture) => [texture.id, texture] as const),
  )
  const modifiedTextureIds: string[] = []
  for (const texture of after.textures) {
    const previous = beforeTextures.get(texture.id)
    if (
      previous !== undefined &&
      textureRecordChanged(previous, texture, compareJson)
    ) {
      modifiedTextureIds.push(texture.id)
    }
  }
  const changedTextureIds = new Set(modifiedTextureIds)

  const beforeFaces = faceRecordsOf(before)
  const afterFaces = faceRecordsOf(after)
  const faceMapBuilds = 2
  const createdFaceIds: string[] = []
  const modifiedFaceIds: string[] = []
  const paintChanges: SceneInspectionPaintChange[] = []
  for (const [faceId, located] of afterFaces) {
    const previous = beforeFaces.get(faceId)
    if (previous === undefined) {
      createdFaceIds.push(faceId)
      continue
    }
    const faceChanged =
      previous.partId !== located.partId ||
      !compareJson(previous.face, located.face) ||
      (located.face.textureId !== null &&
        changedTextureIds.has(located.face.textureId))
    if (faceChanged) {
      modifiedFaceIds.push(faceId)
    }
    const paintChanged =
      !compareJson(previous.face.baseColor, located.face.baseColor) ||
      previous.face.textureId !== located.face.textureId ||
      previous.face.slot !== located.face.slot ||
      !compareJson(previous.face.uvs, located.face.uvs) ||
      (located.face.textureId !== null &&
        changedTextureIds.has(located.face.textureId))
    if (paintChanged) {
      paintChanges.push({ faceId, partId: located.partId })
    }
  }
  const removedFaceIds: string[] = []
  for (const faceId of beforeFaces.keys()) {
    if (!afterFaces.has(faceId)) {
      removedFaceIds.push(faceId)
    }
  }

  const beforeClips = new Map(
    before.clips.map((clip) => [clip.id, clip] as const),
  )
  const keyChanges: SceneInspectionKeyChange[] = []
  for (const clip of after.clips) {
    const previousClip = beforeClips.get(clip.id)
    if (previousClip === undefined) {
      continue
    }
    const beforeTracks = new Map(
      previousClip.tracks.map((track) => [track.nodeId, track] as const),
    )
    const nodeIds: string[] = []
    for (const track of [...previousClip.tracks, ...clip.tracks]) {
      if (!nodeIds.includes(track.nodeId)) {
        nodeIds.push(track.nodeId)
      }
    }
    for (const nodeId of nodeIds) {
      const beforeKeys = new Map(
        (beforeTracks.get(nodeId)?.keys ?? []).map((key) => [key.frame, key] as const),
      )
      const afterKeys = new Map(
        (clip.tracks.find((track) => track.nodeId === nodeId)?.keys ?? []).map(
          (key) => [key.frame, key] as const,
        ),
      )
      const frames: number[] = []
      for (const frame of new Set([...beforeKeys.keys(), ...afterKeys.keys()])) {
        const previousKey = beforeKeys.get(frame)
        const nextKey = afterKeys.get(frame)
        if (
          previousKey === undefined ||
          nextKey === undefined ||
          !compareJson(previousKey, nextKey)
        ) {
          frames.push(frame)
        }
      }
      if (frames.length > 0) {
        frames.sort((a, b) => a - b)
        keyChanges.push({ clipId: clip.id, nodeId, frames })
      }
    }
  }

  const entry: Omit<ChangeJournalEntry, 'bytes'> = {
    fromRevision,
    toRevision,
    createdPartIds: partDiff.created,
    modifiedPartIds: modifiedIds(before.parts, after.parts),
    removedPartIds: partDiff.removed,
    createdGroupIds: groupDiff.created,
    modifiedGroupIds: modifiedIds(before.groups, after.groups),
    removedGroupIds: groupDiff.removed,
    createdClipIds: clipDiff.created,
    modifiedClipIds: modifiedIds(before.clips, after.clips),
    removedClipIds: clipDiff.removed,
    createdFaceIds,
    modifiedFaceIds,
    removedFaceIds,
    createdTextureIds: textureDiff.created,
    modifiedTextureIds,
    removedTextureIds: textureDiff.removed,
    paintChanges,
    keyChanges,
    sharedRigChanged: sharedRigChangedBetween(before, after),
  }
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.changeEntryFullPaths += 1
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.changeEntryFaceMapBuilds += faceMapBuilds
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.changeEntryRecordJsonComparisons +=
    recordJsonComparisons
  return { ...entry, bytes: utf8ByteLength(JSON.stringify(entry)) }
}

/**
 * Fold one net-state map with a journal event. First sighting fixes whether
 * the id existed at the window start (anything but `created` did); a
 * created-then-removed id nets out entirely, and removed-then-recreated
 * with the same id nets to modified.
 */
function foldNetChange(
  states: Map<string, ChangeEvent>,
  id: string,
  event: ChangeEvent,
): void {
  const current = states.get(id)
  if (current === undefined) {
    states.set(id, event)
    return
  }
  if (current === 'created') {
    if (event === 'removed') {
      states.delete(id)
    }
    return
  }
  if (current === 'modified') {
    if (event === 'removed') {
      states.set(id, 'removed')
    }
    return
  }
  // current === 'removed'
  if (event === 'created' || event === 'modified') {
    states.set(id, 'modified')
  }
}

interface AggregatedChanges {
  partStates: Map<string, ChangeEvent>
  groupStates: Map<string, ChangeEvent>
  clipStates: Map<string, ChangeEvent>
  faceStates: Map<string, ChangeEvent>
  textureStates: Map<string, ChangeEvent>
  paintChanges: SceneInspectionPaintChange[]
  keyChanges: SceneInspectionKeyChange[]
  sharedRigChanged: boolean
}

/**
 * Net delta over a contiguous journal window. Paint rows survive only for
 * faces modified net (present at both ends); key rows only for clips
 * modified net, with frames unioned across the window.
 */
function aggregateChanges(entries: readonly ChangeJournalEntry[]): AggregatedChanges {
  const partStates = new Map<string, ChangeEvent>()
  const groupStates = new Map<string, ChangeEvent>()
  const clipStates = new Map<string, ChangeEvent>()
  const faceStates = new Map<string, ChangeEvent>()
  const textureStates = new Map<string, ChangeEvent>()
  const paintByFaceId = new Map<string, SceneInspectionPaintChange>()
  const keyByTarget = new Map<
    string,
    { clipId: string; nodeId: string; frames: Set<number> }
  >()
  let sharedRigChanged = false

  for (const entry of entries) {
    for (const id of entry.createdPartIds) foldNetChange(partStates, id, 'created')
    for (const id of entry.modifiedPartIds) foldNetChange(partStates, id, 'modified')
    for (const id of entry.removedPartIds) foldNetChange(partStates, id, 'removed')
    for (const id of entry.createdGroupIds) foldNetChange(groupStates, id, 'created')
    for (const id of entry.modifiedGroupIds) foldNetChange(groupStates, id, 'modified')
    for (const id of entry.removedGroupIds) foldNetChange(groupStates, id, 'removed')
    for (const id of entry.createdClipIds) foldNetChange(clipStates, id, 'created')
    for (const id of entry.modifiedClipIds) foldNetChange(clipStates, id, 'modified')
    for (const id of entry.removedClipIds) foldNetChange(clipStates, id, 'removed')
    for (const id of entry.createdFaceIds) foldNetChange(faceStates, id, 'created')
    for (const id of entry.modifiedFaceIds) foldNetChange(faceStates, id, 'modified')
    for (const id of entry.removedFaceIds) foldNetChange(faceStates, id, 'removed')
    for (const id of entry.createdTextureIds) foldNetChange(textureStates, id, 'created')
    for (const id of entry.modifiedTextureIds) foldNetChange(textureStates, id, 'modified')
    for (const id of entry.removedTextureIds) foldNetChange(textureStates, id, 'removed')
    for (const paint of entry.paintChanges) {
      paintByFaceId.set(paint.faceId, paint)
    }
    for (const keyChange of entry.keyChanges) {
      const key = `${keyChange.clipId}::${keyChange.nodeId}`
      const existing = keyByTarget.get(key)
      if (existing === undefined) {
        keyByTarget.set(key, {
          clipId: keyChange.clipId,
          nodeId: keyChange.nodeId,
          frames: new Set(keyChange.frames),
        })
      } else {
        for (const frame of keyChange.frames) {
          existing.frames.add(frame)
        }
      }
    }
    sharedRigChanged = sharedRigChanged || entry.sharedRigChanged
  }

  return {
    partStates,
    groupStates,
    clipStates,
    faceStates,
    textureStates,
    paintChanges: [...paintByFaceId.values()].filter(
      (paint) => faceStates.get(paint.faceId) === 'modified',
    ),
    keyChanges: [...keyByTarget.values()]
      .filter((keyChange) => clipStates.get(keyChange.clipId) === 'modified')
      .map((keyChange) => ({
        clipId: keyChange.clipId,
        nodeId: keyChange.nodeId,
        frames: [...keyChange.frames].sort((a, b) => a - b),
      })),
    sharedRigChanged,
  }
}

function idsByState(
  states: Map<string, ChangeEvent>,
  event: ChangeEvent,
): string[] {
  const ids: string[] = []
  for (const [id, state] of states) {
    if (state === event) {
      ids.push(id)
    }
  }
  return ids
}

/** Resolve an optional parent group reference, or fail at its command field. */
function resolveParentGroupId(
  document: ProjectDocument,
  parentGroupId: string | null | undefined,
  commandPath: string,
  index: number,
): string | null {
  if (parentGroupId === undefined || parentGroupId === null) {
    return null
  }

  const parent = document.groups.find((group) => group.id === parentGroupId)
  if (parent === undefined) {
    const wrongKind = document.parts.some((part) => part.id === parentGroupId)
    fail(
      issue(
        wrongKind ? 'invalid-parent' : 'unknown-group',
        `${commandPath}.parentGroupId`,
        index,
        'parentGroupId',
        wrongKind
          ? `"${parentGroupId}" is a part, not a parent group`
          : `unknown parent group "${parentGroupId}"`,
      ),
    )
  }
  return parent.id
}

function applyAddPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'add-part' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  // A caller-supplied partId is checked against both namespaces in the
  // working document before any mesh id is created; a collision rejects
  // here and the whole batch rolls back. Omitted partId keeps the legacy
  // generated id exactly.
  const id = resolvePlannerCreationPartId(
    working,
    command.partId,
    command.primitive,
    baseRevision,
    index,
    commandPath,
  )
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  const transform: Transform = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : cloneQuaternion(IDENTITY_ROTATION),
    scale: command.scale ? cloneVec3(command.scale) : cloneVec3(UNIT_SCALE),
    pivot: cloneVec3(ZERO_PIVOT),
  }

  const part = createPrimitivePart({
    id,
    name: command.name ?? primitiveDisplayName(command.primitive),
    kind: command.primitive,
    parentGroupId,
    baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
    segments: command.segments,
    smoothShading: command.smoothShading,
    transform,
  })

  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }

  return {
    ...working,
    parts: [...working.parts, part],
  }
}

function applyCreateArc(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'create-arc' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const id = resolvePlannerCreationPartId(
    working, command.partId, 'arc', baseRevision, index, commandPath,
  )
  const counts = countArcGeometry({
    spanDegrees: command.spanDegrees,
    arcSegments: command.arcSegments,
    tubeSegments: command.tubeSegments,
    caps: command.caps,
  })
  // Preflight the shared expansion budgets before creating anything:
  // this command's faces against the per-command cap, and its generated
  // part/faces/work summed with earlier batch commands against the batch
  // caps. accountGeneratedExpansion re-posts the same totals afterwards.
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + 1
  const batchFaces = ledger.generatedFaces + counts.faces
  const batchWork = ledger.generatedParts + ledger.generatedFaces + ledger.generatedVertices + 1 + counts.faces + counts.vertices
  const exceeded =
    counts.faces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `create-arc would generate ${counts.faces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.arcSegments`,
        index,
        'arcSegments',
        exceeded,
      ),
    )
  }
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  const transform: Transform = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : cloneQuaternion(IDENTITY_ROTATION),
    scale: command.scale ? cloneVec3(command.scale) : cloneVec3(UNIT_SCALE),
    pivot: cloneVec3(ZERO_PIVOT),
  }
  const part = createArcPart({
    id,
    name: command.name ?? 'Arc',
    parentGroupId,
    radius: command.radius,
    tubeRadius: command.tubeRadius,
    spanDegrees: command.spanDegrees,
    arcSegments: command.arcSegments,
    tubeSegments: command.tubeSegments,
    caps: command.caps,
    smoothShading: command.smoothShading,
    baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
    transform,
  })
  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  return {
    ...working,
    parts: [...working.parts, part],
  }
}

/**
 * `create-shape` (D03/D04/D05/D06/D07/D08): the strict `shape` discriminator's planner
 * path. The DSL validator has already checked the variant fields, so
 * normalization here only resolves defaults (superellipsoid exponents)
 * and re-checks the D05 quad/overlap rules for the builder contract; the
 * D04 axial variants compile to bounded lathe profiles whose counts come
 * from `countLatheGeometry` (via `countAxialShapeGeometry`) and whose
 * surfaces come from `createLatheMesh` inside the axial builders; the D06
 * airfoil compiles to two bounded loft stations whose counts come from
 * the shared capped loft counter (via `countAirfoilGeometry`); the D07
 * helix compiles to a bounded sampled sweep path plus circular section
 * whose counts come from the shared sweep counter (via
 * `countHelixGeometry`); the D08 annular sector compiles to
 * concentric stations whose counts come from
 * `countAnnularSectorGeometry` (an optional VUB.3 radial/axial contour
 * replaces the rectangular cross-section; split bevel edges count two
 * triangles per interval).
 * Counts are arithmetic-only and preflighted against the shared expansion
 * budgets BEFORE any vertex/face array is allocated; the part itself is
 * built through the generatedMesh gate (same validation and element-id
 * discipline as add-mesh).
 */
function applyCreateShape(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'create-shape' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const id = resolvePlannerCreationPartId(
    working, command.partId, 'shape', baseRevision, index, commandPath,
  )
  const placement = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : undefined,
    scale: command.scale ? cloneVec3(command.scale) : undefined,
    baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
    smoothShading: command.smoothShading,
  }
  type ShapeCounts = { vertices: number; faces: number; corners: number }
  let counts: ShapeCounts
  let budgetField: string
  let annularSpec: NormalizedAnnularSectorSpec | undefined
  let build: (occupiedIds: Set<string>) => ReturnType<typeof createSuperellipsoidPart>
  if (command.shape === 'rounded-box') {
    const spec = normalizeRoundedBoxSpec({
      width: command.width as number,
      height: command.height as number,
      depth: command.depth as number,
      cornerRadii: command.cornerRadii as number[],
      cornerSteps: command.cornerSteps as number,
    })
    counts = countRoundedBoxGeometry(spec)
    budgetField = 'cornerSteps'
    build = (occupiedIds) =>
      createRoundedBoxPart({
        id,
        name: command.name ?? 'Rounded Box',
        parentGroupId: resolveParentGroupId(
          working, command.parentGroupId, commandPath, index,
        ),
        ...placement,
        width: spec.width,
        height: spec.height,
        depth: spec.depth,
        cornerRadii: spec.cornerRadii,
        cornerSteps: spec.cornerSteps,
        occupiedIds,
        path: commandPath,
      })
  } else if (command.shape === 'corner-wedge') {
    const spec = normalizeCornerWedgeSpec({
      width: command.width as number,
      depth: command.depth as number,
      cornerHeights: command.cornerHeights as number[],
    })
    counts = countCornerWedgeGeometry(spec)
    budgetField = 'cornerHeights'
    build = (occupiedIds) =>
      createCornerWedgePart({
        id,
        name: command.name ?? 'Corner Wedge',
        parentGroupId: resolveParentGroupId(
          working, command.parentGroupId, commandPath, index,
        ),
        ...placement,
        width: spec.width,
        depth: spec.depth,
        cornerHeights: spec.cornerHeights,
        occupiedIds,
        path: commandPath,
      })
  } else if (command.shape === 'capsule') {
    const spec = normalizeCapsuleSpec({
      bottomRadius: command.bottomRadius as number,
      topRadius: command.topRadius as number,
      height: command.height as number,
      segments: command.segments as number,
      steps: command.steps as number,
    })
    counts = countAxialShapeGeometry(spec)
    budgetField = 'segments'
    build = (occupiedIds) =>
      createCapsulePart({
        id,
        name: command.name ?? 'Capsule',
        parentGroupId: resolveParentGroupId(
          working, command.parentGroupId, commandPath, index,
        ),
        ...placement,
        bottomRadius: spec.bottomRadius,
        topRadius: spec.topRadius,
        height: spec.height,
        segments: spec.segments,
        steps: spec.steps,
        occupiedIds,
        path: commandPath,
      })
  } else if (command.shape === 'dome') {
    const spec = normalizeDomeSpec({
      radius: command.radius as number,
      height: command.height as number,
      segments: command.segments as number,
      steps: command.steps as number,
    })
    counts = countAxialShapeGeometry(spec)
    budgetField = 'segments'
    build = (occupiedIds) =>
      createDomePart({
        id,
        name: command.name ?? 'Dome',
        parentGroupId: resolveParentGroupId(
          working, command.parentGroupId, commandPath, index,
        ),
        ...placement,
        radius: spec.radius,
        height: spec.height,
        segments: spec.segments,
        steps: spec.steps,
        occupiedIds,
        path: commandPath,
      })
  } else if (command.shape === 'ogive') {
    const spec = normalizeOgiveSpec({
      radius: command.radius as number,
      height: command.height as number,
      segments: command.segments as number,
      steps: command.steps as number,
    })
    counts = countAxialShapeGeometry(spec)
    budgetField = 'segments'
    build = (occupiedIds) =>
      createOgivePart({
        id,
        name: command.name ?? 'Ogive',
        parentGroupId: resolveParentGroupId(
          working, command.parentGroupId, commandPath, index,
        ),
        ...placement,
        radius: spec.radius,
        height: spec.height,
        segments: spec.segments,
        steps: spec.steps,
        occupiedIds,
        path: commandPath,
      })
  } else if (command.shape === 'frustum') {
    const spec = normalizeFrustumSpec({
      bottomRadius: command.bottomRadius as number,
      topRadius: command.topRadius as number,
      height: command.height as number,
      segments: command.segments as number,
    })
    counts = countAxialShapeGeometry(spec)
    budgetField = 'segments'
    build = (occupiedIds) =>
      createFrustumPart({
        id,
        name: command.name ?? 'Frustum',
        parentGroupId: resolveParentGroupId(
          working, command.parentGroupId, commandPath, index,
        ),
        ...placement,
        bottomRadius: spec.bottomRadius,
        topRadius: spec.topRadius,
        height: spec.height,
        segments: spec.segments,
        occupiedIds,
        path: commandPath,
      })
  } else if (command.shape === 'airfoil') {
    const spec = normalizeAirfoilSpec({
      chord: command.chord as number,
      thickness: command.thickness as number,
      camber: command.camber as number,
      span: command.span as number,
      tipScale: command.tipScale as number,
      segments: command.segments as number,
    })
    counts = countAirfoilGeometry(spec)
    budgetField = 'segments'
    build = (occupiedIds) =>
      createAirfoilPart({
        id,
        name: command.name ?? 'Airfoil',
        parentGroupId: resolveParentGroupId(
          working, command.parentGroupId, commandPath, index,
        ),
        ...placement,
        chord: spec.chord,
        thickness: spec.thickness,
        camber: spec.camber,
        span: spec.span,
        tipScale: spec.tipScale,
        segments: spec.segments,
        occupiedIds,
        path: commandPath,
      })
  } else if (command.shape === 'helix') {
    const spec = normalizeHelixSpec({
      radius: command.radius as number,
      pitch: command.pitch as number,
      turns: command.turns as number,
      tubeRadius: command.tubeRadius as number,
      steps: command.steps as number,
      segments: command.segments as number,
    })
    counts = countHelixGeometry(spec)
    budgetField = 'steps'
    build = (occupiedIds) =>
      createHelixPart({
        id,
        name: command.name ?? 'Helix',
        parentGroupId: resolveParentGroupId(
          working, command.parentGroupId, commandPath, index,
        ),
        ...placement,
        radius: spec.radius,
        pitch: spec.pitch,
        turns: spec.turns,
        tubeRadius: spec.tubeRadius,
        steps: spec.steps,
        segments: spec.segments,
        occupiedIds,
        path: commandPath,
      })
  } else if (command.shape === 'annular-sector') {
    const spec = normalizeAnnularSectorSpec({
      innerRadius: command.innerRadius as number,
      outerRadius: command.outerRadius as number,
      height: command.height as number,
      spanDegrees: command.spanDegrees as number,
      segments: command.segments as number,
      contour: command.contour,
    })
    annularSpec = spec
    counts = countAnnularSectorGeometry(spec)
    budgetField = spec.contour !== undefined ? 'contour' : 'segments'
    build = (occupiedIds) =>
      createAnnularSectorPart({
        id,
        name: command.name ?? 'Annular Sector',
        parentGroupId: resolveParentGroupId(
          working, command.parentGroupId, commandPath, index,
        ),
        ...placement,
        innerRadius: spec.innerRadius,
        outerRadius: spec.outerRadius,
        height: spec.height,
        spanDegrees: spec.spanDegrees,
        segments: spec.segments,
        contour: spec.contour,
        occupiedIds,
        path: commandPath,
      })
  } else {
    const spec = normalizeSuperellipsoidSpec({
      width: command.width as number,
      height: command.height as number,
      depth: command.depth as number,
      latitudeExponent: command.latitudeExponent,
      longitudeExponent: command.longitudeExponent,
      segments: command.segments as number,
      rings: command.rings as number,
    })
    counts = countSuperellipsoidGeometry(spec)
    budgetField = 'segments'
    build = (occupiedIds) =>
      createSuperellipsoidPart({
        id,
        name: command.name ?? 'Superellipsoid',
        parentGroupId: resolveParentGroupId(
          working, command.parentGroupId, commandPath, index,
        ),
        ...placement,
        width: spec.width,
        height: spec.height,
        depth: spec.depth,
        latitudeExponent: spec.latitudeExponent,
        longitudeExponent: spec.longitudeExponent,
        segments: spec.segments,
        rings: spec.rings,
        occupiedIds,
        path: commandPath,
      })
  }
  // Preflight the shared expansion budgets before creating anything:
  // this command's faces against the per-command cap, and its generated
  // part/faces/work summed with earlier batch commands against the batch
  // caps. accountGeneratedExpansion re-posts the same totals afterwards.
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + 1
  const batchFaces = ledger.generatedFaces + counts.faces
  const batchWork = ledger.generatedParts + ledger.generatedFaces + ledger.generatedVertices + 1 + counts.faces + counts.vertices
  const exceeded =
    counts.faces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `create-shape would generate ${counts.faces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.${budgetField}`,
        index,
        budgetField,
        exceeded,
      ),
    )
  }
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  // Element ids (`${id}-vN` / `${id}-fN`) must be globally safe: seed the
  // builder with every id namespace in the working document so any
  // candidate collision suffix-shifts the whole prefix deterministically.
  const occupiedIds = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts.map((part) => part.id),
    ...working.textures.map((texture) => texture.id),
    ...(working.materials ?? []).map((material) => material.id),
    ...working.clips.map((clip) => clip.id),
  ])
  for (const part of working.parts) {
    for (const vertex of part.mesh.vertices) occupiedIds.add(vertex.id)
    for (const face of part.mesh.faces) occupiedIds.add(face.id)
  }
  const built = build(occupiedIds)
  if (!built.ok) {
    const first = built.issues[0]
    const code = first.reason === 'invalid-topology'
      ? 'invalid-topology'
      : first.reason === 'expansion-budget-exceeded'
        ? 'expansion-budget-exceeded'
        : 'invalid-mesh'
    const field =
      first.path === commandPath
        ? 'shape'
        : first.path.startsWith(`${commandPath}.`)
          ? first.path.slice(commandPath.length + 1)
          : first.path
    fail(issue(code, first.path, index, field, first.message))
  }
  const part = built.part
  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  const recipes =
    command.shape === 'annular-sector' &&
    command.recipe === true &&
    annularSpec !== undefined
      ? [
          ...(working.recipes ?? []),
          createAnnularRecipeRecord(part, annularSpec, command.smoothShading),
        ]
      : working.recipes
  return {
    ...working,
    parts: [...working.parts, part],
    ...(recipes === undefined ? {} : { recipes }),
  }
}

/** Fail one recipe plan error through the batch issue envelope. */
function failAnnularRecipePlan(
  error: AnnularRecipePlanError | RadialAssemblyPlanError,
  commandPath: string,
  index: number,
): never {
  fail(issue(error.code, `${commandPath}.${error.field}`, index, error.field, error.message))
}

/**
 * Id namespace for regenerating `targetPartId` in place: every document id
 * and every element id of the other parts. The target's own element ids are
 * excluded so deterministic `${partId}-vN` / `${partId}-fN` prefixes remain
 * available.
 */
function regenerationOccupiedIds(
  working: ProjectDocument,
  targetPartId: string,
): Set<string> {
  const occupied = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts
      .filter((part) => part.id !== targetPartId)
      .map((part) => part.id),
    ...working.textures.map((texture) => texture.id),
    ...(working.materials ?? []).map((material) => material.id),
    ...working.clips.map((clip) => clip.id),
  ])
  for (const part of working.parts) {
    if (part.id === targetPartId) {
      continue
    }
    for (const vertex of part.mesh.vertices) occupied.add(vertex.id)
    for (const face of part.mesh.faces) occupied.add(face.id)
  }
  return occupied
}

/**
 * `update-annular-recipe` (VUB.4): verify the persisted signature and owned
 * ids, then regenerate the resolved mesh with the same part id, transform,
 * parent, pivot, extras, keys and compatible paint. The plan returns a fresh
 * document or a structured recipe issue; failures leave the working document
 * untouched, so one batch is one undo step.
 */
function applyUpdateAnnularRecipe(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'update-annular-recipe' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.partId)
  if (part === undefined) {
    const wrongKind = working.groups.some((group) => group.id === command.partId)
    fail(
      issue(
        'unknown-recipe',
        `${commandPath}.partId`,
        index,
        'partId',
        wrongKind
          ? `"${command.partId}" is a group, not a part with a recipe`
          : `unknown part "${command.partId}"`,
      ),
    )
  }
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )
  const result = planAnnularRecipeUpdate(
    working,
    command.partId,
    {
      innerRadius: command.innerRadius,
      outerRadius: command.outerRadius,
      height: command.height,
      spanDegrees: command.spanDegrees,
      segments: command.segments,
      ...(command.contour === undefined ? {} : { contour: command.contour }),
    },
    regenerationOccupiedIds(working, command.partId),
  )
  if (!result.ok) {
    failAnnularRecipePlan(result, commandPath, index)
  }
  if (!result.changed) {
    return working
  }
  recordAffected(affected, 'part', command.partId)
  return result.document
}

/**
 * `bake-recipe` (VUB.4): drop recipe ownership while the resolved geometry
 * and appearance stay untouched. A missing recipe rejects with
 * unknown-recipe; the whole batch stays unapplied on failure.
 */
function applyBakeRecipe(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'bake-recipe' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const hasPartId = command.partId !== undefined
  const hasSourceGroupId = command.sourceGroupId !== undefined
  if (hasPartId === hasSourceGroupId) {
    fail(
      issue(
        'invalid-recipe',
        `${commandPath}.type`,
        index,
        'type',
        'bake-recipe requires exactly one of partId or sourceGroupId',
      ),
    )
  }
  if (hasPartId) {
    const result = planAnnularRecipeBake(working, command.partId as string)
    if (!result.ok) {
      failAnnularRecipePlan(result, commandPath, index)
    }
    if (!result.changed) {
      return working
    }
    recordAffected(affected, 'part', command.partId as string)
    return result.document
  }
  const sourceGroupId = command.sourceGroupId as string
  const recipe = findRadialAssemblyRecipe(working, sourceGroupId)
  if (recipe === undefined) {
    fail(
      issue(
        'unknown-recipe',
        `${commandPath}.sourceGroupId`,
        index,
        'sourceGroupId',
        `group "${sourceGroupId}" has no persisted radial assembly recipe`,
      ),
    )
  }
  for (const slot of recipe.ownership.slots) {
    for (const node of slot.nodes) {
      requireUnlocked(
        nodeLockedBlock(working, node.nodeId, viewState),
        commandPath,
        index,
        'sourceGroupId',
      )
    }
  }
  const result = planRadialAssemblyBake(working, sourceGroupId)
  if (!result.ok) {
    failAnnularRecipePlan(result, commandPath, index)
  }
  if (!result.changed) {
    return working
  }
  for (const slot of recipe.ownership.slots) {
    if (working.groups.some((group) => group.id === slot.copyRootId)) {
      recordAffected(affected, 'group', slot.copyRootId)
    }
  }
  return result.document
}

/**
 * `update-radial-assembly` (VUB.5): plan the whole next layout on a detached
 * document, then publish the single resulting document. Ownership guards,
 * per-slot drift, protected removals, stale links and the aggregate expansion
 * ledger all reject before anything is written; one session edit restores the
 * prior layout on undo.
 */
function applyUpdateRadialAssembly(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'update-radial-assembly' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const recipe = findRadialAssemblyRecipe(working, command.sourceGroupId)
  if (recipe === undefined) {
    const wrongKind = working.parts.some(
      (part) => part.id === command.sourceGroupId,
    )
    fail(
      issue(
        'unknown-recipe',
        `${commandPath}.sourceGroupId`,
        index,
        'sourceGroupId',
        wrongKind
          ? `"${command.sourceGroupId}" is a part, not a group with a radial assembly recipe`
          : `group "${command.sourceGroupId}" has no persisted radial assembly recipe`,
      ),
    )
  }
  for (const slot of recipe.ownership.slots) {
    for (const node of slot.nodes) {
      requireUnlocked(
        nodeLockedBlock(working, node.nodeId, viewState),
        commandPath,
        index,
        'sourceGroupId',
      )
    }
  }
  const result = planRadialAssemblyUpdate(
    working,
    command.sourceGroupId,
    {
      ...(command.count === undefined ? {} : { count: command.count }),
      ...(command.radius === undefined ? {} : { radius: command.radius }),
      ...(command.phaseDegrees === undefined
        ? {}
        : { phaseDegrees: command.phaseDegrees }),
      ...(command.sweepDegrees === undefined
        ? {}
        : { sweepDegrees: command.sweepDegrees }),
    },
    {
      maxFacesPerCommand: MAX_EXPANSION_FACES_PER_COMMAND,
      maxPartsPerBatch: MAX_GENERATED_PARTS_PER_BATCH,
      maxWorkPerBatch: MAX_EXPANSION_WORK_PER_BATCH,
    },
  )
  if (!result.ok) {
    failAnnularRecipePlan(result, commandPath, index)
  }
  if (!result.changed) {
    return working
  }
  for (const groupId of result.affected.groupIds) {
    recordAffected(affected, 'group', groupId)
  }
  for (const partId of result.affected.partIds) {
    recordAffected(affected, 'part', partId)
  }
  for (const faceId of result.affected.faceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return result.document
}

/**
 * `create-surface` (S01): the strict control-net creation path. The DSL
 * validator has already checked the grid shape, segment counts, wrap
 * minima and interpolation mode, so normalization here deep-copies the
 * points and resolves defaults. Worst-case counts (2 faces / 6 corners
 * per cell) are arithmetic-only and preflighted against the shared
 * expansion budgets BEFORE any vertex array is allocated; the sampled
 * geometry is then validated through the builder (which rejects
 * collapsed/reversed cells with surface codes on `points`) and the part
 * itself built through the generatedMesh gate, exactly like add-mesh.
 */
function applyCreateSurface(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'create-surface' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const id = resolvePlannerCreationPartId(
    working, command.partId, 'surface', baseRevision, index, commandPath,
  )
  const placement = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : undefined,
    scale: command.scale ? cloneVec3(command.scale) : undefined,
    baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
    smoothShading: command.smoothShading,
  }
  const spec = normalizeControlSurfaceSpec({
    points: command.points,
    uSegments: command.uSegments,
    vSegments: command.vSegments,
    wrapU: command.wrapU,
    wrapV: command.wrapV,
    interpolation: command.interpolation,
  })
  const counts = countControlSurfaceGeometry(spec)
  // Preflight the shared expansion budgets before creating anything:
  // worst-case faces against the per-command cap, and parts/faces/work
  // summed with earlier batch commands against the batch caps.
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + 1
  const batchFaces = ledger.generatedFaces + counts.faces
  const batchWork = ledger.generatedParts + ledger.generatedFaces + ledger.generatedVertices + 1 + counts.faces + counts.vertices
  const exceeded =
    counts.faces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `create-surface would generate up to ${counts.faces} faces (worst-case cell splits), exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.uSegments`,
        index,
        'uSegments',
        exceeded,
      ),
    )
  }
  // Sample once for the surface-specific geometry codes (collapsed /
  // reversed cells, nonfinite samples) before the generatedMesh gate;
  // counts above already bound this work.
  try {
    buildControlSurfaceIndexedMesh(spec, { smoothShading: command.smoothShading })
  } catch (error) {
    if (error instanceof ControlSurfaceError) {
      const code: EditDslIssueCode =
        error.code === 'collapsed-surface-cell'
          ? 'collapsed-surface-cell'
          : error.code === 'reversed-surface-cell'
            ? 'reversed-surface-cell'
            : error.code === 'expansion-budget-exceeded'
              ? 'expansion-budget-exceeded'
              : 'invalid-mesh'
      const field = error.code === 'expansion-budget-exceeded' ? 'uSegments' : 'points'
      fail(issue(code, `${commandPath}.${field}`, index, field, error.message))
    }
    throw error
  }
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  // Element ids (`${id}-vN` / `${id}-fN`) must be globally safe: seed the
  // builder with every id namespace in the working document so any
  // candidate collision suffix-shifts the whole prefix deterministically.
  const occupiedIds = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts.map((part) => part.id),
    ...working.textures.map((texture) => texture.id),
    ...(working.materials ?? []).map((material) => material.id),
    ...working.clips.map((clip) => clip.id),
  ])
  for (const part of working.parts) {
    for (const vertex of part.mesh.vertices) occupiedIds.add(vertex.id)
    for (const face of part.mesh.faces) occupiedIds.add(face.id)
  }
  const built = createControlSurfacePart({
    id,
    name: command.name ?? 'Surface',
    parentGroupId,
    ...placement,
    points: spec.points,
    uSegments: spec.uSegments,
    vSegments: spec.vSegments,
    wrapU: spec.wrapU,
    wrapV: spec.wrapV,
    interpolation: spec.interpolation,
    occupiedIds,
    path: commandPath,
  })
  if (!built.ok) {
    const first = built.issues[0]
    const code = first.reason === 'invalid-topology'
      ? 'invalid-topology'
      : first.reason === 'expansion-budget-exceeded'
        ? 'expansion-budget-exceeded'
        : 'invalid-mesh'
    const field =
      first.path === commandPath
        ? 'points'
        : first.path.startsWith(`${commandPath}.`)
          ? first.path.slice(commandPath.length + 1)
          : first.path
    fail(issue(code, first.path, index, field, first.message))
  }
  const part = built.part
  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  return {
    ...working,
    parts: [...working.parts, part],
  }
}

function applyCreateLathe(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'lathe-profile' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const id = resolvePlannerCreationPartId(
    working, command.partId, 'lathe', baseRevision, index, commandPath,
  )
  const counts = countLatheGeometry({
    profile: command.profile,
    segments: command.segments,
    closed: command.closed,
  })
  // Preflight the shared expansion budgets before creating anything:
  // this command's faces against the per-command cap, and its generated
  // part/faces/work summed with earlier batch commands against the batch
  // caps. accountGeneratedExpansion re-posts the same totals afterwards.
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + 1
  const batchFaces = ledger.generatedFaces + counts.faces
  const batchWork = ledger.generatedParts + ledger.generatedFaces + ledger.generatedVertices + 1 + counts.faces + counts.vertices
  const exceeded =
    counts.faces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `lathe-profile would generate ${counts.faces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.segments`,
        index,
        'segments',
        exceeded,
      ),
    )
  }
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  const transform: Transform = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : cloneQuaternion(IDENTITY_ROTATION),
    scale: command.scale ? cloneVec3(command.scale) : cloneVec3(UNIT_SCALE),
    pivot: cloneVec3(ZERO_PIVOT),
  }
  const part = createLathePart({
    id,
    name: command.name ?? 'Lathe',
    parentGroupId,
    profile: command.profile,
    segments: command.segments,
    closed: command.closed,
    smoothShading: command.smoothShading,
    baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
    transform,
  })
  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  return {
    ...working,
    parts: [...working.parts, part],
  }
}

/**
 * Build a creation part, mapping a `sectionAxis` hint rejection to the
 * published `invalid-section-axis` issue at the exact hint field. The DSL
 * validator pre-checks the same rules against the authored path; this
 * guard covers the resampled path's exact first tangent and the extrude
 * two-point path identically.
 */
function createWithSectionAxisHint(
  build: () => PartRecord,
  commandPath: string,
  index: number,
): PartRecord {
  try {
    return build()
  } catch (error) {
    if (error instanceof SectionAxisHintError) {
      const field = error.coordinate
        ? `sectionAxis.${error.coordinate}`
        : 'sectionAxis'
      fail(
        issue(
          'invalid-section-axis',
          `${commandPath}.${field}`,
          index,
          'sectionAxis',
          error.message,
        ),
      )
    }
    throw error
  }
}

function applyCreateSweep(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'sweep-profile' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const id = resolvePlannerCreationPartId(
    working, command.partId, 'sweep', baseRevision, index, commandPath,
  )
  // S04: with pathInterpolation/steps the authored path is resampled
  // by arc length first and the resampled points feed the same
  // counts, caps and parallel-transport builder; without both fields
  // the authored polyline is used verbatim (legacy, incl. closed).
  let effectivePath: Vec3[]
  try {
    effectivePath = resolveSweepPath(command.path, {
      pathInterpolation: command.pathInterpolation,
      steps: command.steps,
      closed: command.closed,
    })
  } catch (error) {
    if (error instanceof SplineSweepError) {
      fail(
        issue(
          error.code,
          `${commandPath}.${error.field}`,
          index,
          error.field,
          error.message,
        ),
      )
    }
    throw error
  }
  const counts = countSweepGeometry({
    path: effectivePath,
    section: command.section,
    closed: command.closed,
    caps: command.caps,
  })
  // Preflight the shared expansion budgets before creating anything:
  // this command's faces against the per-command cap, and its generated
  // part/faces/work summed with earlier batch commands against the batch
  // caps. accountGeneratedExpansion re-posts the same totals afterwards.
  // (The hard path/section caps bound one sweep to 2050 faces, so the
  // per-command cap cannot be reached by a single sweep; the batch caps
  // still apply.)
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + 1
  const batchFaces = ledger.generatedFaces + counts.faces
  const batchWork = ledger.generatedParts + ledger.generatedFaces + ledger.generatedVertices + 1 + counts.faces + counts.vertices
  const exceeded =
    counts.faces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `sweep-profile would generate ${counts.faces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.path`,
        index,
        'path',
        exceeded,
      ),
    )
  }
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  const transform: Transform = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : cloneQuaternion(IDENTITY_ROTATION),
    scale: command.scale ? cloneVec3(command.scale) : cloneVec3(UNIT_SCALE),
    pivot: cloneVec3(ZERO_PIVOT),
  }
  const part = createWithSectionAxisHint(
    () =>
      createSweepPart({
        id,
        name: command.name ?? 'Sweep',
        parentGroupId,
        path: effectivePath,
        section: command.section,
        sectionAxis: command.sectionAxis ? cloneVec3(command.sectionAxis) : undefined,
        closed: command.closed,
        caps: command.caps,
        smoothShading: command.smoothShading,
        baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
        transform,
      }),
    commandPath,
    index,
  )
  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  return {
    ...working,
    parts: [...working.parts, part],
  }
}

/**
 * `extrude-profile` (G04): one planar outline as a capped two-station
 * straight sweep through the shared sweep builder. Budgets preflight
 * exactly like sweep-profile (field `offset` mirrors `path`); the
 * outline itself is validated by the DSL layer before planning.
 */
/**
 * `panelize-quad` (G05): bounded inset plates from one convex planar
 * quad face. The source part is only read (byte-identical afterwards);
 * plates land in a new group carrying the source part transform under
 * the source parent, so world placement is preserved exactly. All
 * geometry/id/budget preflights run before anything is created.
 */
function applyPanelizeQuad(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'panelize-quad' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const face = part.mesh.faces.find((candidate) => candidate.id === command.faceId)
  if (face === undefined) {
    fail(
      issue(
        'unknown-face',
        `${commandPath}.faceId`,
        index,
        'faceId',
        locateFace(working, command.faceId) !== null
          ? `face "${command.faceId}" is not on part "${part.id}"`
          : `unknown face "${command.faceId}" on part "${part.id}"`,
      ),
    )
  }
  const positionById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const corners = face.vertexIds.map((vertexId) => positionById.get(vertexId))
  if (corners.some((corner) => corner === undefined)) {
    fail(
      issue(
        'invalid-panel-quad',
        `${commandPath}.faceId`,
        index,
        'faceId',
        `face "${command.faceId}" references an unknown vertex`,
      ),
    )
  }
  const quad = corners as Vec3[]
  const quadProblem = validatePanelQuad(quad)
  if (quadProblem !== null) {
    fail(
      issue(
        'invalid-panel-quad',
        `${commandPath}.faceId`,
        index,
        'faceId',
        quadProblem,
      ),
    )
  }

  const takenIds = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts.map((candidate) => candidate.id),
  ])
  const plateCount = command.rows * command.columns
  const plateIds: string[] = []
  for (let row = 0; row < command.rows; row += 1) {
    for (let column = 0; column < command.columns; column += 1) {
      plateIds.push(`${command.groupId}-plate-r${row}c${column}`)
    }
  }
  if (takenIds.has(command.groupId) || plateIds.some((id) => takenIds.has(id))) {
    fail(
      issue(
        'duplicate-id',
        `${commandPath}.groupId`,
        index,
        'groupId',
        `output group or plate id derived from "${command.groupId}" is already used`,
      ),
    )
  }

  const generatedFaces = plateCount * 6
  const generatedVertices = plateCount * 8
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + plateCount
  const batchFaces = ledger.generatedFaces + generatedFaces
  const batchWork =
    ledger.generatedParts +
    ledger.generatedFaces +
    ledger.generatedVertices +
    plateCount +
    generatedFaces +
    generatedVertices
  const exceeded =
    generatedFaces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `panelize-quad would generate ${generatedFaces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.rows`,
        index,
        'rows',
        exceeded,
      ),
    )
  }

  const groupName = command.groupName ?? 'Panels'
  const outputGroup = createGroup({
    id: command.groupId,
    name: groupName,
    parentGroupId: part.parentGroupId,
    transform: {
      position: cloneVec3(part.position),
      rotation: cloneQuaternion(part.rotation),
      scale: cloneVec3(part.scale),
      pivot: cloneVec3(part.pivot),
    },
  })
  const normal = panelQuadNormal(quad)
  const identityTransform: Transform = {
    position: cloneVec3(ZERO_PIVOT),
    rotation: cloneQuaternion(IDENTITY_ROTATION),
    scale: cloneVec3(UNIT_SCALE),
    pivot: cloneVec3(ZERO_PIVOT),
  }
  const plates = plateIds.map((plateId, plateIndex) => {
    const row = Math.floor(plateIndex / command.columns)
    const column = plateIndex % command.columns
    const s0 = (column + command.gap) / command.columns
    const s1 = (column + 1 - command.gap) / command.columns
    const t0 = (row + command.gap) / command.rows
    const t1 = (row + 1 - command.gap) / command.rows
    return createPanelPlatePart({
      id: plateId,
      name: `${groupName} ${row + 1}-${column + 1}`,
      parentGroupId: command.groupId,
      transform: identityTransform,
      corners: [
        panelQuadPoint(quad, s0, t0),
        panelQuadPoint(quad, s1, t0),
        panelQuadPoint(quad, s1, t1),
        panelQuadPoint(quad, s0, t1),
      ],
      normal,
      thickness: command.thickness,
      baseColor: cloneRgba(face.baseColor),
    })
  })

  recordAffected(affected, 'group', outputGroup.id)
  for (const plate of plates) {
    recordAffected(affected, 'part', plate.id)
  }
  return {
    ...working,
    groups: [...working.groups, outputGroup],
    parts: [...working.parts, ...plates],
  }
}

/**
 * `wrap-around` (G07): copies of one detail placed flush on the side
 * facets of a faceted cylinder via the duplicate-part copy path. Each
 * copy is reparented like the cylinder with its pivot at the facet
 * center (+ axial offset) and its local +Y aligned to the outward
 * facet normal (shortest arc from the detail's rotated up axis,
 * composed over the detail rotation). Sources are
 * never modified; budgets and id collisions preflight before copying.
 */
function applyWrapAround(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'wrap-around' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const resolveWrapPart = (partId: string, field: string): PartRecord => {
    const part = working.parts.find((candidate) => candidate.id === partId)
    if (part !== undefined) return part
    const wrongKind = working.groups.some((group) => group.id === partId)
    fail(
      issue(
        'unknown-part',
        `${commandPath}.${field}`,
        index,
        field,
        wrongKind
          ? `"${partId}" is a group, not a part`
          : `unknown part "${partId}"`,
      ),
    )
  }
  const detail = resolveWrapPart(command.detailPartId, 'detailPartId')
  requireUnlocked(
    partLockedBlock(working, detail.id, viewState),
    commandPath,
    index,
    'detailPartId',
  )
  const cylinder = resolveWrapPart(command.cylinderPartId, 'cylinderPartId')
  requireUnlocked(
    partLockedBlock(working, cylinder.id, viewState),
    commandPath,
    index,
    'cylinderPartId',
  )

  const facets = cylinderSideFacets(cylinder)
  if (facets === null) {
    fail(
      issue(
        'incompatible-cylinder',
        `${commandPath}.cylinderPartId`,
        index,
        'cylinderPartId',
        `part "${command.cylinderPartId}" is not a faceted cylinder (needs at least five side facets at one radius)`,
      ),
    )
  }
  const startNorm = ((command.startAngleDegrees % 360) + 360) % 360
  const selected = facets.filter((facet) => {
    const angleNorm = ((facet.angleDegrees % 360) + 360) % 360
    const offset = (angleNorm - startNorm + 360) % 360
    return offset <= command.sweepDegrees + 1e-9
  })
  if (selected.length === 0) {
    fail(
      issue(
        'invalid-wrap-range',
        `${commandPath}.sweepDegrees`,
        index,
        'sweepDegrees',
        'no cylinder side facets fall within the sweep',
      ),
    )
  }

  const copyIds = selected.map((_, copyIndex) => `${command.idPrefix}-${copyIndex + 1}`)
  const takenIds = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts.map((candidate) => candidate.id),
  ])
  if (copyIds.some((id) => takenIds.has(id))) {
    const colliding = copyIds.find((id) => takenIds.has(id))!
    fail(
      issue(
        'duplicate-id',
        `${commandPath}.idPrefix`,
        index,
        'idPrefix',
        `id "${colliding}" is already used by another node`,
      ),
    )
  }

  const generatedFaces = selected.length * detail.mesh.faces.length
  const generatedVertices = selected.length * detail.mesh.vertices.length
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + selected.length
  const batchFaces = ledger.generatedFaces + generatedFaces
  const batchWork =
    ledger.generatedParts +
    ledger.generatedFaces +
    ledger.generatedVertices +
    selected.length +
    generatedFaces +
    generatedVertices
  const exceeded =
    generatedFaces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `wrap-around would generate ${generatedFaces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.idPrefix`,
        index,
        'idPrefix',
        exceeded,
      ),
    )
  }

  const localMatrix = createNodeLocalMatrix(cylinder)
  const axialParent = new THREE.Vector3(0, 1, 0).transformDirection(localMatrix)
  const baseName = command.name ?? detail.name
  let current = working
  selected.forEach((facet, copyIndex) => {
    const copyId = copyIds[copyIndex]
    let copied: ReturnType<typeof duplicatePart>
    try {
      copied = duplicatePart(current, command.detailPartId, {
        id: copyId,
        name: `${baseName} ${copyIndex + 1}`,
      })
    } catch (error) {
      if (error instanceof PaintAllocationError) {
        fail(
          issue(
            'paint-allocation-failed',
            `${commandPath}.idPrefix`,
            index,
            'idPrefix',
            `could not allocate a paint region for wrap copy "${copyId}"`,
          ),
        )
      }
      throw error
    }
    const centerParent = new THREE.Vector3(
      facet.center.x,
      facet.center.y,
      facet.center.z,
    ).applyMatrix4(localMatrix)
    centerParent.addScaledVector(axialParent, command.axialOffset ?? 0)
    const normalParent = new THREE.Vector3(
      facet.normal.x,
      facet.normal.y,
      facet.normal.z,
    ).transformDirection(localMatrix)
    // Alignment guarantee for ANY detail rotation: arc from the
    // detail's rotated-up axis (detailRotation ∘ +Y) to the facet
    // normal, composed arc ∘ detailRotation (normalized), so the
    // copy's +Y lands exactly on the outward normal with the
    // shortest-arc roll determined by that up vector.
    const detailQuat = new THREE.Quaternion(
      detail.rotation.x,
      detail.rotation.y,
      detail.rotation.z,
      detail.rotation.w,
    ).normalize()
    const rotatedUp = new THREE.Vector3(0, 1, 0).applyQuaternion(detailQuat)
    const arc = shortestArcQuaternion(
      { x: rotatedUp.x, y: rotatedUp.y, z: rotatedUp.z },
      {
        x: normalParent.x,
        y: normalParent.y,
        z: normalParent.z,
      },
    )
    const rotation = new THREE.Quaternion(arc.x, arc.y, arc.z, arc.w)
      .multiply(detailQuat)
      .normalize()
    current = {
      ...copied.document,
      parts: copied.document.parts.map((candidate) =>
        candidate.id === copyId
          ? {
              ...candidate,
              parentGroupId: cylinder.parentGroupId,
              position: {
                x: centerParent.x,
                y: centerParent.y,
                z: centerParent.z,
              },
              rotation: {
                x: rotation.x,
                y: rotation.y,
                z: rotation.z,
                w: rotation.w,
              },
            }
          : candidate,
      ),
    }
    recordAffected(affected, 'part', copyId)
  })
  return current
}

function applyExtrudeProfile(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'extrude-profile' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const id = resolvePlannerCreationPartId(
    working, command.partId, 'extrude', baseRevision, index, commandPath,
  )
  const counts = countSweepGeometry({
    path: [{ x: 0, y: 0, z: 0 }, command.offset],
    section: command.outline,
    caps: true,
  })
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + 1
  const batchFaces = ledger.generatedFaces + counts.faces
  const batchWork = ledger.generatedParts + ledger.generatedFaces + ledger.generatedVertices + 1 + counts.faces + counts.vertices
  const exceeded =
    counts.faces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `extrude-profile would generate ${counts.faces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.offset`,
        index,
        'offset',
        exceeded,
      ),
    )
  }
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  const transform: Transform = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : cloneQuaternion(IDENTITY_ROTATION),
    scale: command.scale ? cloneVec3(command.scale) : cloneVec3(UNIT_SCALE),
    pivot: cloneVec3(ZERO_PIVOT),
  }
  const part = createWithSectionAxisHint(
    () =>
      createExtrudePart({
        id,
        name: command.name ?? 'Extrusion',
        parentGroupId,
        outline: command.outline,
        offset: command.offset,
        sectionAxis: command.sectionAxis ? cloneVec3(command.sectionAxis) : undefined,
        smoothShading: command.smoothShading,
        baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
        transform,
      }),
    commandPath,
    index,
  )
  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  return {
    ...working,
    parts: [...working.parts, part],
  }
}

/**
 * `loft-profile` parametric variant (S02): the DSL validator has already
 * checked the station list, axis, segments, interpolation and per-gap
 * subdivisions. Worst-case counts (2 faces / 6 corners per side cell)
 * are arithmetic-only and preflighted against the shared expansion
 * budgets and the generated-mesh caps BEFORE any sampling; the sampled
 * geometry is then validated through the builder (which checks
 * dimensions after interpolation and rejects collapsed/reversed cells
 * with loft codes on `stations`) and the part built through the
 * generatedMesh gate, exactly like `create-surface`.
 */
function applyCreateParametricLoft(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'loft-profile' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const id = resolvePlannerCreationPartId(
    working, command.partId, 'loft', baseRevision, index, commandPath,
  )
  const placement = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : undefined,
    scale: command.scale ? cloneVec3(command.scale) : undefined,
    baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
    smoothShading: command.smoothShading,
  }
  let spec: ReturnType<typeof normalizeParametricLoftSpec>
  try {
    spec = normalizeParametricLoftSpec({
      stations: command.stations as ParametricStationInput[],
      segments: command.segments as number,
      axis: command.axis,
      interpolation: command.interpolation,
      subdivisions: command.subdivisions,
      caps: command.caps,
      smoothShading: command.smoothShading,
    })
  } catch (error) {
    if (error instanceof ParametricLoftError) {
      fail(issue(error.code, `${commandPath}.${error.field}`, index, error.field, error.message))
    }
    throw error
  }
  const counts = countParametricLoftGeometry(spec)
  const meshExceeded =
    counts.vertices > MAX_GENERATED_MESH_VERTICES
      ? `parametric loft would generate ${counts.vertices} vertices, exceeding the generated-mesh cap of ${MAX_GENERATED_MESH_VERTICES}`
      : counts.faces > MAX_GENERATED_MESH_FACES
        ? `parametric loft would generate up to ${counts.faces} faces (worst-case cell splits), exceeding the generated-mesh cap of ${MAX_GENERATED_MESH_FACES}`
        : counts.corners > MAX_GENERATED_MESH_CORNERS
          ? `parametric loft would generate up to ${counts.corners} corners (worst-case cell splits), exceeding the generated-mesh cap of ${MAX_GENERATED_MESH_CORNERS}`
          : null
  if (meshExceeded !== null) {
    fail(issue('expansion-budget-exceeded', `${commandPath}.stations`, index, 'stations', meshExceeded))
  }
  // Preflight the shared expansion budgets before creating anything:
  // worst-case faces against the per-command cap, and parts/faces/work
  // summed with earlier batch commands against the batch caps.
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + 1
  const batchFaces = ledger.generatedFaces + counts.faces
  const batchWork = ledger.generatedParts + ledger.generatedFaces + ledger.generatedVertices + 1 + counts.faces + counts.vertices
  const exceeded =
    counts.faces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `loft-profile would generate up to ${counts.faces} faces (worst-case cell splits), exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.stations`,
        index,
        'stations',
        exceeded,
      ),
    )
  }
  // Sample once for the loft-specific geometry codes (nonpositive
  // interpolated dimensions, collapsed/reversed cells) before the
  // generatedMesh gate; counts above already bound this work.
  try {
    buildParametricLoftIndexedMesh(spec)
  } catch (error) {
    if (error instanceof ParametricLoftError) {
      const code: EditDslIssueCode =
        error.code === 'expansion-budget-exceeded'
          ? 'expansion-budget-exceeded'
          : error.code
      fail(issue(code, `${commandPath}.${error.field}`, index, error.field, error.message))
    }
    throw error
  }
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  // Element ids (`${id}-vN` / `${id}-fN`) must be globally safe: seed the
  // builder with every id namespace in the working document so any
  // candidate collision suffix-shifts the whole prefix deterministically.
  const occupiedIds = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts.map((part) => part.id),
    ...working.textures.map((texture) => texture.id),
    ...(working.materials ?? []).map((material) => material.id),
    ...working.clips.map((clip) => clip.id),
  ])
  for (const part of working.parts) {
    for (const vertex of part.mesh.vertices) occupiedIds.add(vertex.id)
    for (const face of part.mesh.faces) occupiedIds.add(face.id)
  }
  const built = createParametricLoftPart({
    id,
    name: command.name ?? 'Loft',
    parentGroupId,
    ...placement,
    stations: spec.stations,
    segments: spec.segments,
    axis: spec.axis,
    interpolation: spec.interpolation,
    subdivisions: spec.subdivisions,
    caps: spec.caps,
    smoothShading: spec.smoothShading,
    occupiedIds,
    path: commandPath,
  })
  if (!built.ok) {
    const first = built.issues[0]
    const code = first.reason === 'invalid-topology'
      ? 'invalid-topology'
      : first.reason === 'expansion-budget-exceeded'
        ? 'expansion-budget-exceeded'
        : 'invalid-mesh'
    const field =
      first.path === commandPath
        ? 'stations'
        : first.path.startsWith(`${commandPath}.`)
          ? first.path.slice(commandPath.length + 1)
          : first.path
    fail(issue(code, first.path, index, field, first.message))
  }
  const part = built.part
  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  return {
    ...working,
    parts: [...working.parts, part],
  }
}

/** Normalized cap back to caller-facing input for the builder entry point. */
function toLoftCapInput(cap: NormalizedLoftCap): LoftCapInput {
  if (cap.type === 'round') {
    return { type: 'round', depth: cap.depth ?? 0, steps: cap.steps ?? MIN_ROUND_CAP_STEPS }
  }
  if (cap.type === 'point') {
    return { type: 'point', depth: cap.depth ?? 0 }
  }
  return cap.type
}

/**
 * `loft-profile` outline variant (S03): the DSL validator has already
 * checked the station list, axis, segments, interpolation, per-gap
 * subdivisions and both caps. Worst-case counts (side and cap-band
 * splits plus cap rings/poles) are arithmetic-only and preflighted
 * against the shared expansion budgets and the generated-mesh caps
 * BEFORE any sampling; the sampled geometry is then validated through
 * the builder (which checks dimensions after interpolation and
 * rejects collapsed/reversed cells with loft codes on `stations` or
 * the cap field) and the part built through the generatedMesh gate,
 * exactly like `applyCreateParametricLoft`.
 */
function applyCreateOutlineLoft(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'loft-profile' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const id = resolvePlannerCreationPartId(
    working, command.partId, 'loft', baseRevision, index, commandPath,
  )
  const placement = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : undefined,
    scale: command.scale ? cloneVec3(command.scale) : undefined,
    baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
    smoothShading: command.smoothShading,
  }
  let spec: ReturnType<typeof normalizeOutlineLoftSpec>
  try {
    spec = normalizeOutlineLoftSpec({
      stations: command.stations as OutlineStationInput[],
      segments: command.segments as number,
      axis: command.axis,
      interpolation: command.interpolation as OutlineLoftInterpolationMode | undefined,
      subdivisions: command.subdivisions,
      capStart: command.capStart,
      capEnd: command.capEnd,
      smoothShading: command.smoothShading,
    })
  } catch (error) {
    if (error instanceof OutlineLoftError) {
      fail(issue(error.code, `${commandPath}.${error.field}`, index, error.field, error.message))
    }
    throw error
  }
  const counts = countLoftEndsGeometry(spec)
  const meshExceeded =
    counts.vertices > MAX_GENERATED_MESH_VERTICES
      ? `outline loft would generate ${counts.vertices} vertices, exceeding the generated-mesh cap of ${MAX_GENERATED_MESH_VERTICES}`
      : counts.faces > MAX_GENERATED_MESH_FACES
        ? `outline loft would generate up to ${counts.faces} faces (worst-case cell splits and cap rings), exceeding the generated-mesh cap of ${MAX_GENERATED_MESH_FACES}`
        : counts.corners > MAX_GENERATED_MESH_CORNERS
          ? `outline loft would generate up to ${counts.corners} corners (worst-case cell splits and cap rings), exceeding the generated-mesh cap of ${MAX_GENERATED_MESH_CORNERS}`
          : null
  if (meshExceeded !== null) {
    fail(issue('expansion-budget-exceeded', `${commandPath}.stations`, index, 'stations', meshExceeded))
  }
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + 1
  const batchFaces = ledger.generatedFaces + counts.faces
  const batchWork = ledger.generatedParts + ledger.generatedFaces + ledger.generatedVertices + 1 + counts.faces + counts.vertices
  const exceeded =
    counts.faces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `loft-profile would generate up to ${counts.faces} faces (worst-case cell splits and cap rings), exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.stations`,
        index,
        'stations',
        exceeded,
      ),
    )
  }
  try {
    buildOutlineLoftIndexedMesh(spec)
  } catch (error) {
    if (error instanceof OutlineLoftError) {
      const code: EditDslIssueCode =
        error.code === 'expansion-budget-exceeded'
          ? 'expansion-budget-exceeded'
          : error.code
      fail(issue(code, `${commandPath}.${error.field}`, index, error.field, error.message))
    }
    throw error
  }
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  const occupiedIds = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts.map((part) => part.id),
    ...working.textures.map((texture) => texture.id),
    ...(working.materials ?? []).map((material) => material.id),
    ...working.clips.map((clip) => clip.id),
  ])
  for (const part of working.parts) {
    for (const vertex of part.mesh.vertices) occupiedIds.add(vertex.id)
    for (const face of part.mesh.faces) occupiedIds.add(face.id)
  }
  const built = createOutlineLoftPart({
    id,
    name: command.name ?? 'Loft',
    parentGroupId,
    ...placement,
    stations: spec.stations,
    segments: spec.segments,
    axis: spec.axis,
    interpolation: spec.interpolation,
    subdivisions: spec.subdivisions,
    capStart: toLoftCapInput(spec.capStart),
    capEnd: toLoftCapInput(spec.capEnd),
    smoothShading: spec.smoothShading,
    occupiedIds,
    path: commandPath,
  })
  if (!built.ok) {
    const first = built.issues[0]
    const code = first.reason === 'invalid-topology'
      ? 'invalid-topology'
      : first.reason === 'expansion-budget-exceeded'
        ? 'expansion-budget-exceeded'
        : 'invalid-mesh'
    const field =
      first.path === commandPath
        ? 'stations'
        : first.path.startsWith(`${commandPath}.`)
          ? first.path.slice(commandPath.length + 1)
          : first.path
    fail(issue(code, first.path, index, field, first.message))
  }
  const part = built.part
  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  return {
    ...working,
    parts: [...working.parts, part],
  }
}

function applyCreateLoft(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'loft-profile' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  if (command.profileMode === 'outline') {
    return applyCreateOutlineLoft(working, command, index, baseRevision, affected)
  }
  if (command.profileMode === 'parametric') {
    return applyCreateParametricLoft(working, command, index, baseRevision, affected)
  }
  const commandPath = `commands[${index}]`
  const id = resolvePlannerCreationPartId(
    working, command.partId, 'loft', baseRevision, index, commandPath,
  )
  const counts = countLoftGeometry({
    stations: command.stations as LoftStation[],
    caps: command.caps,
  })
  // Preflight the shared expansion budgets before creating anything:
  // this command's faces against the per-command cap, and its generated
  // part/faces/work summed with earlier batch commands against the batch
  // caps. accountGeneratedExpansion re-posts the same totals afterwards.
  // (The hard station/point caps bound one loft to 994 faces, so the
  // per-command cap cannot be reached by a single loft; the batch caps
  // still apply.)
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + 1
  const batchFaces = ledger.generatedFaces + counts.faces
  const batchWork = ledger.generatedParts + ledger.generatedFaces + ledger.generatedVertices + 1 + counts.faces + counts.vertices
  const exceeded =
    counts.faces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `loft-profile would generate ${counts.faces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.stations`,
        index,
        'stations',
        exceeded,
      ),
    )
  }
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  const transform: Transform = {
    position: cloneVec3(command.position),
    rotation: command.rotation
      ? normalizeQuaternion(command.rotation)
      : cloneQuaternion(IDENTITY_ROTATION),
    scale: command.scale ? cloneVec3(command.scale) : cloneVec3(UNIT_SCALE),
    pivot: cloneVec3(ZERO_PIVOT),
  }
  const part = createLoftPart({
    id,
    name: command.name ?? 'Loft',
    parentGroupId,
    stations: command.stations as LoftStation[],
    caps: command.caps,
    smoothShading: command.smoothShading,
    baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
    transform,
  })
  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  return {
    ...working,
    parts: [...working.parts, part],
  }
}

function applyAddMesh(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'add-mesh' }>,
  index: number,
  baseRevision: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const id = resolvePlannerCreationPartId(
    working, command.partId, 'mesh', baseRevision, index, commandPath,
  )
  // Count-first preflight (design section B): raw vertex/face/corner
  // counts are charged before any element validation or allocation, so
  // an over-budget mesh rejects before the builder runs.
  const counts = countGeneratedMeshInput(command)
  if (counts === null) {
    fail(
      issue(
        'invalid-mesh',
        `${commandPath}.vertices`,
        index,
        'vertices',
        'expected vertices and faces to be arrays on add-mesh',
      ),
    )
  }
  const meshExceeded =
    counts.vertices > MAX_GENERATED_MESH_VERTICES
      ? { field: 'vertices', message: `generated mesh has ${counts.vertices} vertices, exceeding the cap of ${MAX_GENERATED_MESH_VERTICES}` }
      : counts.faces > MAX_GENERATED_MESH_FACES
        ? { field: 'faces', message: `generated mesh has ${counts.faces} faces, exceeding the cap of ${MAX_GENERATED_MESH_FACES}` }
        : counts.corners > MAX_GENERATED_MESH_CORNERS
          ? { field: 'faces', message: `generated mesh has more than ${MAX_GENERATED_MESH_CORNERS} corners, exceeding the cap` }
          : null
  if (meshExceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.${meshExceeded.field}`,
        index,
        meshExceeded.field,
        meshExceeded.message,
      ),
    )
  }
  // Preflight the shared expansion budgets before creating anything:
  // this command's faces against the per-command cap, and its generated
  // part/faces/work summed with earlier batch commands against the batch
  // caps. accountGeneratedExpansion re-posts the same totals afterwards
  // (charged exactly once, by diff).
  const ledger = affected.expansion
  const batchParts = ledger.generatedParts + 1
  const batchFaces = ledger.generatedFaces + counts.faces
  const batchWork = ledger.generatedParts + ledger.generatedFaces + ledger.generatedVertices + 1 + counts.faces + counts.vertices
  const exceeded =
    counts.faces > MAX_EXPANSION_FACES_PER_COMMAND
      ? `add-mesh would generate ${counts.faces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`
      : batchParts > MAX_GENERATED_PARTS_PER_BATCH
        ? `batch generated ${batchParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
        : batchFaces > MAX_GENERATED_FACES_PER_BATCH
          ? `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
          : batchWork > MAX_EXPANSION_WORK_PER_BATCH
            ? `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
            : null
  if (exceeded !== null) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.faces`,
        index,
        'faces',
        exceeded,
      ),
    )
  }
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  // Element ids (`${id}-vN` / `${id}-fN`) must be globally safe: seed the
  // builder with every id namespace in the working document so any
  // candidate collision suffix-shifts the whole prefix deterministically.
  const occupiedIds = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts.map((part) => part.id),
    ...working.textures.map((texture) => texture.id),
    ...(working.materials ?? []).map((material) => material.id),
    ...working.clips.map((clip) => clip.id),
  ])
  for (const part of working.parts) {
    for (const vertex of part.mesh.vertices) occupiedIds.add(vertex.id)
    for (const face of part.mesh.faces) occupiedIds.add(face.id)
  }
  // Appearance references (G04) resolve against the working document
  // in batch order: materials/textures created by earlier commands in
  // this batch count, forward references reject, and nothing is created
  // implicitly. Atlas slots must belong to the referenced atlas page
  // (the shared slot convention); other textures keep stored slots.
  const textureById = new Map(working.textures.map((texture) => [texture.id, texture]))
  const built = buildGeneratedPart(
    {
      name: command.name,
      position: cloneVec3(command.position),
      rotation: command.rotation
        ? normalizeQuaternion(command.rotation)
        : undefined,
      scale: command.scale ? cloneVec3(command.scale) : undefined,
      baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
      vertices: command.vertices.map(
        (vertex) => [vertex[0], vertex[1], vertex[2]] as [number, number, number],
      ),
      faces: command.faces.map((face) => ({
        indices: [...face.indices],
        baseColor: face.baseColor ? cloneRgba(face.baseColor) : undefined,
        smoothShading: face.smoothShading,
        materialId: face.materialId,
        mapping: face.mapping
          ? {
              textureId: face.mapping.textureId,
              slot: face.mapping.slot,
              uvs: face.mapping.uvs.map((uv) => ({ u: uv.u, v: uv.v })),
            }
          : undefined,
      })),
    },
    {
      id,
      parentGroupId,
      occupiedIds,
      path: commandPath,
      materialIds: (working.materials ?? []).map((material) => material.id),
      textureIds: textureById.keys(),
      validateTextureSlot: (textureId, slot) => {
        const texture = textureById.get(textureId)
        if (texture === undefined) return false
        if (!isProjectAtlasTexture(texture)) return true
        const pageIndex = projectAtlasPageIndex(texture)
        if (pageIndex === null) return true
        const capacity = paintPageGrid(texture.width, texture.height).capacity
        if (capacity <= 0) return false
        return Math.floor(slot / capacity) === pageIndex
      },
    },
  )
  if (!built.ok) {
    const first = built.issues[0]
    const code = first.path.endsWith('.mapping.textureId')
      ? 'missing-texture'
      : first.path.endsWith('.materialId')
        ? 'unknown-material'
        : first.reason === 'invalid-topology'
          ? 'invalid-topology'
          : first.reason === 'expansion-budget-exceeded'
            ? 'expansion-budget-exceeded'
            : 'invalid-mesh'
    const field =
      first.path === commandPath
        ? 'type'
        : first.path.startsWith(`${commandPath}.`)
          ? first.path.slice(commandPath.length + 1)
          : first.path
    fail(issue(code, first.path, index, field, first.message))
  }
  const part = built.part
  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  return {
    ...working,
    parts: [...working.parts, part],
  }
}

function applyTransformPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'transform-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const partIndex = working.parts.findIndex(
    (part) => part.id === command.partId,
  )
  if (partIndex === -1) {
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        `unknown part "${command.partId}"`,
      ),
    )
  }

  const part = working.parts[partIndex]
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )
  const position = command.position ? cloneVec3(command.position) : part.position
  const rotation = command.rotation
    ? normalizeQuaternion(command.rotation)
    : part.rotation
  const scale = command.scale ? cloneVec3(command.scale) : part.scale

  if (
    vec3Equal(position, part.position) &&
    quaternionEqual(rotation, part.rotation) &&
    vec3Equal(scale, part.scale)
  ) {
    return working
  }

  recordAffected(affected, 'part', part.id)

  const nextPart: PartRecord = {
    ...part,
    position,
    rotation,
    scale,
  }

  return {
    ...working,
    parts: working.parts.map((candidate, candidateIndex) =>
      candidateIndex === partIndex ? nextPart : candidate,
    ),
  }
}

function applyCreateGroup(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'create-group' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const usedIds = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts.map((part) => part.id),
  ])
  if (usedIds.has(command.groupId)) {
    fail(
      issue(
        'duplicate-id',
        `${commandPath}.groupId`,
        index,
        'groupId',
        `id "${command.groupId}" is already used by another node`,
      ),
    )
  }

  let parentGroupId: string | null = null
  if (command.parentGroupId !== undefined && command.parentGroupId !== null) {
    parentGroupId = resolveParentGroupId(
      working,
      command.parentGroupId,
      commandPath,
      index,
    )
  }

  const group = createGroup({
    id: command.groupId,
    name: command.name,
    parentGroupId,
    transform: {
      position: command.position
        ? cloneVec3(command.position)
        : cloneVec3(ZERO_PIVOT),
      rotation: command.rotation
        ? normalizeQuaternion(command.rotation)
        : cloneQuaternion(IDENTITY_ROTATION),
      scale: command.scale ? cloneVec3(command.scale) : cloneVec3(UNIT_SCALE),
      pivot: cloneVec3(ZERO_PIVOT),
    },
  })

  recordAffected(affected, 'group', group.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }

  return {
    ...working,
    groups: [...working.groups, group],
  }
}

/**
 * Create one empty socket group (A2) under an existing group. The socket
 * name must be unique within the parent's top-level root subtree; the
 * group starts unit-scale/zero-pivot so later edits are plain group
 * transforms. Lock gate mirrors group creation under locked parents:
 * self, ancestors, and locked descendants reject.
 */
function applyCreateSocket(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'create-socket' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const usedIds = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts.map((part) => part.id),
  ])
  if (usedIds.has(command.groupId)) {
    fail(
      issue(
        'duplicate-id',
        `${commandPath}.groupId`,
        index,
        'groupId',
        `id "${command.groupId}" is already used by another node`,
      ),
    )
  }

  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  ) as string

  // Lock gate: parent chain (self + ancestors) and locked descendants.
  const groupsById = new Map(working.groups.map((group) => [group.id, group]))
  const ancestorChain: string[] = []
  let cursor: string | null = parentGroupId
  while (cursor !== null && groupsById.has(cursor) && !ancestorChain.includes(cursor)) {
    ancestorChain.push(cursor)
    cursor = groupsById.get(cursor)?.parentGroupId ?? null
  }
  for (const ancestorId of ancestorChain) {
    if (isPartLocked(ancestorId, viewState)) {
      fail(
        issue(
          'part-locked',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          ancestorId === parentGroupId
            ? `parent group "${ancestorId}" is locked`
            : `ancestor group "${ancestorId}" is locked`,
        ),
      )
    }
  }
  const descendantGroupIds: string[] = []
  const walk = (parentId: string): void => {
    for (const group of working.groups) {
      if (group.parentGroupId === parentId) {
        descendantGroupIds.push(group.id)
        walk(group.id)
      }
    }
  }
  walk(parentGroupId)
  const lockedGroup = descendantGroupIds.find((id) => isPartLocked(id, viewState))
  if (lockedGroup !== undefined) {
    fail(
      issue(
        'part-locked',
        `${commandPath}.parentGroupId`,
        index,
        'parentGroupId',
        `parent group "${parentGroupId}" contains locked group "${lockedGroup}"`,
      ),
    )
  }
  requireUnlocked(
    nodeLockedBlock(working, parentGroupId, viewState),
    commandPath,
    index,
    'parentGroupId',
  )

  // Socket names are unique within the top-level root subtree.
  const rootId = ancestorChain[ancestorChain.length - 1]
  const subtreeIds = new Set<string>([rootId, ...descendantGroupIdsOf(working, rootId)])
  const duplicateSocket = working.groups.find(
    (group) =>
      subtreeIds.has(group.id) && socketOf(group)?.name === command.name,
  )
  if (duplicateSocket !== undefined) {
    fail(
      issue(
        'duplicate-socket-name',
        `${commandPath}.name`,
        index,
        'name',
        `socket name "${command.name}" already exists in root "${rootId}" (group "${duplicateSocket.id}")`,
      ),
    )
  }

  const group = createGroup({
    id: command.groupId,
    name: command.name,
    parentGroupId,
    transform: {
      position: cloneVec3(command.position),
      rotation: normalizeQuaternion(command.rotation),
      scale: cloneVec3(UNIT_SCALE),
      pivot: cloneVec3(ZERO_PIVOT),
    },
    extras: {
      socket: {
        version: 1,
        name: command.name,
        role: command.role,
        ...(command.spanM !== undefined ? { spanM: command.spanM } : {}),
      },
    } as GroupRecord['extras'],
  })

  recordAffected(affected, 'group', group.id)
  recordAffected(affected, 'group', parentGroupId)
  return {
    ...working,
    groups: [...working.groups, group],
  }
}

function descendantGroupIdsOf(
  document: ProjectDocument,
  rootGroupId: string,
): string[] {
  const out: string[] = []
  const walk = (parentId: string): void => {
    for (const group of document.groups) {
      if (group.parentGroupId === parentId) {
        out.push(group.id)
        walk(group.id)
      }
    }
  }
  walk(rootGroupId)
  return out
}

function applyReparentNode(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'reparent-node' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const node = findNode(working, command.nodeId)
  if (node === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }

  if (command.parentGroupId === node.parentGroupId) {
    return working
  }

  // Reparenting recomputes the node's parent-local rest transform, so
  // a locked part (or a locked descendant of a moved group) blocks it
  // even though the world placement is preserved.
  requireUnlocked(
    nodeLockedBlock(working, node.id, viewState),
    commandPath,
    index,
    'nodeId',
  )

  if (command.parentGroupId !== null) {
    const parent = working.groups.find(
      (group) => group.id === command.parentGroupId,
    )
    if (parent === undefined) {
      const wrongKind = working.parts.some(
        (part) => part.id === command.parentGroupId,
      )
      fail(
        issue(
          wrongKind ? 'invalid-parent' : 'unknown-group',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          wrongKind
            ? `"${command.parentGroupId}" is a part, not a parent group`
            : `unknown parent group "${command.parentGroupId}"`,
        ),
      )
    }
  }

  let next: ProjectDocument
  try {
    next = reparentNode(working, command.nodeId, command.parentGroupId, {
      preserveMotion: command.preserveMotion === true,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('time-varying')) {
      fail(
        issue(
          'animated-parent',
          `${commandPath}.nodeId`,
          index,
          'nodeId',
          message,
        ),
      )
    }
    if (message.includes('descendant')) {
      fail(
        issue(
          'reparent-cycle',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          message,
        ),
      )
    }
    if (message.includes('animation keys')) {
      fail(
        issue(
          'keyed-subtree',
          `${commandPath}.nodeId`,
          index,
          'nodeId',
          message,
        ),
      )
    }
    if (message.includes('non-invertible')) {
      fail(
        issue(
          'singular-parent',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          message,
        ),
      )
    }
    if (message.includes('degenerate')) {
      fail(
        issue(
          'singular-parent',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          message,
        ),
      )
    }
    if (message.includes('shear')) {
      fail(
        issue(
          'reparent-shear',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          message,
        ),
      )
    }
    if (message.includes('preserving motion')) {
      fail(
        issue(
          'motion-conversion-unsupported',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          message,
        ),
      )
    }
    if (message.includes('unknown node')) {
      fail(issue('unknown-node', `${commandPath}.nodeId`, index, 'nodeId', message))
    }
    fail(
      issue(
        'edit-failed',
        commandPath,
        index,
        'type',
        message || 'failed to reparent node',
      ),
    )
  }

  if ('mesh' in node) {
    recordAffected(affected, 'part', node.id)
  } else {
    recordAffected(affected, 'group', node.id)
  }
  if (node.parentGroupId !== null) {
    recordAffected(affected, 'group', node.parentGroupId)
  }
  if (command.parentGroupId !== null) {
    recordAffected(affected, 'group', command.parentGroupId)
  }

  return next
}

function applyTransformGroup(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'transform-group' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const groupIndex = working.groups.findIndex(
    (group) => group.id === command.groupId,
  )
  if (groupIndex === -1) {
    const wrongKind = working.parts.some(
      (part) => part.id === command.groupId,
    )
    fail(
      issue(
        'unknown-group',
        `${commandPath}.groupId`,
        index,
        'groupId',
        wrongKind
          ? `"${command.groupId}" is a part, not a group`
          : `unknown group "${command.groupId}"`,
      ),
    )
  }

  const group = working.groups[groupIndex]
  requireUnlocked(
    nodeLockedBlock(working, group.id, viewState),
    commandPath,
    index,
    'groupId',
  )
  const position = command.position ? cloneVec3(command.position) : group.position
  const rotation = command.rotation
    ? normalizeQuaternion(command.rotation)
    : group.rotation
  const scale = command.scale ? cloneVec3(command.scale) : group.scale

  if (
    vec3Equal(position, group.position) &&
    quaternionEqual(rotation, group.rotation) &&
    vec3Equal(scale, group.scale)
  ) {
    return working
  }

  recordAffected(affected, 'group', group.id)

  const nextGroup: GroupRecord = {
    ...group,
    position,
    rotation,
    scale,
  }

  return {
    ...working,
    groups: working.groups.map((candidate, candidateIndex) =>
      candidateIndex === groupIndex ? nextGroup : candidate,
    ),
  }
}

/**
 * Set one node's pose in world coordinates (N07). The supplied absolute
 * world pivot position (and any supplied absolute world rotation/scale;
 * omitted components keep the current world values) is converted once
 * into the node's parent space via `worldMatrixToLocalTransform` in the
 * working hierarchy, preserving the node's pivot. The reconstructed
 * world matrix must match the requested handle within relative 1e-6 —
 * shear from a rotated non-uniform parent, a sheared current pose when a
 * component must be borrowed, and degenerate local scales all reject
 * `transform-not-representable` before anything is written.
 */
function applySetWorldTransform(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-world-transform' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const partIndex = working.parts.findIndex((part) => part.id === command.nodeId)
  const groupIndex = working.groups.findIndex((group) => group.id === command.nodeId)
  if (partIndex !== -1 && groupIndex !== -1) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `ambiguous node "${command.nodeId}" matches both a part and a group`,
      ),
    )
  }
  if (partIndex === -1 && groupIndex === -1) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }
  const isPart = partIndex !== -1
  const node = isPart ? working.parts[partIndex] : working.groups[groupIndex]
  requireUnlocked(
    isPart
      ? partLockedBlock(working, node.id, viewState)
      : nodeLockedBlock(working, node.id, viewState),
    commandPath,
    index,
    'nodeId',
  )

  const currentWorld = createNodeWorldMatrix(node, working)
  const analysis = analyzeWorldMatrix(currentWorld)
  if ((command.rotation === undefined || command.scale === undefined) && analysis.trs === null) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `current world transform of "${node.id}" is not representable as TRS (${analysis.diagnostic}); supply rotation and scale`,
      ),
    )
  }
  const worldRotation = command.rotation
    ? normalizeQuaternion(command.rotation)
    : analysis.trs!.rotation
  const worldScale = command.scale ? cloneVec3(command.scale) : analysis.trs!.scale

  const handleWorld = new THREE.Matrix4().compose(
    new THREE.Vector3(command.position.x, command.position.y, command.position.z),
    new THREE.Quaternion(worldRotation.x, worldRotation.y, worldRotation.z, worldRotation.w),
    new THREE.Vector3(worldScale.x, worldScale.y, worldScale.z),
  )
  const local = worldMatrixToLocalTransform(node, working, handleWorld)
  const localScaleFinite =
    Number.isFinite(local.scale.x)
    && Number.isFinite(local.scale.y)
    && Number.isFinite(local.scale.z)
    && local.scale.x !== 0
    && local.scale.y !== 0
    && local.scale.z !== 0
  const localFinite =
    Number.isFinite(local.position.x)
    && Number.isFinite(local.position.y)
    && Number.isFinite(local.position.z)
    && Number.isFinite(local.rotation.x)
    && Number.isFinite(local.rotation.y)
    && Number.isFinite(local.rotation.z)
    && Number.isFinite(local.rotation.w)
  if (!localFinite || !localScaleFinite) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.position`,
        index,
        'position',
        `world transform for "${node.id}" is not representable in its parent space (degenerate local scale)`,
      ),
    )
  }

  // Verify by reconstruction in the working hierarchy (design tolerance):
  // candidate world must equal handle * T(-pivot) (the handle is already
  // in world space; the node's full world matrix appends only its pivot).
  const candidate = { ...node, position: local.position, rotation: local.rotation, scale: local.scale }
  const expectedWorld = handleWorld
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(-node.pivot.x, -node.pivot.y, -node.pivot.z))
  const actualWorld = createNodeWorldMatrix(candidate, working)
  const magnification = Math.max(
    1,
    ...expectedWorld.elements.map((value) => Math.abs(value)),
  )
  const maxDifference = expectedWorld.elements.reduce(
    (worst, value, elementIndex) =>
      Math.max(worst, Math.abs(value - actualWorld.elements[elementIndex])),
    0,
  )
  if (!(maxDifference <= 1e-6 * magnification)) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.position`,
        index,
        'position',
        `world transform for "${node.id}" is not representable in its parent space (shear)`,
      ),
    )
  }

  if (
    vec3Equal(local.position, node.position)
    && quaternionEqual(local.rotation, node.rotation)
    && vec3Equal(local.scale, node.scale)
  ) {
    return working
  }
  recordAffected(affected, isPart ? 'part' : 'group', node.id)
  if (isPart) {
    return {
      ...working,
      parts: working.parts.map((candidatePart, candidateIndex) =>
        candidateIndex === partIndex ? (candidate as PartRecord) : candidatePart,
      ),
    }
  }
  return {
    ...working,
    groups: working.groups.map((candidateGroup, candidateIndex) =>
      candidateIndex === groupIndex ? (candidate as GroupRecord) : candidateGroup,
    ),
  }
}

/**
 * Shared axis-angle rotation handler for `rotate-group` and
 * `rotate-node` (N08). Local space postmultiplies the node rotation
 * about the axis in its own frame; world space premultiplies about the
 * axis through the fixed world pivot — position (the pivot location)
 * never changes in either mode. World mode converts through the working
 * hierarchy and verifies by reconstruction (relative 1e-6); sheared
 * current poses and unrepresentable targets reject
 * `transform-not-representable` before anything is written.
 */
function applyRotateCommon(
  working: ProjectDocument,
  node: PartRecord | GroupRecord,
  isPart: boolean,
  command: {
    readonly axis: { x: number; y: number; z: number }
    readonly degrees: number
    readonly space?: 'local' | 'world'
  },
  commandPath: string,
  index: number,
  field: string,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  requireUnlocked(
    isPart
      ? partLockedBlock(working, node.id, viewState)
      : nodeLockedBlock(working, node.id, viewState),
    commandPath,
    index,
    field,
  )
  const normalizedDegrees = ((command.degrees % 360) + 360) % 360
  if (normalizedDegrees === 0) {
    return working
  }

  let nextRotation: Quaternion
  let nextScale = node.scale
  if (command.space === 'world') {
    const currentWorld = createNodeWorldMatrix(node, working)
    const analysis = analyzeWorldMatrix(currentWorld)
    if (analysis.trs === null) {
      fail(
        issue(
          'transform-not-representable',
          `${commandPath}.${field}`,
          index,
          field,
          `current world transform of "${node.id}" is not representable as TRS (${analysis.diagnostic})`,
        ),
      )
    }
    const worldPivot = new THREE.Vector3(node.pivot.x, node.pivot.y, node.pivot.z)
      .applyMatrix4(currentWorld)
    const worldRotation = rotateWorldRotation(
      analysis.trs!.rotation,
      command.axis,
      command.degrees,
    )
    const handleWorld = new THREE.Matrix4().compose(
      worldPivot,
      new THREE.Quaternion(worldRotation.x, worldRotation.y, worldRotation.z, worldRotation.w),
      new THREE.Vector3(analysis.trs!.scale.x, analysis.trs!.scale.y, analysis.trs!.scale.z),
    )
    const local = worldMatrixToLocalTransform(node, working, handleWorld)
    const localFinite =
      Number.isFinite(local.position.x)
      && Number.isFinite(local.position.y)
      && Number.isFinite(local.position.z)
      && Number.isFinite(local.rotation.x)
      && Number.isFinite(local.rotation.y)
      && Number.isFinite(local.rotation.z)
      && Number.isFinite(local.rotation.w)
      && Number.isFinite(local.scale.x)
      && Number.isFinite(local.scale.y)
      && Number.isFinite(local.scale.z)
      && local.scale.x !== 0
      && local.scale.y !== 0
      && local.scale.z !== 0
    if (!localFinite) {
      fail(
        issue(
          'transform-not-representable',
          `${commandPath}.${field}`,
          index,
          field,
          `world rotation for "${node.id}" is not representable in its parent space (degenerate local scale)`,
        ),
      )
    }
    const candidate = { ...node, position: local.position, rotation: local.rotation, scale: local.scale }
    const expectedWorld = handleWorld
      .clone()
      .multiply(new THREE.Matrix4().makeTranslation(-node.pivot.x, -node.pivot.y, -node.pivot.z))
    const actualWorld = createNodeWorldMatrix(candidate, working)
    const magnification = Math.max(
      1,
      ...expectedWorld.elements.map((value) => Math.abs(value)),
    )
    const maxDifference = expectedWorld.elements.reduce(
      (worst, value, elementIndex) =>
        Math.max(worst, Math.abs(value - actualWorld.elements[elementIndex])),
      0,
    )
    if (!(maxDifference <= 1e-6 * magnification)) {
      fail(
        issue(
          'transform-not-representable',
          `${commandPath}.${field}`,
          index,
          field,
          `world rotation for "${node.id}" is not representable in its parent space (shear)`,
        ),
      )
    }
    nextRotation = local.rotation
    nextScale = local.scale
    if (
      vec3Equal(local.position, node.position)
      && quaternionEqual(nextRotation, node.rotation)
      && vec3Equal(nextScale, node.scale)
    ) {
      return working
    }
    // World rotation about the pivot can require a local position change
    // (parent compensation); record it through the candidate below by
    // carrying the local position on the node spread.
    recordAffected(affected, isPart ? 'part' : 'group', node.id)
    const worldCandidate = {
      ...node,
      position: local.position,
      rotation: nextRotation,
      scale: nextScale,
    }
    return isPart
      ? {
          ...working,
          parts: working.parts.map((candidate) =>
            candidate.id === node.id ? (worldCandidate as PartRecord) : candidate,
          ),
        }
      : {
          ...working,
          groups: working.groups.map((candidate) =>
            candidate.id === node.id ? (worldCandidate as GroupRecord) : candidate,
          ),
        }
  }

  nextRotation = rotateLocalRotation(node.rotation, command.axis, command.degrees)
  if (quaternionEqual(nextRotation, node.rotation)) {
    return working
  }
  recordAffected(affected, isPart ? 'part' : 'group', node.id)
  const nextNode = { ...node, rotation: nextRotation }
  return isPart
    ? {
        ...working,
        parts: working.parts.map((candidate) =>
          candidate.id === node.id ? (nextNode as PartRecord) : candidate,
        ),
      }
    : {
        ...working,
        groups: working.groups.map((candidate) =>
          candidate.id === node.id ? (nextNode as GroupRecord) : candidate,
        ),
      }
}

function applyRotateGroup(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'rotate-group' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const group = working.groups.find((candidate) => candidate.id === command.groupId)
  if (group === undefined) {
    const wrongKind = working.parts.some((part) => part.id === command.groupId)
    fail(
      issue(
        'unknown-group',
        `${commandPath}.groupId`,
        index,
        'groupId',
        wrongKind
          ? `"${command.groupId}" is a part, not a group`
          : `unknown group "${command.groupId}"`,
      ),
    )
  }
  requireUnlocked(
    nodeLockedBlock(working, group!.id, viewState),
    commandPath,
    index,
    'groupId',
  )
  const normalizedDegrees = ((command.degrees % 360) + 360) % 360
  if (normalizedDegrees === 0) {
    return working
  }
  return applyRotateCommon(
    working,
    group!,
    false,
    command,
    commandPath,
    index,
    'groupId',
    viewState,
    affected,
  )
}

function applyRotateNode(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'rotate-node' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.nodeId)
  const group = working.groups.find((candidate) => candidate.id === command.nodeId)
  if (part !== undefined && group !== undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `ambiguous node "${command.nodeId}" matches both a part and a group`,
      ),
    )
  }
  if (part === undefined && group === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }
  const node = part ?? group!
  requireUnlocked(
    part !== undefined
      ? partLockedBlock(working, node.id, viewState)
      : nodeLockedBlock(working, node.id, viewState),
    commandPath,
    index,
    'nodeId',
  )
  const normalizedDegrees = ((command.degrees % 360) + 360) % 360
  if (normalizedDegrees === 0) {
    return working
  }
  return applyRotateCommon(
    working,
    node,
    part !== undefined,
    command,
    commandPath,
    index,
    'nodeId',
    viewState,
    affected,
  )
}

/**
 * Align one signed node axis to a world direction (N09): the shortest
 * world rotation about the fixed world pivot, converted through the
 * working hierarchy and verified by reconstruction. Antiparallel
 * targets use sceneMath's deterministic perpendicular fallback.
 */
function applyAlignAxis(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'align-axis' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.nodeId)
  const group = working.groups.find((candidate) => candidate.id === command.nodeId)
  if (part !== undefined && group !== undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `ambiguous node "${command.nodeId}" matches both a part and a group`,
      ),
    )
  }
  if (part === undefined && group === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }
  const isPart = part !== undefined
  const node = part ?? group!
  requireUnlocked(
    isPart
      ? partLockedBlock(working, node.id, viewState)
      : nodeLockedBlock(working, node.id, viewState),
    commandPath,
    index,
    'nodeId',
  )

  const currentWorld = createNodeWorldMatrix(node, working)
  const analysis = analyzeWorldMatrix(currentWorld)
  if (analysis.trs === null) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `current world transform of "${node.id}" is not representable as TRS (${analysis.diagnostic})`,
      ),
    )
  }
  const elements = currentWorld.elements
  const axisWorld = new THREE.Vector3(
    elements[0] * command.axis.x + elements[4] * command.axis.y + elements[8] * command.axis.z,
    elements[1] * command.axis.x + elements[5] * command.axis.y + elements[9] * command.axis.z,
    elements[2] * command.axis.x + elements[6] * command.axis.y + elements[10] * command.axis.z,
  )
  if (!(axisWorld.length() > 0) || !Number.isFinite(axisWorld.length())) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `axis of "${node.id}" has no world direction (degenerate world scale)`,
      ),
    )
  }
  const turn = shortestArcQuaternion(
    { x: axisWorld.x, y: axisWorld.y, z: axisWorld.z },
    command.target,
  )
  if (turn.x === 0 && turn.y === 0 && turn.z === 0) {
    return working
  }
  const worldPivot = new THREE.Vector3(node.pivot.x, node.pivot.y, node.pivot.z)
    .applyMatrix4(currentWorld)
  const worldRotation = new THREE.Quaternion(turn.x, turn.y, turn.z, turn.w)
    .multiply(new THREE.Quaternion(
      analysis.trs!.rotation.x,
      analysis.trs!.rotation.y,
      analysis.trs!.rotation.z,
      analysis.trs!.rotation.w,
    ))
  const handleWorld = new THREE.Matrix4().compose(
    worldPivot,
    worldRotation,
    new THREE.Vector3(analysis.trs!.scale.x, analysis.trs!.scale.y, analysis.trs!.scale.z),
  )
  const local = worldMatrixToLocalTransform(node, working, handleWorld)
  const localValid =
    Number.isFinite(local.position.x)
    && Number.isFinite(local.position.y)
    && Number.isFinite(local.position.z)
    && Number.isFinite(local.rotation.x)
    && Number.isFinite(local.rotation.y)
    && Number.isFinite(local.rotation.z)
    && Number.isFinite(local.rotation.w)
    && Number.isFinite(local.scale.x)
    && Number.isFinite(local.scale.y)
    && Number.isFinite(local.scale.z)
    && local.scale.x !== 0
    && local.scale.y !== 0
    && local.scale.z !== 0
  if (!localValid) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `aligned pose for "${node.id}" is not representable in its parent space (degenerate local scale)`,
      ),
    )
  }
  const candidate = { ...node, position: local.position, rotation: local.rotation, scale: local.scale }
  const expectedWorld = handleWorld
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(-node.pivot.x, -node.pivot.y, -node.pivot.z))
  const actualWorld = createNodeWorldMatrix(candidate, working)
  const magnification = Math.max(
    1,
    ...expectedWorld.elements.map((value) => Math.abs(value)),
  )
  const maxDifference = expectedWorld.elements.reduce(
    (worst, value, elementIndex) =>
      Math.max(worst, Math.abs(value - actualWorld.elements[elementIndex])),
    0,
  )
  if (!(maxDifference <= 1e-6 * magnification)) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `aligned pose for "${node.id}" is not representable in its parent space (shear)`,
      ),
    )
  }
  if (
    vec3Equal(local.position, node.position)
    && quaternionEqual(local.rotation, node.rotation)
    && vec3Equal(local.scale, node.scale)
  ) {
    return working
  }
  recordAffected(affected, isPart ? 'part' : 'group', node.id)
  return isPart
    ? {
        ...working,
        parts: working.parts.map((entry) =>
          entry.id === node.id ? (candidate as PartRecord) : entry,
        ),
      }
    : {
        ...working,
        groups: working.groups.map((entry) =>
          entry.id === node.id ? (candidate as GroupRecord) : entry,
        ),
      }
}

/**
 * Aim one node's signed forward axis at a world point or another node's
 * pivot (N10 look-at). Position and scale are preserved and the world
 * pivot stays fixed: the desired world rotation comes from sceneMath,
 * converts through the working hierarchy, and is verified by
 * reconstruction (relative 1e-6) before anything is written.
 */
function applyLookAt(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'look-at' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.nodeId)
  const group = working.groups.find((candidate) => candidate.id === command.nodeId)
  if (part !== undefined && group !== undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `ambiguous node "${command.nodeId}" matches both a part and a group`,
      ),
    )
  }
  if (part === undefined && group === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }
  const isPart = part !== undefined
  const node = part ?? group!
  requireUnlocked(
    isPart
      ? partLockedBlock(working, node.id, viewState)
      : nodeLockedBlock(working, node.id, viewState),
    commandPath,
    index,
    'nodeId',
  )

  const currentWorld = createNodeWorldMatrix(node, working)
  const analysis = analyzeWorldMatrix(currentWorld)
  if (analysis.trs === null) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `current world transform of "${node.id}" is not representable as TRS (${analysis.diagnostic})`,
      ),
    )
  }
  const worldPivot = new THREE.Vector3(node.pivot.x, node.pivot.y, node.pivot.z)
    .applyMatrix4(currentWorld)

  let targetPoint: { x: number; y: number; z: number }
  let targetPath = `${commandPath}.target`
  let targetField = 'target'
  if (command.targetNodeId !== undefined) {
    targetPath = `${commandPath}.targetNodeId`
    targetField = 'targetNodeId'
    const targetPart = working.parts.find(
      (candidate) => candidate.id === command.targetNodeId,
    )
    const targetGroup = working.groups.find(
      (candidate) => candidate.id === command.targetNodeId,
    )
    if (targetPart !== undefined && targetGroup !== undefined) {
      fail(
        issue(
          'unknown-node',
          targetPath,
          index,
          targetField,
          `ambiguous node "${command.targetNodeId}" matches both a part and a group`,
        ),
      )
    }
    const targetNode = targetPart ?? targetGroup
    if (targetNode === undefined) {
      fail(
        issue(
          'unknown-node',
          targetPath,
          index,
          targetField,
          `unknown node "${command.targetNodeId}"`,
        ),
      )
    }
    const targetPivot = new THREE.Vector3(
      targetNode!.pivot.x,
      targetNode!.pivot.y,
      targetNode!.pivot.z,
    ).applyMatrix4(createNodeWorldMatrix(targetNode!, working))
    targetPoint = { x: targetPivot.x, y: targetPivot.y, z: targetPivot.z }
  } else {
    targetPoint = command.target!
  }
  const direction = {
    x: targetPoint.x - worldPivot.x,
    y: targetPoint.y - worldPivot.y,
    z: targetPoint.z - worldPivot.z,
  }
  if (!(Math.hypot(direction.x, direction.y, direction.z) > 1e-12)) {
    fail(
      issue(
        'invalid-target',
        targetPath,
        index,
        targetField,
        `coincident target: node "${node.id}" pivot coincides with the target`,
      ),
    )
  }

  const upLocal = command.up ?? leastAlignedCanonicalAxis(command.forward)
  let worldRotationValue: Quaternion
  try {
    worldRotationValue = lookAtWorldRotation({
      currentRotation: analysis.trs!.rotation,
      forward: command.forward,
      up: upLocal,
      direction,
      ...(command.worldUp === undefined ? {} : { worldUp: command.worldUp }),
    })
  } catch (error) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `look-at for "${node.id}" is not representable: ${error instanceof Error ? error.message : 'invalid axes'}`,
      ),
    )
  }
  const handleWorld = new THREE.Matrix4().compose(
    worldPivot,
    new THREE.Quaternion(
      worldRotationValue!.x,
      worldRotationValue!.y,
      worldRotationValue!.z,
      worldRotationValue!.w,
    ),
    new THREE.Vector3(analysis.trs!.scale.x, analysis.trs!.scale.y, analysis.trs!.scale.z),
  )
  const local = worldMatrixToLocalTransform(node, working, handleWorld)
  const localValid =
    Number.isFinite(local.position.x)
    && Number.isFinite(local.position.y)
    && Number.isFinite(local.position.z)
    && Number.isFinite(local.rotation.x)
    && Number.isFinite(local.rotation.y)
    && Number.isFinite(local.rotation.z)
    && Number.isFinite(local.rotation.w)
    && Number.isFinite(local.scale.x)
    && Number.isFinite(local.scale.y)
    && Number.isFinite(local.scale.z)
    && local.scale.x !== 0
    && local.scale.y !== 0
    && local.scale.z !== 0
  if (!localValid) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `look-at for "${node.id}" is not representable in its parent space (degenerate local scale)`,
      ),
    )
  }
  const candidate = {
    ...node,
    position: local.position,
    rotation: local.rotation,
    scale: local.scale,
  }
  const expectedWorld = handleWorld
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(-node.pivot.x, -node.pivot.y, -node.pivot.z))
  const actualWorld = createNodeWorldMatrix(candidate, working)
  const magnification = Math.max(
    1,
    ...expectedWorld.elements.map((value) => Math.abs(value)),
  )
  const maxDifference = expectedWorld.elements.reduce(
    (worst, value, elementIndex) =>
      Math.max(worst, Math.abs(value - actualWorld.elements[elementIndex])),
    0,
  )
  if (!(maxDifference <= 1e-6 * magnification)) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `look-at for "${node.id}" is not representable in its parent space (shear)`,
      ),
    )
  }
  if (
    vec3Equal(local.position, node.position)
    && quaternionEqual(local.rotation, node.rotation)
    && vec3Equal(local.scale, node.scale)
  ) {
    return working
  }
  recordAffected(affected, isPart ? 'part' : 'group', node.id)
  return isPart
    ? {
        ...working,
        parts: working.parts.map((entry) =>
          entry.id === node.id ? (candidate as PartRecord) : entry,
        ),
      }
    : {
        ...working,
        groups: working.groups.map((entry) =>
          entry.id === node.id ? (candidate as GroupRecord) : entry,
        ),
      }
}

/**
 * Translate one node a signed distance along a node-local axis (N11
 * offset-along-axis), through the world conversion helper: the desired
 * world pivot is the current pivot plus the parent-transformed local
 * offset, converted back into parent space and verified by
 * reconstruction (relative 1e-6). Rotation, scale and pivot preserved;
 * zero distance is a no-op after resolution/lock checks.
 */
function applyOffsetAlongAxis(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'offset-along-axis' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.nodeId)
  const group = working.groups.find((candidate) => candidate.id === command.nodeId)
  if (part !== undefined && group !== undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `ambiguous node "${command.nodeId}" matches both a part and a group`,
      ),
    )
  }
  if (part === undefined && group === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }
  const isPart = part !== undefined
  const node = part ?? group!
  requireUnlocked(
    isPart
      ? partLockedBlock(working, node.id, viewState)
      : nodeLockedBlock(working, node.id, viewState),
    commandPath,
    index,
    'nodeId',
  )
  if (command.distance === 0) {
    return working
  }

  const currentWorld = createNodeWorldMatrix(node, working)
  const analysis = analyzeWorldMatrix(currentWorld)
  if (analysis.trs === null) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `current world transform of "${node.id}" is not representable as TRS (${analysis.diagnostic})`,
      ),
    )
  }
  const parentMatrix = createParentWorldMatrix(node, working)
  const parentDeterminant = parentMatrix.determinant()
  if (!(Number.isFinite(parentDeterminant) && parentDeterminant !== 0)) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `parent transform of "${node.id}" is singular (degenerate local scale)`,
      ),
    )
  }
  const worldPivot = new THREE.Vector3(node.pivot.x, node.pivot.y, node.pivot.z)
    .applyMatrix4(currentWorld)
  const displacement = transformedAxisOffset(parentMatrix, command.axis, command.distance)
  const desiredPivot = {
    x: worldPivot.x + displacement.x,
    y: worldPivot.y + displacement.y,
    z: worldPivot.z + displacement.z,
  }
  if (
    !Number.isFinite(desiredPivot.x)
    || !Number.isFinite(desiredPivot.y)
    || !Number.isFinite(desiredPivot.z)
  ) {
    fail(
      issue(
        'invalid-distance',
        `${commandPath}.distance`,
        index,
        'distance',
        `offset distance ${command.distance} overflows the world pivot of "${node.id}"`,
      ),
    )
  }
  const handleWorld = new THREE.Matrix4().compose(
    new THREE.Vector3(desiredPivot.x, desiredPivot.y, desiredPivot.z),
    new THREE.Quaternion(
      analysis.trs!.rotation.x,
      analysis.trs!.rotation.y,
      analysis.trs!.rotation.z,
      analysis.trs!.rotation.w,
    ),
    new THREE.Vector3(analysis.trs!.scale.x, analysis.trs!.scale.y, analysis.trs!.scale.z),
  )
  const local = worldMatrixToLocalTransform(node, working, handleWorld)
  const localValid =
    Number.isFinite(local.position.x)
    && Number.isFinite(local.position.y)
    && Number.isFinite(local.position.z)
    && Number.isFinite(local.rotation.x)
    && Number.isFinite(local.rotation.y)
    && Number.isFinite(local.rotation.z)
    && Number.isFinite(local.rotation.w)
    && Number.isFinite(local.scale.x)
    && Number.isFinite(local.scale.y)
    && Number.isFinite(local.scale.z)
    && local.scale.x !== 0
    && local.scale.y !== 0
    && local.scale.z !== 0
  if (!localValid) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `offset for "${node.id}" is not representable in its parent space (degenerate local scale)`,
      ),
    )
  }
  const candidate = {
    ...node,
    position: local.position,
    rotation: local.rotation,
    scale: local.scale,
  }
  const expectedWorld = handleWorld
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(-node.pivot.x, -node.pivot.y, -node.pivot.z))
  const actualWorld = createNodeWorldMatrix(candidate, working)
  const magnification = Math.max(
    1,
    ...expectedWorld.elements.map((value) => Math.abs(value)),
  )
  const maxDifference = expectedWorld.elements.reduce(
    (worst, value, elementIndex) =>
      Math.max(worst, Math.abs(value - actualWorld.elements[elementIndex])),
    0,
  )
  if (!(maxDifference <= 1e-6 * magnification)) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `offset for "${node.id}" is not representable in its parent space (shear)`,
      ),
    )
  }
  if (
    vec3Equal(local.position, node.position)
    && quaternionEqual(local.rotation, node.rotation)
    && vec3Equal(local.scale, node.scale)
  ) {
    return working
  }
  recordAffected(affected, isPart ? 'part' : 'group', node.id)
  return isPart
    ? {
        ...working,
        parts: working.parts.map((entry) =>
          entry.id === node.id ? (candidate as PartRecord) : entry,
        ),
      }
    : {
        ...working,
        groups: working.groups.map((entry) =>
          entry.id === node.id ? (candidate as GroupRecord) : entry,
        ),
      }
}

/**
 * Fit a centered primitive part between two world points (N12
 * fit-between): pivot lands on the midpoint, the long axis aligns to
 * the endpoint direction by shortest arc, and only that dimension
 * scales (measured local extents) so the extents meet both endpoints.
 * Converted through the working hierarchy and verified by
 * reconstruction (relative 1e-6) before anything is written.
 */
function applyFitBetween(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'fit-between' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const partIndex = working.parts.findIndex((part) => part.id === command.nodeId)
  if (partIndex === -1) {
    const wrongKind = working.groups.some((group) => group.id === command.nodeId)
    fail(
      issue(
        'unknown-part',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        wrongKind
          ? `"${command.nodeId}" is a group, not a part`
          : `unknown part "${command.nodeId}"`,
      ),
    )
  }
  const part = working.parts[partIndex]
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'nodeId',
  )

  const result = planFitPartBetween(
    working,
    part,
    command.axis,
    command.from,
    command.to,
  )
  if (!result.ok) {
    fail(
      issue(
        result.code,
        `${commandPath}.${result.field}`,
        index,
        result.field,
        result.message,
      ),
    )
  }
  if (!result.changed) {
    return working
  }
  recordAffected(affected, "part", part.id)
  return {
    ...working,
    parts: working.parts.map((entry) =>
      entry.id === part.id
        ? {
            ...entry,
            position: result.position,
            rotation: result.rotation,
            scale: result.scale,
          }
        : entry,
    ),
  }
}

/**
 * Attach one node under a group at a parent-local pivot offset (N13):
 * reparent plus explicit offset, preserving world orientation by
 * default. Reuses the reparent hierarchy checks (cycle, keyed subtree,
 * singular parent, shear) and converts through the working hierarchy
 * with reconstruction verification (relative 1e-6) before anything is
 * written, so rejected attachments leave the hierarchy unchanged.
 */
/**
 * Mate two authored sockets by moving one explicit assembly root (2qk.1
 * snap-sockets). The shared pure planner resolves both socket frames,
 * applies the documented mating axis/roll/offset convention, converts
 * through the working parent frame and verifies the reconstruction at the
 * authored scale before anything is written. `fitRevision` must equal the
 * batch base revision, matching the `socket-fit` preview pin.
 */
function applySnapSockets(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'snap-sockets' }>,
  index: number,
  baseRevision: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  if (command.fitRevision > baseRevision) {
    fail(
      issue(
        'invalid-preview-revision',
        `${commandPath}.fitRevision`,
        index,
        'fitRevision',
        `fitRevision ${command.fitRevision} is ahead of baseRevision ${baseRevision}; run socket-fit at the current revision first`,
      ),
    )
  }
  if (command.fitRevision < baseRevision) {
    fail(
      issue(
        'stale-preview',
        `${commandPath}.fitRevision`,
        index,
        'fitRevision',
        `fitRevision ${command.fitRevision} is stale; the socket-fit preview was taken at an older revision than baseRevision ${baseRevision} — re-run socket-fit`,
      ),
    )
  }

  const rootPart = working.parts.find(
    (part) => part.id === command.movingRootId,
  )
  const rootGroup = working.groups.find(
    (group) => group.id === command.movingRootId,
  )
  if (rootPart === undefined && rootGroup === undefined) {
    fail(
      issue(
        'unknown-moving-root',
        `${commandPath}.movingRootId`,
        index,
        'movingRootId',
        `unknown moving assembly root "${command.movingRootId}"`,
      ),
    )
  }
  const root: NodeRecord = rootPart ?? rootGroup!
  requireUnlocked(
    nodeLockedBlock(working, root.id, viewState),
    commandPath,
    index,
    'movingRootId',
  )

  const result = planSocketFit(working, {
    movingRootId: command.movingRootId,
    movingSocketId: command.movingSocketId,
    targetSocketId: command.targetSocketId,
    ...(command.rollDegrees !== undefined
      ? { rollDegrees: command.rollDegrees }
      : {}),
    ...(command.offset !== undefined ? { offset: command.offset } : {}),
  })
  if (!result.ok) {
    fail(
      issue(
        result.code,
        `${commandPath}.${result.field}`,
        index,
        result.field,
        result.message,
      ),
    )
  }
  if (!result.changed) {
    return working
  }
  recordAffected(affected, rootPart !== undefined ? 'part' : 'group', root.id)
  return rootPart !== undefined
    ? {
        ...working,
        parts: working.parts.map((part) =>
          part.id === rootPart.id
            ? {
                ...part,
                position: result.plan.position,
                rotation: result.plan.rotation,
                scale: result.plan.scale,
              }
            : part,
        ),
      }
    : {
        ...working,
        groups: working.groups.map((group) =>
          group.id === rootGroup!.id
            ? {
                ...group,
                position: result.plan.position,
                rotation: result.plan.rotation,
                scale: result.plan.scale,
              }
            : group,
        ),
      }
}

function applyAttachToNode(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'attach-to-node' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.nodeId)
  const group = working.groups.find((candidate) => candidate.id === command.nodeId)
  if (part !== undefined && group !== undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `ambiguous node "${command.nodeId}" matches both a part and a group`,
      ),
    )
  }
  if (part === undefined && group === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }
  const isPart = part !== undefined
  const node = part ?? group!
  requireUnlocked(
    nodeLockedBlock(working, node.id, viewState),
    commandPath,
    index,
    'nodeId',
  )

  const parent = working.groups.find(
    (candidate) => candidate.id === command.parentGroupId,
  )
  if (parent === undefined) {
    const wrongKind = working.parts.some(
      (candidate) => candidate.id === command.parentGroupId,
    )
    fail(
      issue(
        wrongKind ? 'invalid-parent' : 'unknown-group',
        `${commandPath}.parentGroupId`,
        index,
        'parentGroupId',
        wrongKind
          ? `"${command.parentGroupId}" is a part, not a parent group`
          : `unknown parent group "${command.parentGroupId}"`,
      ),
    )
  }

  // Cycle: a group cannot attach under itself or a descendant.
  if (!isPart) {
    let ancestorId: string | null = command.parentGroupId
    const seen = new Set<string>()
    while (ancestorId !== null && !seen.has(ancestorId)) {
      if (ancestorId === node.id) {
        fail(
          issue(
            'reparent-cycle',
            `${commandPath}.parentGroupId`,
            index,
            'parentGroupId',
            `Cannot attach group "${node.id}" under its descendant "${command.parentGroupId}"`,
          ),
        )
      }
      seen.add(ancestorId)
      ancestorId = working.groups.find(
        (candidate) => candidate.id === ancestorId,
      )?.parentGroupId ?? null
    }
  }

  // Keyed subtree: reparenting a keyed subtree would silently drop keys.
  const subtreeIds = new Set<string>([node.id])
  if (!isPart) {
    let expanded = true
    while (expanded) {
      expanded = false
      for (const candidate of working.groups) {
        if (
          candidate.parentGroupId !== null
          && subtreeIds.has(candidate.parentGroupId)
          && !subtreeIds.has(candidate.id)
        ) {
          subtreeIds.add(candidate.id)
          expanded = true
        }
      }
    }
    for (const candidate of working.parts) {
      if (
        candidate.parentGroupId !== null
        && subtreeIds.has(candidate.parentGroupId)
      ) {
        subtreeIds.add(candidate.id)
      }
    }
  }
  const keyed = working.clips.some((clip) =>
    clip.tracks.some(
      (track) => subtreeIds.has(track.nodeId) && track.keys.length > 0,
    ),
  )
  if (keyed) {
    fail(
      issue(
        'keyed-subtree',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `Cannot attach node "${node.id}": its subtree contains animation keys`,
      ),
    )
  }

  const preserveWorld = command.preserveWorld !== false
  const offset = command.offset ?? { ...parent!.pivot }
  const parentWorld = createNodeWorldMatrix(parent!, working)

  let nextNode: PartRecord | GroupRecord
  if (preserveWorld) {
    const parentDeterminant = parentWorld.determinant()
    if (!(Number.isFinite(parentDeterminant) && parentDeterminant !== 0)) {
      fail(
        issue(
          'singular-parent',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          `Cannot attach node "${node.id}": parent "${parent!.id}" has a non-invertible transform`,
        ),
      )
    }
    const currentWorld = createNodeWorldMatrix(node, working)
    const analysis = analyzeWorldMatrix(currentWorld)
    if (analysis.trs === null) {
      fail(
        issue(
          'reparent-shear',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          `Cannot attach node "${node.id}": its current world transform would require shear (${analysis.diagnostic})`,
        ),
      )
    }
    const desiredPivot = new THREE.Vector3(offset.x, offset.y, offset.z)
      .applyMatrix4(parentWorld)
    const handleWorld = new THREE.Matrix4().compose(
      desiredPivot,
      new THREE.Quaternion(
        analysis.trs!.rotation.x,
        analysis.trs!.rotation.y,
        analysis.trs!.rotation.z,
        analysis.trs!.rotation.w,
      ),
      new THREE.Vector3(
        analysis.trs!.scale.x,
        analysis.trs!.scale.y,
        analysis.trs!.scale.z,
      ),
    )
    const candidateNode = { ...node, parentGroupId: parent!.id }
    const local = worldMatrixToLocalTransform(candidateNode, working, handleWorld)
    const localValid =
      Number.isFinite(local.position.x)
      && Number.isFinite(local.position.y)
      && Number.isFinite(local.position.z)
      && Number.isFinite(local.rotation.x)
      && Number.isFinite(local.rotation.y)
      && Number.isFinite(local.rotation.z)
      && Number.isFinite(local.rotation.w)
      && Number.isFinite(local.scale.x)
      && Number.isFinite(local.scale.y)
      && Number.isFinite(local.scale.z)
      && local.scale.x !== 0
      && local.scale.y !== 0
      && local.scale.z !== 0
    if (!localValid) {
      fail(
        issue(
          'reparent-shear',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          `Cannot attach node "${node.id}": the new parent transform would require shear (degenerate local scale)`,
        ),
      )
    }
    nextNode = {
      ...node,
      parentGroupId: parent!.id,
      position: local.position,
      rotation: local.rotation,
      scale: local.scale,
    }
    const candidateDocument = isPart
      ? {
          ...working,
          parts: working.parts.map((entry) =>
            entry.id === node.id ? (nextNode as PartRecord) : entry,
          ),
        }
      : {
          ...working,
          groups: working.groups.map((entry) =>
            entry.id === node.id ? (nextNode as GroupRecord) : entry,
          ),
        }
    const expectedWorld = handleWorld
      .clone()
      .multiply(new THREE.Matrix4().makeTranslation(-node.pivot.x, -node.pivot.y, -node.pivot.z))
    const actualWorld = createNodeWorldMatrix(nextNode, candidateDocument)
    const magnification = Math.max(
      1,
      ...expectedWorld.elements.map((value) => Math.abs(value)),
    )
    const maxDifference = expectedWorld.elements.reduce(
      (worst, value, elementIndex) =>
        Math.max(worst, Math.abs(value - actualWorld.elements[elementIndex])),
      0,
    )
    if (!(maxDifference <= 1e-6 * magnification)) {
      fail(
        issue(
          'reparent-shear',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          `Cannot attach node "${node.id}": the new parent transform would require shear`,
        ),
      )
    }
  } else {
    nextNode = {
      ...node,
      parentGroupId: parent!.id,
      position: { ...offset },
    }
  }

  if (
    nextNode.parentGroupId === node.parentGroupId
    && vec3Equal(nextNode.position, node.position)
    && quaternionEqual(nextNode.rotation, node.rotation)
    && vec3Equal(nextNode.scale, node.scale)
  ) {
    return working
  }
  recordAffected(affected, isPart ? 'part' : 'group', node.id)
  if (node.parentGroupId !== null && node.parentGroupId !== parent!.id) {
    recordAffected(affected, 'group', node.parentGroupId)
  }
  recordAffected(affected, 'group', parent!.id)
  return isPart
    ? {
        ...working,
        parts: working.parts.map((entry) =>
          entry.id === node.id ? (nextNode as PartRecord) : entry,
        ),
      }
    : {
        ...working,
        groups: working.groups.map((entry) =>
          entry.id === node.id ? (nextNode as GroupRecord) : entry,
        ),
      }
}

/**
 * Place a part flush on a face of another part (N14 place-on-face): the
 * part rotates about its pivot so its contact axis aligns
 * anti-parallel to the face world normal, then translates along the
 * normal so the measured contact extent sits `gap` above the facet
 * plane. Converted through the working hierarchy and verified by
 * reconstruction (relative 1e-6) before anything is written.
 */
function applyPlaceOnFace(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'place-on-face' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const partIndex = working.parts.findIndex((part) => part.id === command.nodeId)
  if (partIndex === -1) {
    const wrongKind = working.groups.some((group) => group.id === command.nodeId)
    fail(
      issue(
        'unknown-part',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        wrongKind
          ? `"${command.nodeId}" is a group, not a part`
          : `unknown part "${command.nodeId}"`,
      ),
    )
  }
  const part = working.parts[partIndex]
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'nodeId',
  )
  const keyed = working.clips.some((clip) =>
    clip.tracks.some(
      (track) => track.nodeId === part.id && track.keys.length > 0,
    ),
  )
  if (keyed) {
    fail(
      issue(
        'keyed-target',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `part "${part.id}" has authored keys; place-on-face would rewrite its rest transform`,
      ),
    )
  }

  const target = resolveFaceTarget(working, command, commandPath, index)
  const located = locateFace(working, target.faceId)
  if (located === null) {
    fail(
      issue(
        'unknown-face',
        target.path,
        index,
        target.field,
        `unknown face "${target.faceId}"`,
      ),
    )
  }
  const owner = working.parts[located!.partIndex]
  if (owner.id === part.id) {
    const selfPath = command.faceRef !== undefined
      ? `${commandPath}.faceRef.partId`
      : target.path
    const selfField = command.faceRef !== undefined ? 'faceRef.partId' : target.field
    fail(
      issue(
        'invalid-target',
        selfPath,
        index,
        selfField,
        `part "${part.id}" cannot be placed on its own face "${target.faceId}"`,
      ),
    )
  }

  const ownerWorld = createNodeWorldMatrix(owner, working)
  const faceWorldPoints = located!.face.vertexIds.map((vertexId) => {
    const vertex = owner.mesh.vertices.find((candidate) => candidate.id === vertexId)
    if (vertex === undefined) {
      fail(
        issue(
          'unsupported-geometry',
          target.path,
          index,
          target.field,
          `face "${target.faceId}" references missing vertex "${vertexId}"`,
        ),
      )
    }
    const point = new THREE.Vector3(
      vertex!.position.x,
      vertex!.position.y,
      vertex!.position.z,
    ).applyMatrix4(ownerWorld)
    return { x: point.x, y: point.y, z: point.z }
  })
  const normal = polygonNormal(faceWorldPoints)
  if (normal === null) {
    fail(
      issue(
        'unsupported-geometry',
        target.path,
        index,
        target.field,
        `face "${target.faceId}" is degenerate (zero area)`,
      ),
    )
  }
  const faceCenter = {
    x: faceWorldPoints.reduce((sum, point) => sum + point.x, 0) / faceWorldPoints.length,
    y: faceWorldPoints.reduce((sum, point) => sum + point.y, 0) / faceWorldPoints.length,
    z: faceWorldPoints.reduce((sum, point) => sum + point.z, 0) / faceWorldPoints.length,
  }

  const currentWorld = createNodeWorldMatrix(part, working)
  const analysis = analyzeWorldMatrix(currentWorld)
  if (analysis.trs === null) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `current world transform of "${part.id}" is not representable as TRS (${analysis.diagnostic})`,
      ),
    )
  }
  const elements = currentWorld.elements
  const transformDirection = (axis: { x: number; y: number; z: number }) => {
    const vec = new THREE.Vector3(
      elements[0] * axis.x + elements[4] * axis.y + elements[8] * axis.z,
      elements[1] * axis.x + elements[5] * axis.y + elements[9] * axis.z,
      elements[2] * axis.x + elements[6] * axis.y + elements[10] * axis.z,
    )
    const length = vec.length()
    return length > 0 && Number.isFinite(length) ? vec.divideScalar(length) : null
  }

  let contactAxis: { x: number; y: number; z: number }
  if (command.axis !== undefined) {
    const axisLength = Math.hypot(command.axis.x, command.axis.y, command.axis.z)
    contactAxis = {
      x: command.axis.x / axisLength,
      y: command.axis.y / axisLength,
      z: command.axis.z / axisLength,
    }
  } else {
    const candidates = [
      { x: 1, y: 0, z: 0 },
      { x: -1, y: 0, z: 0 },
      { x: 0, y: 1, z: 0 },
      { x: 0, y: -1, z: 0 },
      { x: 0, y: 0, z: 1 },
      { x: 0, y: 0, z: -1 },
    ]
    let best: { x: number; y: number; z: number } = candidates[0]
    let bestDot = Number.POSITIVE_INFINITY
    for (const candidate of candidates) {
      const worldDir = transformDirection(candidate)
      const dot = worldDir === null
        ? Number.POSITIVE_INFINITY
        : worldDir.x * normal!.x + worldDir.y * normal!.y + worldDir.z * normal!.z
      if (dot < bestDot) {
        bestDot = dot
        best = candidate
      }
    }
    contactAxis = best
  }
  const contactWorldDir = transformDirection(contactAxis)
  if (contactWorldDir === null) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `contact axis of "${part.id}" has no world direction (degenerate world scale)`,
      ),
    )
  }

  const worldPivot = new THREE.Vector3(part.pivot.x, part.pivot.y, part.pivot.z)
    .applyMatrix4(currentWorld)
  const turn = shortestArcQuaternion(
    { x: contactWorldDir!.x, y: contactWorldDir!.y, z: contactWorldDir!.z },
    { x: -normal!.x, y: -normal!.y, z: -normal!.z },
  )
  const rotatedWorldRotation = new THREE.Quaternion(turn.x, turn.y, turn.z, turn.w)
    .multiply(new THREE.Quaternion(
      analysis.trs!.rotation.x,
      analysis.trs!.rotation.y,
      analysis.trs!.rotation.z,
      analysis.trs!.rotation.w,
    ))
  const rotatedHandle = new THREE.Matrix4().compose(
    worldPivot,
    rotatedWorldRotation,
    new THREE.Vector3(
      analysis.trs!.scale.x,
      analysis.trs!.scale.y,
      analysis.trs!.scale.z,
    ),
  )
  const rotatedLocal = worldMatrixToLocalTransform(part, working, rotatedHandle)
  const rotatedCandidate = {
    ...part,
    position: rotatedLocal.position,
    rotation: rotatedLocal.rotation,
    scale: rotatedLocal.scale,
  }
  const rotatedWorldPoints: Array<{ x: number; y: number; z: number }> = []
  const rotatedWorldMatrix = createNodeWorldMatrix(rotatedCandidate, working)
  for (const vertex of part.mesh.vertices) {
    const point = new THREE.Vector3(
      vertex.position.x,
      vertex.position.y,
      vertex.position.z,
    ).applyMatrix4(rotatedWorldMatrix)
    rotatedWorldPoints.push({ x: point.x, y: point.y, z: point.z })
  }
  const gap = command.gap ?? 0
  const minAlongNormal = Math.min(
    ...rotatedWorldPoints.map((point) =>
      (point.x - faceCenter.x) * normal!.x
      + (point.y - faceCenter.y) * normal!.y
      + (point.z - faceCenter.z) * normal!.z),
  )
  const shift = gap - minAlongNormal
  const desiredPivot = {
    x: worldPivot.x + normal!.x * shift,
    y: worldPivot.y + normal!.y * shift,
    z: worldPivot.z + normal!.z * shift,
  }
  if (
    !Number.isFinite(desiredPivot.x)
    || !Number.isFinite(desiredPivot.y)
    || !Number.isFinite(desiredPivot.z)
  ) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `placement for "${part.id}" overflows to a non-finite pivot`,
      ),
    )
  }
  const handleWorld = new THREE.Matrix4().compose(
    new THREE.Vector3(desiredPivot.x, desiredPivot.y, desiredPivot.z),
    rotatedWorldRotation,
    new THREE.Vector3(
      analysis.trs!.scale.x,
      analysis.trs!.scale.y,
      analysis.trs!.scale.z,
    ),
  )
  const local = worldMatrixToLocalTransform(part, working, handleWorld)
  const localValid =
    Number.isFinite(local.position.x)
    && Number.isFinite(local.position.y)
    && Number.isFinite(local.position.z)
    && Number.isFinite(local.rotation.x)
    && Number.isFinite(local.rotation.y)
    && Number.isFinite(local.rotation.z)
    && Number.isFinite(local.rotation.w)
    && Number.isFinite(local.scale.x)
    && Number.isFinite(local.scale.y)
    && Number.isFinite(local.scale.z)
    && local.scale.x !== 0
    && local.scale.y !== 0
    && local.scale.z !== 0
  if (!localValid) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `placement for "${part.id}" is not representable in its parent space (degenerate local scale)`,
      ),
    )
  }
  const candidate = {
    ...part,
    position: local.position,
    rotation: local.rotation,
    scale: local.scale,
  }
  const expectedWorld = handleWorld
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(-part.pivot.x, -part.pivot.y, -part.pivot.z))
  const actualWorld = createNodeWorldMatrix(candidate, working)
  const magnification = Math.max(
    1,
    ...expectedWorld.elements.map((value) => Math.abs(value)),
  )
  const maxDifference = expectedWorld.elements.reduce(
    (worst, value, elementIndex) =>
      Math.max(worst, Math.abs(value - actualWorld.elements[elementIndex])),
    0,
  )
  if (!(maxDifference <= 1e-6 * magnification)) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `placement for "${part.id}" is not representable in its parent space (shear)`,
      ),
    )
  }
  if (
    vec3Equal(local.position, part.position)
    && quaternionEqual(local.rotation, part.rotation)
    && vec3Equal(local.scale, part.scale)
  ) {
    return working
  }
  recordAffected(affected, 'part', part.id)
  return {
    ...working,
    parts: working.parts.map((entry) =>
      entry.id === part.id ? candidate : entry,
    ),
  }
}

/**
 * Distribute ordered nodes' pivots evenly between two world endpoints
 * (N15 distribute-along-axis), reusing the transform-parts preflight
 * pattern: every member is resolved, lock/hidden-checked, converted
 * through the working hierarchy and reconstruction-verified (relative
 * 1e-6) before anything is written, so any failure rejects the whole
 * batch atomically. World rotation/scale are preserved per member.
 */
function applyDistributeAlongAxis(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'distribute-along-axis' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const targets = distributePoints(command.from, command.to, command.nodeIds.length)

  interface PlannedMember {
    readonly node: PartRecord | GroupRecord
    readonly isPart: boolean
    readonly local: { position: Vec3; rotation: Quaternion; scale: Vec3 }
  }
  const planned: PlannedMember[] = []
  command.nodeIds.forEach((nodeId, memberIndex) => {
    const memberPath = `${commandPath}.nodeIds[${memberIndex}]`
    const part = working.parts.find((candidate) => candidate.id === nodeId)
    const group = working.groups.find((candidate) => candidate.id === nodeId)
    if (part !== undefined && group !== undefined) {
      fail(
        issue(
          'unknown-node',
          memberPath,
          index,
          'nodeIds',
          `ambiguous node "${nodeId}" matches both a part and a group`,
        ),
      )
    }
    if (part === undefined && group === undefined) {
      fail(
        issue(
          'unknown-node',
          memberPath,
          index,
          'nodeIds',
          `unknown node "${nodeId}"`,
        ),
      )
    }
    const isPart = part !== undefined
    const node = part ?? group!
    const lockBlock = isPart
      ? partLockedBlock(working, node.id, viewState)
      : nodeLockedBlock(working, node.id, viewState)
    if (lockBlock !== null) {
      fail(
        issue('part-locked', memberPath, index, 'nodeIds', lockBlock.message),
      )
    }
    if (isPart && isPartHidden(node.id, viewState)) {
      fail(
        issue(
          'part-hidden',
          memberPath,
          index,
          'nodeIds',
          `part "${node.id}" is hidden`,
        ),
      )
    }

    const currentWorld = createNodeWorldMatrix(node, working)
    const analysis = analyzeWorldMatrix(currentWorld)
    if (analysis.trs === null) {
      fail(
        issue(
          'transform-not-representable',
          memberPath,
          index,
          'nodeIds',
          `current world transform of "${node.id}" is not representable as TRS (${analysis.diagnostic})`,
        ),
      )
    }
    const target = targets[memberIndex]
    const handleWorld = new THREE.Matrix4().compose(
      new THREE.Vector3(target.x, target.y, target.z),
      new THREE.Quaternion(
        analysis.trs!.rotation.x,
        analysis.trs!.rotation.y,
        analysis.trs!.rotation.z,
        analysis.trs!.rotation.w,
      ),
      new THREE.Vector3(
        analysis.trs!.scale.x,
        analysis.trs!.scale.y,
        analysis.trs!.scale.z,
      ),
    )
    const local = worldMatrixToLocalTransform(node, working, handleWorld)
    const localValid =
      Number.isFinite(local.position.x)
      && Number.isFinite(local.position.y)
      && Number.isFinite(local.position.z)
      && Number.isFinite(local.rotation.x)
      && Number.isFinite(local.rotation.y)
      && Number.isFinite(local.rotation.z)
      && Number.isFinite(local.rotation.w)
      && Number.isFinite(local.scale.x)
      && Number.isFinite(local.scale.y)
      && Number.isFinite(local.scale.z)
      && local.scale.x !== 0
      && local.scale.y !== 0
      && local.scale.z !== 0
    if (!localValid) {
      fail(
        issue(
          'transform-not-representable',
          memberPath,
          index,
          'nodeIds',
          `distributed pose for "${node.id}" is not representable in its parent space (degenerate local scale)`,
        ),
      )
    }
    const candidate = {
      ...node,
      position: local.position,
      rotation: local.rotation,
      scale: local.scale,
    }
    const expectedWorld = handleWorld
      .clone()
      .multiply(new THREE.Matrix4().makeTranslation(-node.pivot.x, -node.pivot.y, -node.pivot.z))
    const actualWorld = createNodeWorldMatrix(candidate, working)
    const magnification = Math.max(
      1,
      ...expectedWorld.elements.map((value) => Math.abs(value)),
    )
    const maxDifference = expectedWorld.elements.reduce(
      (worst, value, elementIndex) =>
        Math.max(worst, Math.abs(value - actualWorld.elements[elementIndex])),
      0,
    )
    if (!(maxDifference <= 1e-6 * magnification)) {
      fail(
        issue(
          'transform-not-representable',
          memberPath,
          index,
          'nodeIds',
          `distributed pose for "${node.id}" is not representable in its parent space (shear)`,
        ),
      )
    }
    planned.push({ node, isPart, local })
  })

  let next = working
  for (const member of planned) {
    if (
      vec3Equal(member.local.position, member.node.position)
      && quaternionEqual(member.local.rotation, member.node.rotation)
      && vec3Equal(member.local.scale, member.node.scale)
    ) {
      continue
    }
    recordAffected(affected, member.isPart ? 'part' : 'group', member.node.id)
    const replacement = {
      ...member.node,
      position: member.local.position,
      rotation: member.local.rotation,
      scale: member.local.scale,
    }
    next = member.isPart
      ? {
          ...next,
          parts: next.parts.map((entry) =>
            entry.id === member.node.id ? (replacement as PartRecord) : entry,
          ),
        }
      : {
          ...next,
          groups: next.groups.map((entry) =>
            entry.id === member.node.id ? (replacement as GroupRecord) : entry,
          ),
        }
  }
  return next
}

/**
 * Orbit one node around a chosen world point (N16 rotate-around-point):
 * the world-space translated axis-angle variant — both pivot position
 * and orientation orbit about `axis` through `center`, converted
 * through the working hierarchy and verified by reconstruction
 * (relative 1e-6) before anything is written.
 */
function applyRotateAroundPoint(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'rotate-around-point' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.nodeId)
  const group = working.groups.find((candidate) => candidate.id === command.nodeId)
  if (part !== undefined && group !== undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `ambiguous node "${command.nodeId}" matches both a part and a group`,
      ),
    )
  }
  if (part === undefined && group === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }
  const isPart = part !== undefined
  const node = part ?? group!
  requireUnlocked(
    isPart
      ? partLockedBlock(working, node.id, viewState)
      : nodeLockedBlock(working, node.id, viewState),
    commandPath,
    index,
    'nodeId',
  )
  const normalizedDegrees = ((command.degrees % 360) + 360) % 360
  if (normalizedDegrees === 0) {
    return working
  }

  const currentWorld = createNodeWorldMatrix(node, working)
  const analysis = analyzeWorldMatrix(currentWorld)
  if (analysis.trs === null) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `current world transform of "${node.id}" is not representable as TRS (${analysis.diagnostic})`,
      ),
    )
  }
  const parentMatrix = createParentWorldMatrix(node, working)
  const parentDeterminant = parentMatrix.determinant()
  if (!(Number.isFinite(parentDeterminant) && parentDeterminant !== 0)) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `parent transform of "${node.id}" is singular (degenerate local scale)`,
      ),
    )
  }

  const orbit = axisAngleAboutPoint(command.center, command.axis, command.degrees)
  const currentHandle = currentWorld
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(node.pivot.x, node.pivot.y, node.pivot.z))
  const handleWorld = orbit.multiply(currentHandle)
  const local = worldMatrixToLocalTransform(node, working, handleWorld)
  const localValid =
    Number.isFinite(local.position.x)
    && Number.isFinite(local.position.y)
    && Number.isFinite(local.position.z)
    && Number.isFinite(local.rotation.x)
    && Number.isFinite(local.rotation.y)
    && Number.isFinite(local.rotation.z)
    && Number.isFinite(local.rotation.w)
    && Number.isFinite(local.scale.x)
    && Number.isFinite(local.scale.y)
    && Number.isFinite(local.scale.z)
    && local.scale.x !== 0
    && local.scale.y !== 0
    && local.scale.z !== 0
  if (!localValid) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `orbit for "${node.id}" is not representable in its parent space (degenerate local scale)`,
      ),
    )
  }
  const candidate = {
    ...node,
    position: local.position,
    rotation: local.rotation,
    scale: local.scale,
  }
  const expectedWorld = handleWorld
    .clone()
    .multiply(new THREE.Matrix4().makeTranslation(-node.pivot.x, -node.pivot.y, -node.pivot.z))
  const actualWorld = createNodeWorldMatrix(candidate, working)
  const magnification = Math.max(
    1,
    ...expectedWorld.elements.map((value) => Math.abs(value)),
  )
  const maxDifference = expectedWorld.elements.reduce(
    (worst, value, elementIndex) =>
      Math.max(worst, Math.abs(value - actualWorld.elements[elementIndex])),
    0,
  )
  if (!(maxDifference <= 1e-6 * magnification)) {
    fail(
      issue(
        'transform-not-representable',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `orbit for "${node.id}" is not representable in its parent space (shear)`,
      ),
    )
  }
  if (
    vec3Equal(local.position, node.position)
    && quaternionEqual(local.rotation, node.rotation)
    && vec3Equal(local.scale, node.scale)
  ) {
    return working
  }
  recordAffected(affected, isPart ? 'part' : 'group', node.id)
  return isPart
    ? {
        ...working,
        parts: working.parts.map((entry) =>
          entry.id === node.id ? (candidate as PartRecord) : entry,
        ),
      }
    : {
        ...working,
        groups: working.groups.map((entry) =>
          entry.id === node.id ? (candidate as GroupRecord) : entry,
        ),
      }
}

function applyResizePart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'resize-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const partIndex = working.parts.findIndex(
    (part) => part.id === command.partId,
  )
  if (partIndex === -1) {
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        `unknown part "${command.partId}"`,
      ),
    )
  }

  const part = working.parts[partIndex]
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )
  const currentValue = part.scale[command.axis]
  const nextValue = currentValue * command.factor

  if (!Number.isFinite(nextValue)) {
    fail(
      issue(
        'invalid-factor',
        `${commandPath}.factor`,
        index,
        'factor',
        `resizing part "${command.partId}" axis "${command.axis}" produced a non-finite scale`,
      ),
    )
  }

  if (nextValue === currentValue) {
    return working
  }

  const nextPart: PartRecord = {
    ...part,
    scale: { ...part.scale, [command.axis]: nextValue },
  }

  recordAffected(affected, 'part', part.id)

  return {
    ...working,
    parts: working.parts.map((candidate, candidateIndex) =>
      candidateIndex === partIndex ? nextPart : candidate,
    ),
  }
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, i) => jsonValuesEqual(entry, b[i]))
  }
  if (
    typeof a === 'object' && a !== null &&
    typeof b === 'object' && b !== null &&
    !Array.isArray(a) && !Array.isArray(b)
  ) {
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    return (
      aKeys.length === bKeys.length &&
      aKeys.every(
        (key) =>
          key in b &&
          jsonValuesEqual(
            (a as Record<string, unknown>)[key],
            (b as Record<string, unknown>)[key],
          ),
      )
    )
  }
  return false
}

/**
 * Replace a node's whole extras record (B5); null clears it. Locked
 * parts, locked groups and groups with locked descendants reject. An
 * identical record (including both-absent) is a no-op.
 */
function applySetMetadata(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-metadata' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const node = findNode(working, command.nodeId)
  if (node === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }
  const found = node!
  const current = found.extras ?? null
  if (jsonValuesEqual(current, command.extras)) {
    return working
  }

  if ('mesh' in found) {
    requireUnlocked(
      partLockedBlock(working, found.id, viewState),
      commandPath,
      index,
      'nodeId',
    )
  } else {
    if (isPartLocked(found.id, viewState)) {
      fail(
        issue(
          'part-locked',
          `${commandPath}.nodeId`,
          index,
          'nodeId',
          `group "${found.id}" is locked`,
        ),
      )
    }
    // Locked descendant groups reject too (parts via nodeLockedBlock).
    const descendantGroupIds: string[] = []
    const walk = (parentId: string): void => {
      for (const group of working.groups) {
        if (group.parentGroupId === parentId) {
          descendantGroupIds.push(group.id)
          walk(group.id)
        }
      }
    }
    walk(found.id)
    const lockedGroup = descendantGroupIds.find((id) =>
      isPartLocked(id, viewState),
    )
    if (lockedGroup !== undefined) {
      fail(
        issue(
          'part-locked',
          `${commandPath}.nodeId`,
          index,
          'nodeId',
          `group "${found.id}" contains locked group "${lockedGroup}"`,
        ),
      )
    }
    requireUnlocked(
      nodeLockedBlock(working, found.id, viewState),
      commandPath,
      index,
      'nodeId',
    )
  }

  const withReplacedExtras = <T extends PartRecord | GroupRecord>(record: T): T => {
    const next = { ...record }
    if (command.extras === null) {
      delete next.extras
    } else {
      next.extras = cloneJsonRecord(command.extras)
    }
    return next
  }

  recordAffected(affected, 'mesh' in found ? 'part' : 'group', found.id)
  return 'mesh' in found
    ? {
        ...working,
        parts: working.parts.map((part) =>
          part.id === found.id ? withReplacedExtras(part) : part,
        ),
      }
    : {
        ...working,
        groups: working.groups.map((group) =>
          group.id === found.id ? withReplacedExtras(group) : group,
        ),
      }
}

/**
 * Attach/replace the spatial contract (A1) on one top-level group under
 * `extras.assetProfile`. Transforms and children are never touched; an
 * identical profile is a no-op. Lock semantics mirror set-metadata on
 * groups (self, descendant groups, descendant parts).
 */
function applySetAssetProfile(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-asset-profile' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const profile: AssetProfile = {
    version: 1,
    assetId: command.assetId,
    family: command.family,
    units: command.units,
    up: command.up,
    forward: command.forward,
    right: command.right,
    origin: {
      position: [...command.origin.position] as [number, number, number],
      label: command.origin.label,
    },
  }
  for (const validationIssue of validateAssetProfile(profile, commandPath)) {
    const field =
      validationIssue.path.slice(commandPath.length).split('.')[1]?.split('[')[0] ??
      'assetProfile'
    fail(
      issue(
        'invalid-asset-profile',
        validationIssue.path,
        index,
        field,
        validationIssue.message,
      ),
    )
  }

  const group = working.groups.find((candidate) => candidate.id === command.rootGroupId)
  if (group === undefined) {
    if (working.parts.some((part) => part.id === command.rootGroupId)) {
      fail(
        issue(
          'invalid-root-group',
          `${commandPath}.rootGroupId`,
          index,
          'rootGroupId',
          `"${command.rootGroupId}" is a part, not a group`,
        ),
      )
    }
    fail(
      issue(
        'unknown-group',
        `${commandPath}.rootGroupId`,
        index,
        'rootGroupId',
        `unknown group "${command.rootGroupId}"`,
      ),
    )
  }
  const found = group!
  if (found.parentGroupId !== null) {
    fail(
      issue(
        'invalid-root-group',
        `${commandPath}.rootGroupId`,
        index,
        'rootGroupId',
        `group "${found.id}" is not a top-level group`,
      ),
    )
  }

  const currentProfile = (found.extras?.assetProfile ?? null) as unknown
  if (jsonValuesEqual(currentProfile, profile)) {
    return working
  }

  const duplicate = working.groups.find(
    (candidate) =>
      candidate.id !== found.id &&
      (candidate.extras?.assetProfile as { assetId?: unknown } | undefined)
        ?.assetId === profile.assetId,
  )
  if (duplicate !== undefined) {
    fail(
      issue(
        'duplicate-id',
        `${commandPath}.assetId`,
        index,
        'assetId',
        `assetId "${profile.assetId}" is already declared by group "${duplicate.id}"`,
      ),
    )
  }

  // Lock gate (opi.5 group semantics): self, descendant groups, parts.
  if (isPartLocked(found.id, viewState)) {
    fail(
      issue(
        'part-locked',
        `${commandPath}.rootGroupId`,
        index,
        'rootGroupId',
        `group "${found.id}" is locked`,
      ),
    )
  }
  const descendantGroupIds: string[] = []
  const walk = (parentId: string): void => {
    for (const child of working.groups) {
      if (child.parentGroupId === parentId) {
        descendantGroupIds.push(child.id)
        walk(child.id)
      }
    }
  }
  walk(found.id)
  const lockedGroup = descendantGroupIds.find((id) => isPartLocked(id, viewState))
  if (lockedGroup !== undefined) {
    fail(
      issue(
        'part-locked',
        `${commandPath}.rootGroupId`,
        index,
        'rootGroupId',
        `group "${found.id}" contains locked group "${lockedGroup}"`,
      ),
    )
  }
  requireUnlocked(
    nodeLockedBlock(working, found.id, viewState),
    commandPath,
    index,
    'rootGroupId',
  )

  recordAffected(affected, 'group', found.id)
  return {
    ...working,
    groups: working.groups.map((candidate) =>
      candidate.id === found.id
        ? {
            ...candidate,
            extras: {
              ...(candidate.extras ?? {}),
              assetProfile: cloneJsonRecord(
                profile as unknown as JsonRecord,
              ),
            } as GroupRecord['extras'],
          }
        : candidate,
    ),
  }
}

/**
 * Rename one part and/or recolour every unmapped face.
 *
 * Mapped faces are returned by identity, so their base colour, UVs, slot and
 * texture bytes stay untouched. The stable part id is preserved, keeping
 * animation references valid. An identical update is a no-op.
 */
function applySetPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const partIndex = working.parts.findIndex(
    (part) => part.id === command.partId,
  )
  if (partIndex === -1) {
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        `unknown part "${command.partId}"`,
      ),
    )
  }

  const part = working.parts[partIndex]
  const requestedColor = command.baseColor

  // Recolouring unmapped faces is a paint change and respects the
  // lock; renaming alone is metadata and stays allowed, matching the
  // human editor's rename path.
  if (
    requestedColor !== undefined &&
    part.mesh.faces.some(
      (face) => face.textureId === null && !rgbaEqual(face.baseColor, requestedColor),
    )
  ) {
    requireUnlocked(
      partLockedBlock(working, part.id, viewState),
      commandPath,
      index,
      'partId',
    )
  }

  return setPartFields(working, partIndex, command.name, requestedColor, affected)
}

/**
 * Shared `set-part` core: rename and/or recolour one already-validated part
 * by index. Unmapped faces take `baseColor`; mapped faces keep their texture,
 * UVs and base colour. Lock checking stays with the caller.
 */
function setPartFields(
  working: ProjectDocument,
  partIndex: number,
  requestedName: string | undefined,
  requestedColor: Rgba | undefined,
  affected: MutableAffected,
): ProjectDocument {
  const part = working.parts[partIndex]
  const name = requestedName ?? part.name
  const changedFaceIds: string[] = []
  let faces = part.mesh.faces

  if (requestedColor !== undefined) {
    const nextFaces = part.mesh.faces.map((face) => {
      if (face.textureId !== null || rgbaEqual(face.baseColor, requestedColor)) {
        return face
      }
      changedFaceIds.push(face.id)
      return { ...face, baseColor: cloneRgba(requestedColor) }
    })
    if (changedFaceIds.length > 0) {
      faces = nextFaces
    }
  }

  const renamed = name !== part.name
  if (!renamed && changedFaceIds.length === 0) {
    return working
  }

  recordAffected(affected, 'part', part.id)
  for (const faceId of changedFaceIds) {
    recordAffected(affected, 'face', faceId)
  }

  const nextPart: PartRecord = {
    ...part,
    name,
    ...(faces === part.mesh.faces
      ? {}
      : { mesh: { ...part.mesh, faces } }),
  }

  return {
    ...working,
    parts: working.parts.map((candidate, candidateIndex) =>
      candidateIndex === partIndex ? nextPart : candidate,
    ),
  }
}

/**
 * Move one part's saved pivot while preserving its resting world pose.
 *
 * The editor's `setNodePivot` helper compensates the parent-local position so
 * geometry, rotation and scale stay unchanged. An identical pivot is a no-op.
 * A part with authored keys is rejected because the stored keys describe
 * motion around the old hinge.
 */
function applySetPivot(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-pivot' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.partId)
  if (part === undefined) {
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        `unknown part "${command.partId}"`,
      ),
    )
  }

  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  let next: ProjectDocument
  try {
    next = setNodePivot(working, command.partId, command.pivot)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('keyed')) {
      fail(
        issue(
          'keyed-target',
          `${commandPath}.partId`,
          index,
          'partId',
          message,
        ),
      )
    }
    if (message.includes('not representable')) {
      fail(
        issue(
          'pivot-not-representable',
          `${commandPath}.pivot`,
          index,
          'pivot',
          message,
        ),
      )
    }
    if (message.includes('unknown node')) {
      fail(
        issue(
          'unknown-node',
          `${commandPath}.partId`,
          index,
          'partId',
          message,
        ),
      )
    }
    fail(
      issue(
        'edit-failed',
        commandPath,
        index,
        'type',
        message || 'failed to move the part pivot',
      ),
    )
  }

  if (next === working) {
    return working
  }

  recordAffected(affected, 'part', part.id)
  return next
}

/**
 * Move one group's saved pivot while preserving its resting world pose.
 *
 * The editor's `setNodePivot` helper compensates the parent-local position
 * so the group subtree stays unchanged. An identical pivot is a no-op. A
 * group with authored keys is rejected because the stored keys describe
 * motion around the old hinge. The group lock policy applies through any
 * locked descendant part, exactly as for `transform-group`.
 */
function applySetGroupPivot(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-group-pivot' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const group = working.groups.find((candidate) => candidate.id === command.groupId)
  if (group === undefined) {
    const wrongKind = working.parts.some((part) => part.id === command.groupId)
    fail(
      issue(
        'unknown-group',
        `${commandPath}.groupId`,
        index,
        'groupId',
        wrongKind
          ? `"${command.groupId}" is a part, not a group`
          : `unknown group "${command.groupId}"`,
      ),
    )
  }

  requireUnlocked(
    nodeLockedBlock(working, group.id, viewState),
    commandPath,
    index,
    'groupId',
  )

  let next: ProjectDocument
  try {
    next = setNodePivot(working, command.groupId, command.pivot)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('keyed')) {
      fail(
        issue(
          'keyed-target',
          `${commandPath}.groupId`,
          index,
          'groupId',
          message,
        ),
      )
    }
    if (message.includes('not representable')) {
      fail(
        issue(
          'pivot-not-representable',
          `${commandPath}.pivot`,
          index,
          'pivot',
          message,
        ),
      )
    }
    if (message.includes('unknown node')) {
      fail(
        issue(
          'unknown-group',
          `${commandPath}.groupId`,
          index,
          'groupId',
          `unknown group "${command.groupId}"`,
        ),
      )
    }
    fail(
      issue(
        'edit-failed',
        commandPath,
        index,
        'type',
        message || 'failed to move the group pivot',
      ),
    )
  }

  if (next === working) {
    return working
  }

  recordAffected(affected, 'group', group.id)
  return next
}

/**
 * Report textures whose record was removed, added, re-owned or repainted.
 * Identity comparison is deliberate: helpers clone bytes only when a change
 * actually touches that page.
 */
function recordTextureChanges(
  before: ProjectDocument,
  after: ProjectDocument,
  affected: MutableAffected,
): void {
  const beforeById = new Map(
    before.textures.map((texture) => [texture.id, texture]),
  )
  const afterById = new Map(
    after.textures.map((texture) => [texture.id, texture]),
  )

  for (const texture of before.textures) {
    const next = afterById.get(texture.id)
    if (
      next === undefined ||
      next.ownerPartId !== texture.ownerPartId ||
      next.pixels !== texture.pixels
    ) {
      recordAffected(affected, 'texture', texture.id)
    }
  }

  for (const texture of after.textures) {
    if (!beforeById.has(texture.id)) {
      recordAffected(affected, 'texture', texture.id)
    }
  }
}

/** Report clips whose identity changed, including newly created clips. */
function recordClipChanges(
  before: ProjectDocument,
  after: ProjectDocument,
  affected: MutableAffected,
): void {
  const beforeById = new Map(before.clips.map((clip) => [clip.id, clip]))

  for (const clip of before.clips) {
    if (after.clips.find((candidate) => candidate.id === clip.id) !== clip) {
      recordAffected(affected, 'clip', clip.id)
    }
  }

  for (const clip of after.clips) {
    if (!beforeById.has(clip.id)) {
      recordAffected(affected, 'clip', clip.id)
    }
  }
}

/**
 * Delete one part through the shared edit policy so a session lock
 * rejects it exactly like the human editor, while texture ownership and
 * animation tracks are cleaned up by the same `deleteNode` helper.
 * Groups are rejected: this command only removes mesh parts.
 */
function applyDeletePart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'delete-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.partId)
  if (part === undefined) {
    const wrongKind = working.groups.some(
      (group) => group.id === command.partId,
    )
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        wrongKind
          ? `"${command.partId}" is a group, not a part`
          : `unknown part "${command.partId}"`,
      ),
    )
  }

  // The lock check resolves the target against the working document, so
  // earlier commands in this batch are taken into account.
  const result = deletePartWithPolicy(working, part.id, viewState)
  if (!result.ok) {
    fail(
      issue(
        'part-locked',
        `${commandPath}.partId`,
        index,
        'partId',
        result.block.message,
      ),
    )
  }
  const next = result.value

  recordAffected(affected, 'part', part.id)
  for (const face of part.mesh.faces) {
    recordAffected(affected, 'face', face.id)
  }
  recordTextureChanges(working, next, affected)
  recordClipChanges(working, next, affected)

  return next
}

/**
 * Delete one group. Identity is resolved against the working document first,
 * then a subtree request must carry the delete-group-preview pin at the batch
 * revision. The same session lock policy and document helper as the editor
 * decide the edit. Empty-only protects direct children, keys, Shared Rig
 * membership and linked instances; subtree mode removes nested nodes and
 * tracks while refusing locked descendants, Shared Rig conflicts and linked
 * dependencies. Both modes refuse the whole batch before any change.
 */
function applyDeleteGroup(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'delete-group' }>,
  index: number,
  baseRevision: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const subtree = command.subtree === true
  const group = working.groups.find((candidate) => candidate.id === command.groupId)
  if (group === undefined) {
    const wrongKind = working.parts.some(
      (part) => part.id === command.groupId,
    )
    fail(
      issue(
        'unknown-group',
        `${commandPath}.groupId`,
        index,
        'groupId',
        wrongKind
          ? `"${command.groupId}" is a part, not a group`
          : `unknown group "${command.groupId}"`,
      ),
    )
  }

  if (subtree) {
    if (command.previewRevision === undefined) {
      fail(
        issue(
          'missing-field',
          `${commandPath}.previewRevision`,
          index,
          'previewRevision',
          'subtree delete-group requires previewRevision from delete-group-preview',
        ),
      )
    }
    if (command.previewRevision > baseRevision) {
      fail(
        issue(
          'invalid-preview-revision',
          `${commandPath}.previewRevision`,
          index,
          'previewRevision',
          `previewRevision ${command.previewRevision} is ahead of baseRevision ${baseRevision}; run delete-group-preview at the current revision first`,
        ),
      )
    }
    if (command.previewRevision < baseRevision) {
      fail(
        issue(
          'stale-preview',
          `${commandPath}.previewRevision`,
          index,
          'previewRevision',
          `previewRevision ${command.previewRevision} is stale; the delete-group preview was taken at an older revision than baseRevision ${baseRevision} — re-run delete-group-preview`,
        ),
      )
    }
  }

  const inventory = deleteGroupInventory(working, group.id, subtree)

  let next: ProjectDocument
  let result: EditPolicyResult<ProjectDocument>
  try {
    result = deleteGroupWithPolicy(working, group.id, viewState, { subtree })
  } catch (error) {
    if (error instanceof DeleteEmptyGroupError) {
      fail(
        issue(
          error.code,
          `${commandPath}.groupId`,
          index,
          'groupId',
          error.message,
        ),
      )
    }
    throw error
  }

  if (!result.ok) {
    fail(
      issue(
        'part-locked',
        `${commandPath}.groupId`,
        index,
        'groupId',
        result.block.message,
      ),
    )
  }
  next = result.value

  for (const removedGroupId of inventory.groupIds) {
    recordAffected(affected, 'group', removedGroupId)
  }
  if (group.parentGroupId !== null) {
    recordAffected(affected, 'group', group.parentGroupId)
  }
  for (const removedPartId of inventory.partIds) {
    recordAffected(affected, 'part', removedPartId)
    const part = working.parts.find(
      (candidate) => candidate.id === removedPartId,
    )
    if (part !== undefined) {
      for (const face of part.mesh.faces) {
        recordAffected(affected, 'face', face.id)
      }
    }
  }
  recordTextureChanges(working, next, affected)
  recordClipChanges(working, next, affected)

  return next
}

/**
 * Duplicate or mirror one part with fresh ids and an independent paint
 * region. The source part, its pixels and its tracks are untouched, and the
 * copy starts without animation tracks. Allocation or copy failures surface as
 * structured issues, so the planner never commits a partial batch.
 */
function applyDuplicatePart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'duplicate-part' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.partId)
  if (part === undefined) {
    const wrongKind = working.groups.some(
      (group) => group.id === command.partId,
    )
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        wrongKind
          ? `"${command.partId}" is a group, not a part`
          : `unknown part "${command.partId}"`,
      ),
    )
  }

  const takenNodeIds = new Set<string>([
    ...working.parts.map((candidate) => candidate.id),
    ...working.groups.map((group) => group.id),
  ])
  if (takenNodeIds.has(command.newPartId)) {
    fail(
      issue(
        'duplicate-id',
        `${commandPath}.newPartId`,
        index,
        'newPartId',
        `id "${command.newPartId}" is already used by another node`,
      ),
    )
  }

  const options = {
    id: command.newPartId,
    ...(command.name === undefined ? {} : { name: command.name }),
  }

  let result: ReturnType<typeof duplicatePart>
  try {
    result =
      command.mirrorAxis === undefined
        ? duplicatePart(working, part.id, options)
        : mirrorPart(working, part.id, command.mirrorAxis, options)
  } catch (error) {
    if (error instanceof PaintAllocationError) {
      fail(
        issue(
          'paint-allocation-failed',
          `${commandPath}.newPartId`,
          index,
          'newPartId',
          `could not allocate a paint region for the copy "${command.newPartId}"`,
        ),
      )
    }

    const message = error instanceof Error ? error.message : ''
    if (message.includes('already exists')) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.newPartId`,
          index,
          'newPartId',
          message,
        ),
      )
    }
    if (message.includes('unknown node')) {
      fail(
        issue(
          'unknown-part',
          `${commandPath}.partId`,
          index,
          'partId',
          message,
        ),
      )
    }
    fail(
      issue(
        'copy-failed',
        `${commandPath}.newPartId`,
        index,
        'newPartId',
        message || 'failed to duplicate the part',
      ),
    )
  }

  const copy = result.document.parts.find(
    (candidate) => candidate.id === result.partId,
  )
  if (copy === undefined) {
    fail(
      issue(
        'copy-failed',
        `${commandPath}.newPartId`,
        index,
        'newPartId',
        'the copy was not added to the document',
      ),
    )
  }

  recordAffected(affected, 'part', result.partId)
  for (const face of copy.mesh.faces) {
    recordAffected(affected, 'face', face.id)
  }
  recordTextureChanges(working, result.document, affected)
  recordClipChanges(working, result.document, affected)

  return result.document
}

/**
 * Expand one part into a bounded row of independent copies along a
 * parent-local offset. Copies follow `duplicate-part` semantics exactly
 * (fresh part/vertex/face/texture ids, independent atlas regions, no
 * animation tracks, source parent/rotation/scale/pivot) at
 * `source position + step * offset`, named `${source name} ${step}` with
 * deterministic ids `${idPrefix}-${step}`.
 *
 * Everything is preflighted against the working document before the
 * first copy is created: source existence (sequential semantics — a
 * source deleted earlier in the batch is unknown, one created earlier
 * counts), locks on the source and its ancestor groups, generated-id
 * collisions, finite stepped positions, and the shared expansion
 * budgets (faces per command, plus generated parts/faces/work summed
 * with earlier commands in the batch). Any failure throws before a
 * copy exists in the candidate, and the candidate itself is discarded
 * whole, so the committed document, revision and undo history are
 * untouched.
 */
function applyLinearArray(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'linear-array' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.partId)
  if (part === undefined) {
    const wrongKind = working.groups.some(
      (group) => group.id === command.partId,
    )
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        wrongKind
          ? `"${command.partId}" is a group, not a part`
          : `unknown part "${command.partId}"`,
      ),
    )
  }

  // Unlike duplicate-part (which deliberately reads locked geometry into
  // fresh ids), expansion is gated on the source chain: a locked source
  // or a locked ancestor group rejects the command. Lock entries are
  // keyed by part id in the session view state; the ancestor walk also
  // honours a host that records a group id as locked.
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )
  const ancestorSeen = new Set<string>()
  let ancestorId = part.parentGroupId
  while (ancestorId !== null && !ancestorSeen.has(ancestorId)) {
    ancestorSeen.add(ancestorId)
    if (viewState.lockedPartIds.has(ancestorId)) {
      fail(
        issue(
          'part-locked',
          `${commandPath}.partId`,
          index,
          'partId',
          `ancestor group "${ancestorId}" is locked`,
        ),
      )
    }
    ancestorId =
      working.groups.find((group) => group.id === ancestorId)
        ?.parentGroupId ?? null
  }

  const includeSource = command.includeSource !== false
  const steps: number[] = []
  for (
    let step = 1;
    step <= (includeSource ? command.count - 1 : command.count);
    step += 1
  ) {
    steps.push(step)
  }

  const generatedIds = steps.map((step) => `${command.idPrefix}-${step}`)
  const takenNodeIds = new Set<string>([
    ...working.parts.map((candidate) => candidate.id),
    ...working.groups.map((group) => group.id),
  ])
  for (const generatedId of generatedIds) {
    if (takenNodeIds.has(generatedId)) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `id "${generatedId}" is already used by another node`,
        ),
      )
    }
    takenNodeIds.add(generatedId)
  }

  const positions = new Map<number, Vec3>()
  for (const step of steps) {
    const position = {
      x: part.position.x + step * command.offset.x,
      y: part.position.y + step * command.offset.y,
      z: part.position.z + step * command.offset.z,
    }
    if (
      !Number.isFinite(position.x) ||
      !Number.isFinite(position.y) ||
      !Number.isFinite(position.z)
    ) {
      fail(
        issue(
          'invalid-transform',
          `${commandPath}.offset`,
          index,
          'offset',
          `stepped position for step ${step} is not finite`,
        ),
      )
    }
    positions.set(step, position)
  }

  const budgetFail = (message: string): never =>
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.count`,
        index,
        'count',
        message,
      ),
    )
  const copies = steps.length
  if (copies > 0) {
    const generatedFaces = copies * part.mesh.faces.length
    const generatedVertices = copies * part.mesh.vertices.length
    const generatedWork = copies + generatedFaces + generatedVertices
    if (generatedFaces > MAX_EXPANSION_FACES_PER_COMMAND) {
      budgetFail(
        `linear-array would generate ${generatedFaces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`,
      )
    }
    const cumulativeParts = affected.expansion.generatedParts + copies
    if (cumulativeParts > MAX_GENERATED_PARTS_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`,
      )
    }
    const cumulativeFaces = affected.expansion.generatedFaces + generatedFaces
    if (cumulativeFaces > MAX_GENERATED_FACES_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
      )
    }
    const cumulativeWork =
      affected.expansion.generatedParts +
      affected.expansion.generatedFaces +
      affected.expansion.generatedVertices +
      generatedWork
    if (cumulativeWork > MAX_EXPANSION_WORK_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
      )
    }
  }

  const initialWorking = working
  for (const step of steps) {
    const generatedId = `${command.idPrefix}-${step}`
    let result: ReturnType<typeof duplicatePart>
    try {
      result = duplicatePart(working, part.id, {
        id: generatedId,
        name: `${part.name} ${step}`,
      })
    } catch (error) {
      if (error instanceof PaintAllocationError) {
        fail(
          issue(
            'paint-allocation-failed',
            `${commandPath}.idPrefix`,
            index,
            'idPrefix',
            `could not allocate a paint region for the copy "${generatedId}"`,
          ),
        )
      }
      const message = error instanceof Error ? error.message : ''
      if (message.includes('already exists')) {
        fail(
          issue(
            'duplicate-id',
            `${commandPath}.idPrefix`,
            index,
            'idPrefix',
            message,
          ),
        )
      }
      fail(
        issue(
          'copy-failed',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          message || 'failed to copy the part for the linear array',
        ),
      )
    }

    const position = positions.get(step)!
    working = {
      ...result.document,
      parts: result.document.parts.map((candidate) =>
        candidate.id === generatedId
          ? { ...candidate, position }
          : candidate,
      ),
    }

    const copy = result.document.parts.find(
      (candidate) => candidate.id === generatedId,
    )!
    recordAffected(affected, 'part', generatedId)
    for (const face of copy.mesh.faces) {
      recordAffected(affected, 'face', face.id)
    }
  }

  recordTextureChanges(initialWorking, working, affected)
  recordClipChanges(initialWorking, working, affected)
  return working
}

/**
 * Expand one part into a bounded circular arrangement of independent
 * copies around a parent-local axis through an explicit pivot. Copies
 * follow `duplicate-part` semantics exactly (fresh ids, independent
 * atlas regions, no animation tracks, source parent/scale/pivot), are
 * named `${source name} ${step}` with deterministic ids
 * `${idPrefix}-${step}`, and sit at
 * `pivot + axisRotation(phase + step*stepAngle) * (source - pivot)`.
 *
 * Endpoint rule: the divisor is the total step count (`count` with the
 * source included, `count + 1` without it, since the uncounted source
 * slot still occupies the circle). A complete circle
 * (|sweep| = 360) divides by total steps, so the last copy stops one
 * step short of the seam and never duplicates the first position; a
 * partial arc divides by total steps - 1, so both endpoints are
 * inclusive. The included source is never moved, not even by phase.
 * A source at the pivot stacks copies at the pivot; alignment still
 * rotates them.
 *
 * Everything is preflighted against the working document before the
 * first copy is created — source existence (sequential semantics),
 * locks, generated-id collisions, finite computed positions/rotations,
 * and the shared expansion budgets — exactly as `applyLinearArray`;
 * any failure discards the candidate whole.
 */
function applyRadialArray(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'radial-array' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.partId)
  if (part === undefined) {
    const wrongKind = working.groups.some(
      (group) => group.id === command.partId,
    )
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        wrongKind
          ? `"${command.partId}" is a group, not a part`
          : `unknown part "${command.partId}"`,
      ),
    )
  }

  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )
  const ancestorSeen = new Set<string>()
  let ancestorId = part.parentGroupId
  while (ancestorId !== null && !ancestorSeen.has(ancestorId)) {
    ancestorSeen.add(ancestorId)
    if (viewState.lockedPartIds.has(ancestorId)) {
      fail(
        issue(
          'part-locked',
          `${commandPath}.partId`,
          index,
          'partId',
          `ancestor group "${ancestorId}" is locked`,
        ),
      )
    }
    ancestorId =
      working.groups.find((group) => group.id === ancestorId)
        ?.parentGroupId ?? null
  }

  const includeSource = command.includeSource !== false
  const alignRotation = command.alignRotation !== false
  const phaseDegrees = command.phaseDegrees ?? 0
  const steps: number[] = []
  for (
    let step = 1;
    step <= (includeSource ? command.count - 1 : command.count);
    step += 1
  ) {
    steps.push(step)
  }

  const generatedIds = steps.map((step) => `${command.idPrefix}-${step}`)
  const takenNodeIds = new Set<string>([
    ...working.parts.map((candidate) => candidate.id),
    ...working.groups.map((group) => group.id),
  ])
  for (const generatedId of generatedIds) {
    if (takenNodeIds.has(generatedId)) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `id "${generatedId}" is already used by another node`,
        ),
      )
    }
    takenNodeIds.add(generatedId)
  }

  const totalSteps = includeSource ? command.count : command.count + 1
  const completeCircle = Math.abs(command.sweepDegrees) === 360
  const divisor = completeCircle ? totalSteps : totalSteps - 1
  const stepAngleDegrees = divisor > 0 ? command.sweepDegrees / divisor : 0
  const axisVector =
    command.axis === 'x'
      ? new THREE.Vector3(1, 0, 0)
      : command.axis === 'y'
        ? new THREE.Vector3(0, 1, 0)
        : new THREE.Vector3(0, 0, 1)
  const relative = new THREE.Vector3(
    part.position.x - command.pivot.x,
    part.position.y - command.pivot.y,
    part.position.z - command.pivot.z,
  )
  const sourceQuaternion = new THREE.Quaternion(
    part.rotation.x,
    part.rotation.y,
    part.rotation.z,
    part.rotation.w,
  )

  const placements = new Map<
    number,
    { position: Vec3; rotation: Quaternion }
  >()
  for (const step of steps) {
    const angleDegrees = phaseDegrees + step * stepAngleDegrees
    const angleRadians = (angleDegrees * Math.PI) / 180
    const axisRotation = new THREE.Quaternion().setFromAxisAngle(
      axisVector,
      angleRadians,
    )
    const rotated = relative.clone().applyQuaternion(axisRotation)
    const position = {
      x: command.pivot.x + rotated.x,
      y: command.pivot.y + rotated.y,
      z: command.pivot.z + rotated.z,
    }
    const composed = axisRotation.multiply(sourceQuaternion)
    const rotation = alignRotation
      ? normalizeQuaternion({
          x: composed.x,
          y: composed.y,
          z: composed.z,
          w: composed.w,
        })
      : cloneQuaternion(part.rotation)
    if (
      !Number.isFinite(angleRadians) ||
      !Number.isFinite(position.x) ||
      !Number.isFinite(position.y) ||
      !Number.isFinite(position.z) ||
      !Number.isFinite(rotation.x) ||
      !Number.isFinite(rotation.y) ||
      !Number.isFinite(rotation.z) ||
      !Number.isFinite(rotation.w)
    ) {
      fail(
        issue(
          'invalid-transform',
          `${commandPath}.pivot`,
          index,
          'pivot',
          `computed transform for step ${step} is not finite`,
        ),
      )
    }
    placements.set(step, { position, rotation })
  }

  const budgetFail = (message: string): never =>
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.count`,
        index,
        'count',
        message,
      ),
    )
  const copies = steps.length
  if (copies > 0) {
    const generatedFaces = copies * part.mesh.faces.length
    const generatedVertices = copies * part.mesh.vertices.length
    const generatedWork = copies + generatedFaces + generatedVertices
    if (generatedFaces > MAX_EXPANSION_FACES_PER_COMMAND) {
      budgetFail(
        `radial-array would generate ${generatedFaces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`,
      )
    }
    const cumulativeParts = affected.expansion.generatedParts + copies
    if (cumulativeParts > MAX_GENERATED_PARTS_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`,
      )
    }
    const cumulativeFaces = affected.expansion.generatedFaces + generatedFaces
    if (cumulativeFaces > MAX_GENERATED_FACES_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
      )
    }
    const cumulativeWork =
      affected.expansion.generatedParts +
      affected.expansion.generatedFaces +
      affected.expansion.generatedVertices +
      generatedWork
    if (cumulativeWork > MAX_EXPANSION_WORK_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
      )
    }
  }

  const initialWorking = working
  for (const step of steps) {
    const generatedId = `${command.idPrefix}-${step}`
    let result: ReturnType<typeof duplicatePart>
    try {
      result = duplicatePart(working, part.id, {
        id: generatedId,
        name: `${part.name} ${step}`,
      })
    } catch (error) {
      if (error instanceof PaintAllocationError) {
        fail(
          issue(
            'paint-allocation-failed',
            `${commandPath}.idPrefix`,
            index,
            'idPrefix',
            `could not allocate a paint region for the copy "${generatedId}"`,
          ),
        )
      }
      const message = error instanceof Error ? error.message : ''
      if (message.includes('already exists')) {
        fail(
          issue(
            'duplicate-id',
            `${commandPath}.idPrefix`,
            index,
            'idPrefix',
            message,
          ),
        )
      }
      fail(
        issue(
          'copy-failed',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          message || 'failed to copy the part for the radial array',
        ),
      )
    }

    const placement = placements.get(step)!
    working = {
      ...result.document,
      parts: result.document.parts.map((candidate) =>
        candidate.id === generatedId
          ? { ...candidate, position: placement.position, rotation: placement.rotation }
          : candidate,
      ),
    }

    const copy = result.document.parts.find(
      (candidate) => candidate.id === generatedId,
    )!
    recordAffected(affected, 'part', generatedId)
    for (const face of copy.mesh.faces) {
      recordAffected(affected, 'face', face.id)
    }
  }

  recordTextureChanges(initialWorking, working, affected)
  recordClipChanges(initialWorking, working, affected)
  return working
}

/**
 * Deterministic unsigned-32 stream for `scatter-parts`: mulberry32.
 * Integer ops only (Math.imul and >>>), so the stream is identical across
 * runs, engines and platforms; Math.random is never used. Each call
 * advances the state by 0x6D2B79F5 and mixes it exactly as the canonical
 * mulberry32 generator does.
 */
function createScatterUint32Stream(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return (t ^ (t >>> 14)) >>> 0
  }
}

/**
 * Expand one part into `count` independent seeded-scatter copies inside
 * parent-local bounds. Copies-only: the source is untouched and uncounted
 * (no `includeSource`, unlike the arrays). Copies follow `duplicate-part`
 * semantics exactly (fresh ids, independent atlas regions, no animation
 * tracks, source parent and pivot), are named `${source name} ${k}` with
 * deterministic ids `${idPrefix}-${k}` for k = 1..count.
 *
 * Sampling is a pure function of the command: a mulberry32 stream (see
 * {@link createScatterUint32Stream}) seeded by `seed`. Each unit sample
 * is nextUint32()/4294967295 in [0, 1], mapped inclusively into its
 * range (`min + u * (max - min)`) and clamped, so both ends are
 * reachable and rounding can never escape the range. Per attempt the
 * stream draws position x, y, z; an origin inside any exclusion
 * (boundary inclusive) is discarded after exactly those three draws and
 * resampled. An accepted attempt then draws the rotation axis triple
 * (components 2u-1, discarded and redrawn while the squared norm is
 * below 1e-12, then normalized), the angle, and the scale scalar — in
 * that order, always, even for omitted or degenerate ranges. Rotation
 * is axisRotation(angle) * sourceRotation normalized (the radial
 * premultiply convention); omitted rotationDegrees defaults to the full
 * 0..360 turn and omitted scaleRange to the scalar 1. Scale is the
 * sampled scalar times the source scale. Overlaps are not checked.
 *
 * Everything is preflighted against the working document before the
 * first copy is created — source existence (sequential semantics),
 * locks, generated-id collisions, ALL placements (bounded at 100
 * attempts per copy and 4096 per command; exhaustion is
 * `scatter-placement-failed` on `count`) and the shared expansion
 * budgets — exactly as `applyRadialArray`; any failure discards the
 * candidate whole.
 */
function applyScatterParts(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'scatter-parts' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.partId)
  if (part === undefined) {
    const wrongKind = working.groups.some(
      (group) => group.id === command.partId,
    )
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        wrongKind
          ? `"${command.partId}" is a group, not a part`
          : `unknown part "${command.partId}"`,
      ),
    )
  }

  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )
  const ancestorSeen = new Set<string>()
  let ancestorId = part.parentGroupId
  while (ancestorId !== null && !ancestorSeen.has(ancestorId)) {
    ancestorSeen.add(ancestorId)
    if (viewState.lockedPartIds.has(ancestorId)) {
      fail(
        issue(
          'part-locked',
          `${commandPath}.partId`,
          index,
          'partId',
          `ancestor group "${ancestorId}" is locked`,
        ),
      )
    }
    ancestorId =
      working.groups.find((group) => group.id === ancestorId)
        ?.parentGroupId ?? null
  }

  const steps: number[] = []
  for (let step = 1; step <= command.count; step += 1) {
    steps.push(step)
  }

  const generatedIds = steps.map((step) => `${command.idPrefix}-${step}`)
  const takenNodeIds = new Set<string>([
    ...working.parts.map((candidate) => candidate.id),
    ...working.groups.map((group) => group.id),
  ])
  for (const generatedId of generatedIds) {
    if (takenNodeIds.has(generatedId)) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `id "${generatedId}" is already used by another node`,
        ),
      )
    }
    takenNodeIds.add(generatedId)
  }

  const rotationRange = command.rotationDegrees ?? {
    min: 0,
    max: MAX_SCATTER_ROTATION_DEGREES,
  }
  const scaleRange = command.scaleRange ?? { min: 1, max: 1 }
  const exclusions = command.exclusions ?? []
  const sourceQuaternion = new THREE.Quaternion(
    part.rotation.x,
    part.rotation.y,
    part.rotation.z,
    part.rotation.w,
  )

  const transformFail = (field: string, message: string): never =>
    fail(
      issue(
        'invalid-transform',
        `${commandPath}.${field}`,
        index,
        field,
        message,
      ),
    )

  const nextUint32 = createScatterUint32Stream(command.seed)
  const nextUnit = (): number => nextUint32() / MAX_SCATTER_SEED
  const sampleRange = (min: number, max: number): number =>
    Math.min(max, Math.max(min, min + nextUnit() * (max - min)))

  const placements = new Map<
    number,
    { position: Vec3; rotation: Quaternion; scale: Vec3 }
  >()
  let totalAttempts = 0
  for (const step of steps) {
    let placed = false
    for (
      let attempt = 0;
      attempt < MAX_SCATTER_ATTEMPTS_PER_COPY;
      attempt += 1
    ) {
      if (totalAttempts >= MAX_SCATTER_ATTEMPTS_PER_COMMAND) {
        fail(
          issue(
            'scatter-placement-failed',
            `${commandPath}.count`,
            index,
            'count',
            `scatter-parts ran out of placement attempts (${MAX_SCATTER_ATTEMPTS_PER_COMMAND} attempts per command) before placing copy ${step}; the bounds may be too small or the exclusions may cover too much of it`,
          ),
        )
      }
      totalAttempts += 1

      const position = {
        x: sampleRange(command.bounds.min.x, command.bounds.max.x),
        y: sampleRange(command.bounds.min.y, command.bounds.max.y),
        z: sampleRange(command.bounds.min.z, command.bounds.max.z),
      }
      if (
        !Number.isFinite(position.x) ||
        !Number.isFinite(position.y) ||
        !Number.isFinite(position.z)
      ) {
        transformFail(
          'bounds',
          `sampled position for copy ${step} is not finite`,
        )
      }

      const insideExclusion = exclusions.some(
        (box) =>
          position.x >= box.min.x &&
          position.x <= box.max.x &&
          position.y >= box.min.y &&
          position.y <= box.max.y &&
          position.z >= box.min.z &&
          position.z <= box.max.z,
      )
      if (insideExclusion) {
        continue
      }

      let axisX = 0
      let axisY = 0
      let axisZ = 0
      let axisNormSq = 0
      do {
        axisX = 2 * nextUnit() - 1
        axisY = 2 * nextUnit() - 1
        axisZ = 2 * nextUnit() - 1
        axisNormSq = axisX * axisX + axisY * axisY + axisZ * axisZ
      } while (axisNormSq < 1e-12)
      const axisNorm = Math.sqrt(axisNormSq)
      axisX /= axisNorm
      axisY /= axisNorm
      axisZ /= axisNorm

      const angleDegrees = sampleRange(rotationRange.min, rotationRange.max)
      const scaleScalar = sampleRange(scaleRange.min, scaleRange.max)

      const axisRotation = new THREE.Quaternion().setFromAxisAngle(
        new THREE.Vector3(axisX, axisY, axisZ),
        (angleDegrees * Math.PI) / 180,
      )
      const composed = axisRotation.multiply(sourceQuaternion)
      if (
        !Number.isFinite(composed.x) ||
        !Number.isFinite(composed.y) ||
        !Number.isFinite(composed.z) ||
        !Number.isFinite(composed.w)
      ) {
        transformFail(
          'rotationDegrees',
          `computed rotation for copy ${step} is not finite`,
        )
      }
      const rotation = normalizeQuaternion({
        x: composed.x,
        y: composed.y,
        z: composed.z,
        w: composed.w,
      })
      if (
        !Number.isFinite(rotation.x) ||
        !Number.isFinite(rotation.y) ||
        !Number.isFinite(rotation.z) ||
        !Number.isFinite(rotation.w)
      ) {
        transformFail(
          'rotationDegrees',
          `computed rotation for copy ${step} is not finite`,
        )
      }

      const scale = {
        x: part.scale.x * scaleScalar,
        y: part.scale.y * scaleScalar,
        z: part.scale.z * scaleScalar,
      }
      if (
        !Number.isFinite(scale.x) ||
        !Number.isFinite(scale.y) ||
        !Number.isFinite(scale.z)
      ) {
        transformFail(
          'scaleRange',
          `computed scale for copy ${step} is not finite`,
        )
      }

      placements.set(step, { position, rotation, scale })
      placed = true
      break
    }
    if (!placed) {
      fail(
        issue(
          'scatter-placement-failed',
          `${commandPath}.count`,
          index,
          'count',
          `scatter-parts could not place copy ${step} within ${MAX_SCATTER_ATTEMPTS_PER_COPY} attempts per copy (${totalAttempts} attempts used); the bounds may be too small or the exclusions may cover too much of it`,
        ),
      )
    }
  }

  const budgetFail = (message: string): never =>
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.count`,
        index,
        'count',
        message,
      ),
    )
  const copies = steps.length
  if (copies > 0) {
    const generatedFaces = copies * part.mesh.faces.length
    const generatedVertices = copies * part.mesh.vertices.length
    const generatedWork = copies + generatedFaces + generatedVertices
    if (generatedFaces > MAX_EXPANSION_FACES_PER_COMMAND) {
      budgetFail(
        `scatter-parts would generate ${generatedFaces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`,
      )
    }
    const cumulativeParts = affected.expansion.generatedParts + copies
    if (cumulativeParts > MAX_GENERATED_PARTS_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`,
      )
    }
    const cumulativeFaces = affected.expansion.generatedFaces + generatedFaces
    if (cumulativeFaces > MAX_GENERATED_FACES_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
      )
    }
    const cumulativeWork =
      affected.expansion.generatedParts +
      affected.expansion.generatedFaces +
      affected.expansion.generatedVertices +
      generatedWork
    if (cumulativeWork > MAX_EXPANSION_WORK_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
      )
    }
  }

  const initialWorking = working
  for (const step of steps) {
    const generatedId = `${command.idPrefix}-${step}`
    let result: ReturnType<typeof duplicatePart>
    try {
      result = duplicatePart(working, part.id, {
        id: generatedId,
        name: `${part.name} ${step}`,
      })
    } catch (error) {
      if (error instanceof PaintAllocationError) {
        fail(
          issue(
            'paint-allocation-failed',
            `${commandPath}.idPrefix`,
            index,
            'idPrefix',
            `could not allocate a paint region for the copy "${generatedId}"`,
          ),
        )
      }
      const message = error instanceof Error ? error.message : ''
      if (message.includes('already exists')) {
        fail(
          issue(
            'duplicate-id',
            `${commandPath}.idPrefix`,
            index,
            'idPrefix',
            message,
          ),
        )
      }
      fail(
        issue(
          'copy-failed',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          message || 'failed to copy the part for the scatter',
        ),
      )
    }

    const placement = placements.get(step)!
    working = {
      ...result.document,
      parts: result.document.parts.map((candidate) =>
        candidate.id === generatedId
          ? {
              ...candidate,
              position: placement.position,
              rotation: placement.rotation,
              scale: placement.scale,
            }
          : candidate,
      ),
    }

    const copy = result.document.parts.find(
      (candidate) => candidate.id === generatedId,
    )!
    recordAffected(affected, 'part', generatedId)
    for (const face of copy.mesh.faces) {
      recordAffected(affected, 'face', face.id)
    }
  }

  recordTextureChanges(initialWorking, working, affected)
  recordClipChanges(initialWorking, working, affected)
  return working
}

/**
 * Mirror one group subtree across the named axis plane through the origin of
 * the source root group's parent space, as an editable mirrored hierarchy
 * parented under that same parent (see `mirrorGroup` in `../editor/copyPart`
 * for the reflection derivation: every node local is conjugated by the
 * reflection, so origins and vertices land on their reflections in
 * root-parent space at any nesting depth, rotation or non-uniform scale).
 * Descendant ids remap as `${idPrefix}-${sourceId}`; the mirrored root takes
 * the optional `name`, every other mirrored node `${source name} mirror`.
 * An empty group mirrors to one empty mirrored group.
 *
 * Everything is preflighted against the working document before the first
 * record is created: source existence and kind (sequential semantics), locks
 * (any subtree node or a locked ancestor of the source root), authored keys
 * anywhere in the subtree, Shared Rig controls in the subtree, finite node
 * transforms and non-zero part scales, deterministic generated-id length and
 * collisions, and the shared expansion budgets summed over the whole subtree
 * — exactly as `applyLinearArray`/`applyRadialArray`. Any failure throws
 * before a copy exists in the candidate, and the candidate is discarded
 * whole, so the committed document, revision and undo history are untouched.
 * Keyed and rig-member subtrees are rejected outright: keys and Shared Rig
 * membership are never copied, dropped or partially mirrored.
 */
function applyMirrorGroup(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'mirror-group' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const root = working.groups.find((candidate) => candidate.id === command.groupId)
  if (root === undefined) {
    const wrongKind = working.parts.some((part) => part.id === command.groupId)
    fail(
      issue(
        'unknown-group',
        `${commandPath}.groupId`,
        index,
        'groupId',
        wrongKind
          ? `"${command.groupId}" is a part, not a group`
          : `unknown group "${command.groupId}"`,
      ),
    )
  }

  const subtree = collectGroupSubtree(working, root.id)
  const lockedFail = (message: string): never =>
    fail(issue('part-locked', `${commandPath}.groupId`, index, 'groupId', message))

  // Locks: unlike duplicate-part (which deliberately reads locked geometry
  // into fresh ids), expansion is gated on the whole source chain — a locked
  // ancestor of the root, the root or any descendant group, or any locked
  // descendant part rejects the command. Lock entries are keyed by node id
  // in the session view state; the ancestor walk also honours a host that
  // records a group id as locked, exactly as the array commands do.
  const ancestorSeen = new Set<string>([root.id])
  let ancestorId = root.parentGroupId
  while (ancestorId !== null && !ancestorSeen.has(ancestorId)) {
    ancestorSeen.add(ancestorId)
    if (viewState.lockedPartIds.has(ancestorId)) {
      lockedFail(`ancestor group "${ancestorId}" is locked`)
    }
    ancestorId =
      working.groups.find((group) => group.id === ancestorId)?.parentGroupId ??
      null
  }
  for (const group of subtree.groups) {
    if (viewState.lockedPartIds.has(group.id)) {
      lockedFail(`group "${group.id}" is locked`)
    }
  }
  for (const part of subtree.parts) {
    if (viewState.lockedPartIds.has(part.id)) {
      lockedFail(`part "${part.id}" is locked`)
    }
  }

  // Authored keys: a keyed part or group anywhere in the subtree rejects —
  // mirrored animation is unsupported and must never silently drop keys.
  const subtreeNodeIds = new Set<string>([
    ...subtree.groups.map((group) => group.id),
    ...subtree.parts.map((part) => part.id),
  ])
  const subtreePartIds = new Set(subtree.parts.map((part) => part.id))
  for (const clip of working.clips) {
    for (const track of clip.tracks) {
      if (track.keys.length > 0 && subtreeNodeIds.has(track.nodeId)) {
        const kind = subtreePartIds.has(track.nodeId) ? 'part' : 'group'
        fail(
          issue(
            'keyed-subtree',
            `${commandPath}.groupId`,
            index,
            'groupId',
            `${kind} "${track.nodeId}" has authored keys in clip "${clip.id}"; mirror-group does not copy animation`,
          ),
        )
      }
    }
  }

  // Shared Rig: a recorded control anywhere in the subtree rejects — the
  // mirrored hierarchy would otherwise sit outside the declared binding
  // layout while looking like a copy of it.
  const rig = working.sharedRig
  if (rig !== undefined) {
    const controlByGroupId = new Map(
      rig.controls.map((control) => [control.groupId, control] as const),
    )
    for (const group of subtree.groups) {
      const control = controlByGroupId.get(group.id)
      if (control !== undefined) {
        fail(
          issue(
            'mirror-group-rig-member',
            `${commandPath}.groupId`,
            index,
            'groupId',
            `group "${group.id}" is a Shared Rig control ("${control.bindingName}") of "${rig.exportNamespace}"; mirror-group does not copy Shared Rig membership`,
          ),
        )
      }
    }
  }

  // Finite transforms and mirrorable part scales, for every subtree node.
  for (const node of [...subtree.groups, ...subtree.parts]) {
    const components = [
      node.position.x, node.position.y, node.position.z,
      node.pivot.x, node.pivot.y, node.pivot.z,
      node.scale.x, node.scale.y, node.scale.z,
      node.rotation.x, node.rotation.y, node.rotation.z, node.rotation.w,
    ]
    if (components.some((value) => !Number.isFinite(value))) {
      fail(
        issue(
          'invalid-transform',
          `${commandPath}.groupId`,
          index,
          'groupId',
          `node "${node.id}" has a non-finite transform component`,
        ),
      )
    }
  }
  for (const part of subtree.parts) {
    if (part.scale.x === 0 || part.scale.y === 0 || part.scale.z === 0) {
      fail(
        issue(
          'invalid-transform',
          `${commandPath}.groupId`,
          index,
          'groupId',
          `part "${part.id}" scale must be non-zero to mirror`,
        ),
      )
    }
  }

  const idBySourceId = new Map<string, string>()
  const takenNodeIds = new Set<string>([
    ...working.parts.map((candidate) => candidate.id),
    ...working.groups.map((group) => group.id),
  ])
  for (const node of [...subtree.groups, ...subtree.parts]) {
    const generatedId = `${command.idPrefix}-${node.id}`
    if (generatedId.length > MAX_STABLE_ID_LENGTH) {
      fail(
        issue(
          'invalid-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `generated id "${generatedId}" would exceed ${MAX_STABLE_ID_LENGTH} characters`,
        ),
      )
    }
    if (takenNodeIds.has(generatedId)) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `id "${generatedId}" is already used by another node`,
        ),
      )
    }
    takenNodeIds.add(generatedId)
    idBySourceId.set(node.id, generatedId)
  }

  const budgetFail = (message: string): never =>
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.groupId`,
        index,
        'groupId',
        message,
      ),
    )
  const generatedParts = subtree.parts.length
  if (generatedParts > 0) {
    const generatedFaces = subtree.parts.reduce(
      (sum, part) => sum + part.mesh.faces.length,
      0,
    )
    const generatedVertices = subtree.parts.reduce(
      (sum, part) => sum + part.mesh.vertices.length,
      0,
    )
    const generatedWork = generatedParts + generatedFaces + generatedVertices
    if (generatedFaces > MAX_EXPANSION_FACES_PER_COMMAND) {
      budgetFail(
        `mirror-group would generate ${generatedFaces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`,
      )
    }
    const cumulativeParts = affected.expansion.generatedParts + generatedParts
    if (cumulativeParts > MAX_GENERATED_PARTS_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`,
      )
    }
    const cumulativeFaces = affected.expansion.generatedFaces + generatedFaces
    if (cumulativeFaces > MAX_GENERATED_FACES_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
      )
    }
    const cumulativeWork =
      affected.expansion.generatedParts +
      affected.expansion.generatedFaces +
      affected.expansion.generatedVertices +
      generatedWork
    if (cumulativeWork > MAX_EXPANSION_WORK_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
      )
    }
  }

  const nameBySourceId = new Map<string, string>()
  for (const node of [...subtree.groups, ...subtree.parts]) {
    nameBySourceId.set(
      node.id,
      node.id === root.id && command.name !== undefined
        ? command.name
        : `${node.name} mirror`,
    )
  }

  const initialWorking = working
  let result: ReturnType<typeof mirrorGroup>
  try {
    result = mirrorGroup(working, root.id, command.axis, {
      idBySourceId,
      nameBySourceId,
    })
  } catch (error) {
    if (error instanceof PaintAllocationError) {
      fail(
        issue(
          'paint-allocation-failed',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `could not allocate a paint region for a mirrored part of group "${command.groupId}"`,
        ),
      )
    }
    const message = error instanceof Error ? error.message : ''
    if (message.includes('already exists') || message.includes('duplicate generated id')) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          message,
        ),
      )
    }
    if (message.includes('unknown group') || message.includes('is a part')) {
      fail(
        issue(
          'unknown-group',
          `${commandPath}.groupId`,
          index,
          'groupId',
          message,
        ),
      )
    }
    fail(
      issue(
        'copy-failed',
        `${commandPath}.groupId`,
        index,
        'groupId',
        message || 'failed to mirror the group',
      ),
    )
  }

  for (const mirroredGroupId of result.groupIdBySourceId.values()) {
    recordAffected(affected, 'group', mirroredGroupId)
  }
  for (const mirroredPartId of result.partIdBySourceId.values()) {
    recordAffected(affected, 'part', mirroredPartId)
    const copy = result.document.parts.find(
      (candidate) => candidate.id === mirroredPartId,
    )
    if (copy !== undefined) {
      for (const face of copy.mesh.faces) {
        recordAffected(affected, 'face', face.id)
      }
    }
  }
  recordTextureChanges(initialWorking, result.document, affected)
  recordClipChanges(initialWorking, result.document, affected)
  return result.document
}

/**
 * Copy one group subtree across the named axis plane through the origin of
 * the source root group's parent space, as an editable copied hierarchy
 * parented under that same parent (see `duplicateGroup` in `../editor/copyPart`
 * for the reflection derivation: every node local is conjugated by the
 * reflection, so origins and vertices land on their reflections in
 * root-parent space at any nesting depth, rotation or non-uniform scale).
 * Descendant ids remap as `${idPrefix}-${sourceId}`; the copied root takes
 * the optional `name`, every other copied node `${source name} copy`.
 * An empty group copys to one empty copied group.
 *
 * Everything is preflighted against the working document before the first
 * record is created: source existence and kind (sequential semantics), locks
 * (any subtree node or a locked ancestor of the source root), authored keys
 * anywhere in the subtree, Shared Rig controls in the subtree, finite node
 * transforms and non-zero part scales, deterministic generated-id length and
 * collisions, and the shared expansion budgets summed over the whole subtree
 * — exactly as `applyLinearArray`/`applyRadialArray`. Any failure throws
 * before a copy exists in the candidate, and the candidate is discarded
 * whole, so the committed document, revision and undo history are untouched.
 * Keyed and rig-member subtrees are rejected outright: keys and Shared Rig
 * membership are never copied, dropped or partially copied.
 */
function applyDuplicateGroup(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'duplicate-group' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const root = working.groups.find((candidate) => candidate.id === command.groupId)
  if (root === undefined) {
    const wrongKind = working.parts.some((part) => part.id === command.groupId)
    fail(
      issue(
        'unknown-group',
        `${commandPath}.groupId`,
        index,
        'groupId',
        wrongKind
          ? `"${command.groupId}" is a part, not a group`
          : `unknown group "${command.groupId}"`,
      ),
    )
  }

  const subtree = collectGroupSubtree(working, root.id)
  const lockedFail = (message: string): never =>
    fail(issue('part-locked', `${commandPath}.groupId`, index, 'groupId', message))

  // Locks: unlike duplicate-part (which deliberately reads locked geometry
  // into fresh ids), expansion is gated on the whole source chain — a locked
  // ancestor of the root, the root or any descendant group, or any locked
  // descendant part rejects the command. Lock entries are keyed by node id
  // in the session view state; the ancestor walk also honours a host that
  // records a group id as locked, exactly as the array commands do.
  const ancestorSeen = new Set<string>([root.id])
  let ancestorId = root.parentGroupId
  while (ancestorId !== null && !ancestorSeen.has(ancestorId)) {
    ancestorSeen.add(ancestorId)
    if (viewState.lockedPartIds.has(ancestorId)) {
      lockedFail(`ancestor group "${ancestorId}" is locked`)
    }
    ancestorId =
      working.groups.find((group) => group.id === ancestorId)?.parentGroupId ??
      null
  }
  for (const group of subtree.groups) {
    if (viewState.lockedPartIds.has(group.id)) {
      lockedFail(`group "${group.id}" is locked`)
    }
  }
  for (const part of subtree.parts) {
    if (viewState.lockedPartIds.has(part.id)) {
      lockedFail(`part "${part.id}" is locked`)
    }
  }

  // Authored keys: a keyed part or group anywhere in the subtree rejects —
  // copyed animation is unsupported and must never silently drop keys.
  const subtreeNodeIds = new Set<string>([
    ...subtree.groups.map((group) => group.id),
    ...subtree.parts.map((part) => part.id),
  ])
  const subtreePartIds = new Set(subtree.parts.map((part) => part.id))
  for (const clip of working.clips) {
    for (const track of clip.tracks) {
      if (track.keys.length > 0 && subtreeNodeIds.has(track.nodeId)) {
        const kind = subtreePartIds.has(track.nodeId) ? 'part' : 'group'
        fail(
          issue(
            'keyed-subtree',
            `${commandPath}.groupId`,
            index,
            'groupId',
            `${kind} "${track.nodeId}" has authored keys in clip "${clip.id}"; duplicate-group does not copy animation`,
          ),
        )
      }
    }
  }

  // Shared Rig: a recorded control anywhere in the subtree rejects — the
  // copyed hierarchy would otherwise sit outside the declared binding
  // layout while looking like a copy of it.
  const rig = working.sharedRig
  if (rig !== undefined) {
    const controlByGroupId = new Map(
      rig.controls.map((control) => [control.groupId, control] as const),
    )
    for (const group of subtree.groups) {
      const control = controlByGroupId.get(group.id)
      if (control !== undefined) {
        fail(
          issue(
            'duplicate-group-rig-member',
            `${commandPath}.groupId`,
            index,
            'groupId',
            `group "${group.id}" is a Shared Rig control ("${control.bindingName}") of "${rig.exportNamespace}"; duplicate-group does not copy Shared Rig membership`,
          ),
        )
      }
    }
  }

  // Finite transforms and copyable part scales, for every subtree node.
  for (const node of [...subtree.groups, ...subtree.parts]) {
    const components = [
      node.position.x, node.position.y, node.position.z,
      node.pivot.x, node.pivot.y, node.pivot.z,
      node.scale.x, node.scale.y, node.scale.z,
      node.rotation.x, node.rotation.y, node.rotation.z, node.rotation.w,
    ]
    if (components.some((value) => !Number.isFinite(value))) {
      fail(
        issue(
          'invalid-transform',
          `${commandPath}.groupId`,
          index,
          'groupId',
          `node "${node.id}" has a non-finite transform component`,
        ),
      )
    }
  }


  const idBySourceId = new Map<string, string>()
  const takenNodeIds = new Set<string>([
    ...working.parts.map((candidate) => candidate.id),
    ...working.groups.map((group) => group.id),
  ])
  for (const node of [...subtree.groups, ...subtree.parts]) {
    const generatedId = `${command.idPrefix}-${node.id}`
    if (generatedId.length > MAX_STABLE_ID_LENGTH) {
      fail(
        issue(
          'invalid-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `generated id "${generatedId}" would exceed ${MAX_STABLE_ID_LENGTH} characters`,
        ),
      )
    }
    if (takenNodeIds.has(generatedId)) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `id "${generatedId}" is already used by another node`,
        ),
      )
    }
    takenNodeIds.add(generatedId)
    idBySourceId.set(node.id, generatedId)
  }

  const budgetFail = (message: string): never =>
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.groupId`,
        index,
        'groupId',
        message,
      ),
    )
  const generatedParts = subtree.parts.length
  if (generatedParts > 0) {
    const generatedFaces = subtree.parts.reduce(
      (sum, part) => sum + part.mesh.faces.length,
      0,
    )
    const generatedVertices = subtree.parts.reduce(
      (sum, part) => sum + part.mesh.vertices.length,
      0,
    )
    const generatedWork = generatedParts + generatedFaces + generatedVertices
    if (generatedFaces > MAX_EXPANSION_FACES_PER_COMMAND) {
      budgetFail(
        `duplicate-group would generate ${generatedFaces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`,
      )
    }
    const cumulativeParts = affected.expansion.generatedParts + generatedParts
    if (cumulativeParts > MAX_GENERATED_PARTS_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`,
      )
    }
    const cumulativeFaces = affected.expansion.generatedFaces + generatedFaces
    if (cumulativeFaces > MAX_GENERATED_FACES_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
      )
    }
    const cumulativeWork =
      affected.expansion.generatedParts +
      affected.expansion.generatedFaces +
      affected.expansion.generatedVertices +
      generatedWork
    if (cumulativeWork > MAX_EXPANSION_WORK_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
      )
    }
  }

  const nameBySourceId = new Map<string, string>()
  for (const node of [...subtree.groups, ...subtree.parts]) {
    nameBySourceId.set(
      node.id,
      node.id === root.id && command.name !== undefined
        ? command.name
        : `${node.name} copy`,
    )
  }

  const initialWorking = working
  let result: ReturnType<typeof duplicateGroup>
  try {
    result = duplicateGroup(working, root.id, {
      idBySourceId,
      nameBySourceId,
      ...(command.offset === undefined ? {} : { rootOffset: command.offset }),
    })
  } catch (error) {
    if (error instanceof PaintAllocationError) {
      fail(
        issue(
          'paint-allocation-failed',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `could not allocate a paint region for a copied part of group "${command.groupId}"`,
        ),
      )
    }
    const message = error instanceof Error ? error.message : ''
    if (message.includes('already exists') || message.includes('duplicate generated id')) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          message,
        ),
      )
    }
    if (message.includes('unknown group') || message.includes('is a part')) {
      fail(
        issue(
          'unknown-group',
          `${commandPath}.groupId`,
          index,
          'groupId',
          message,
        ),
      )
    }
    fail(
      issue(
        'copy-failed',
        `${commandPath}.groupId`,
        index,
        'groupId',
        message || 'failed to copy the group',
      ),
    )
  }

  for (const mirroredGroupId of result.groupIdBySourceId.values()) {
    recordAffected(affected, 'group', mirroredGroupId)
  }
  for (const mirroredPartId of result.partIdBySourceId.values()) {
    recordAffected(affected, 'part', mirroredPartId)
    const copy = result.document.parts.find(
      (candidate) => candidate.id === mirroredPartId,
    )
    if (copy !== undefined) {
      for (const face of copy.mesh.faces) {
        recordAffected(affected, 'face', face.id)
      }
    }
  }
  recordTextureChanges(initialWorking, result.document, affected)
  recordClipChanges(initialWorking, result.document, affected)
  return result.document
}

/**
 * Source signature for linked instances (I03): SHA-256 over the
 * canonical serialization of the source subtree (node records plus
 * part meshes), computed in document order so equal sources always
 * sign equal and any source edit below the root changes the digest.
 */
function computeInstanceSourceSignature(
  document: ProjectDocument,
  sourceGroupId: string,
  subtree: ReturnType<typeof collectGroupSubtree>,
): string {
  return sha256HexDigest(canonicalJson({
    sourceGroupId,
    groups: subtree.groups,
    parts: subtree.parts.map((part) => {
      const { mesh, ...rest } = part
      return {
        ...rest,
        vertices: mesh.vertices,
        // M06 (repair): mapped paint pixels inside the face's paint
        // bounds are part of the signature scope, so a paint-only
        // source edit reads stale until refresh propagates it. Bounds
        // come from facePaintBounds (atlas slots AND variable-res
        // imported sheets alike — paintSlotLocation cannot address
        // strips whose page grid has zero rows).
        faces: mesh.faces.map((face) => {
          if (face.textureId === null || face.slot === null) return face
          const texture = document.textures.find((t) => t.id === face.textureId)
          if (texture === undefined) return face
          const bounds = facePaintBounds(texture, face as MappedFace)
          if (bounds === null) return face
          const slotPixels: number[] = []
          for (let row = 0; row < bounds.height; row += 1) {
            const offset = ((bounds.y + row) * texture.width + bounds.x) * 4
            slotPixels.push(...texture.pixels.slice(offset, offset + bounds.width * 4))
          }
          return { ...face, slotPixels }
        }),
      }
    }),
  }))
}

function instanceSourceSignature(
  document: ProjectDocument,
  sourceGroupId: string,
): string | null {
  const root = document.groups.find((group) => group.id === sourceGroupId)
  if (root === undefined) {
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.sourceSignatureCalls += 1
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.sourceSignatureMissing += 1
    return null
  }
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.sourceSignatureCalls += 1
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.sourceSignatureComputations += 1
  return computeInstanceSourceSignature(
    document,
    sourceGroupId,
    collectGroupSubtree(document, root.id),
  )
}

function collectSourceSignatureSnapshot(
  document: ProjectDocument,
  subtree: ReturnType<typeof collectGroupSubtree>,
): SourceSignatureSnapshot {
  const textures: Array<ProjectDocument['textures'][number] | undefined> = []
  for (const part of subtree.parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId === null || face.slot === null) continue
      textures.push(document.textures.find((t) => t.id === face.textureId))
    }
  }
  return { groups: subtree.groups, parts: subtree.parts, textures }
}

function sameSourceSignatureSnapshot(
  entry: SourceSignatureSnapshot,
  snapshot: SourceSignatureSnapshot,
): boolean {
  if (
    entry.groups.length !== snapshot.groups.length ||
    entry.parts.length !== snapshot.parts.length ||
    entry.textures.length !== snapshot.textures.length
  ) {
    return false
  }
  for (let index = 0; index < entry.groups.length; index += 1) {
    if (entry.groups[index] !== snapshot.groups[index]) return false
  }
  for (let index = 0; index < entry.parts.length; index += 1) {
    if (entry.parts[index] !== snapshot.parts[index]) return false
  }
  for (let index = 0; index < entry.textures.length; index += 1) {
    if (entry.textures[index] !== snapshot.textures[index]) return false
  }
  return true
}

/**
 * Per-pass shared signature cache (5az): one cache lives only for one
 * inspection or propagation call, keyed by source group plus the immutable
 * identity of every input the digest reads (subtree group/part records and
 * the mapped textures whose pixels enter the canonical form). Old, candidate
 * and refreshed document snapshots stay distinct because their source input
 * references are compared, not just the source group id.
 */
function cachedInstanceSourceSignature(
  document: ProjectDocument,
  sourceGroupId: string,
  cache: SourceSignatureCache,
): string | null {
  const entries = cache.entries.get(sourceGroupId)
  if (entries !== undefined) {
    for (const entry of entries) {
      if (entry.document === document) {
        recordSourceSignatureCacheHit(cache)
        return entry.signature
      }
    }
  }
  const root = document.groups.find((group) => group.id === sourceGroupId)
  if (root === undefined) {
    if (entries !== undefined) {
      for (const entry of entries) {
        if (
          entry.signature === null &&
          entry.groups.length === 0 &&
          entry.parts.length === 0 &&
          entry.textures.length === 0
        ) {
          entry.document = document
          recordSourceSignatureCacheHit(cache)
          return null
        }
      }
    }
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.sourceSignatureCalls += 1
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.sourceSignatureMissing += 1
    const entry: SourceSignatureCacheEntry = {
      document,
      groups: [],
      parts: [],
      textures: [],
      signature: null,
    }
    if (entries === undefined) {
      cache.entries.set(sourceGroupId, [entry])
    } else {
      entries.push(entry)
    }
    return null
  }
  const subtree = collectGroupSubtree(document, root.id)
  const snapshot = collectSourceSignatureSnapshot(document, subtree)
  if (entries !== undefined) {
    for (const entry of entries) {
      if (entry.signature !== null && sameSourceSignatureSnapshot(entry, snapshot)) {
        entry.document = document
        recordSourceSignatureCacheHit(cache)
        return entry.signature
      }
    }
  }
  recordSourceSignatureComputation(cache)
  const signature = computeInstanceSourceSignature(document, sourceGroupId, subtree)
  const entry: SourceSignatureCacheEntry = {
    document,
    ...snapshot,
    signature,
  }
  if (entries === undefined) {
    cache.entries.set(sourceGroupId, [entry])
  } else {
    entries.push(entry)
  }
  return signature
}

/**
 * Stamp several static copies of one group at explicit poses (I02):
 * `linked: true` additionally records a source link per copy (I03).
 * Every placement preflights against the working document before the
 * first copy exists — duplicate placement ids, generated-id collisions
 * and lengths per placement, locks, authored keys, Shared Rig controls,
 * finite transforms, and expansion budgets summed over **all**
 * placements — then each placement copies through the shared
 * `duplicateGroup` core with ids `${placementId}-${sourceId}` and its
 * copy root posed absolutely (position, plus rotation/scale when
 * supplied; descendants keep source parent-local transforms). Any
 * failure discards the whole candidate, preserving the pre-edit
 * document. One undo step; affected ids list every copied node.
 */
function applyInstanceGroup(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'instance-group' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  if (command.linked !== undefined && typeof command.linked !== 'boolean') {
    fail(
      issue(
        'invalid-link-mode',
        `${commandPath}.linked`,
        index,
        'linked',
        'expected a boolean linked flag',
      ),
    )
  }
  return applyGroupStampPlan(
    working,
    {
      commandLabel: 'instance-group',
      groupId: command.groupId,
      linked: command.linked === true,
      placements: command.placements,
      groupPath: `${commandPath}.groupId`,
      placementIdPath: (placementIndex) =>
        `${commandPath}.placements[${placementIndex}].id`,
      placementField: 'id',
      budgetPath: `${commandPath}.groupId`,
      budgetField: 'groupId',
      budgetDetail: '',
    },
    index,
    viewState,
    affected,
  )
}

/** Shared preflight and stamp core for instance-group and radial-group-array. */
interface GroupStampPlan {
  /** Command name used in copy and budget messages. */
  readonly commandLabel: string
  /** Exact stored source root group id. */
  readonly groupId: string
  /** Whether each copy records a source link. */
  readonly linked: boolean
  /** Ordered explicit placements; ids are copy-root id prefixes. */
  readonly placements: readonly InstancePlacement[]
  /** Path for source-level failures (always the command's groupId). */
  readonly groupPath: string
  /** Path for per-placement generated-id failures. */
  readonly placementIdPath: (placementIndex: number) => string
  /** Field name reported for per-placement generated-id failures. */
  readonly placementField: string
  /** Path for shared expansion-budget failures. */
  readonly budgetPath: string
  /** Field name reported for shared expansion-budget failures. */
  readonly budgetField: string
  /** Extra exact-detail suffix appended to budget messages. */
  readonly budgetDetail: string
}

function applyGroupStampPlan(
  working: ProjectDocument,
  plan: GroupStampPlan,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const root = working.groups.find((candidate) => candidate.id === plan.groupId)
  if (root === undefined) {
    const wrongKind = working.parts.some((part) => part.id === plan.groupId)
    fail(
      issue(
        'unknown-group',
        plan.groupPath,
        index,
        'groupId',
        wrongKind
          ? `"${plan.groupId}" is a part, not a group`
          : `unknown group "${plan.groupId}"`,
      ),
    )
  }

  const subtree = collectGroupSubtree(working, root.id)
  const lockedFail = (message: string): never =>
    fail(issue('part-locked', plan.groupPath, index, 'groupId', message))

  const ancestorSeen = new Set<string>([root.id])
  let ancestorId = root.parentGroupId
  while (ancestorId !== null && !ancestorSeen.has(ancestorId)) {
    ancestorSeen.add(ancestorId)
    if (viewState.lockedPartIds.has(ancestorId)) {
      lockedFail(`ancestor group "${ancestorId}" is locked`)
    }
    ancestorId =
      working.groups.find((group) => group.id === ancestorId)?.parentGroupId ??
      null
  }
  for (const group of subtree.groups) {
    if (viewState.lockedPartIds.has(group.id)) {
      lockedFail(`group "${group.id}" is locked`)
    }
  }
  for (const part of subtree.parts) {
    if (viewState.lockedPartIds.has(part.id)) {
      lockedFail(`part "${part.id}" is locked`)
    }
  }

  const subtreeNodeIds = new Set<string>([
    ...subtree.groups.map((group) => group.id),
    ...subtree.parts.map((part) => part.id),
  ])
  const subtreePartIds = new Set(subtree.parts.map((part) => part.id))
  for (const clip of working.clips) {
    for (const track of clip.tracks) {
      if (track.keys.length > 0 && subtreeNodeIds.has(track.nodeId)) {
        const kind = subtreePartIds.has(track.nodeId) ? 'part' : 'group'
        fail(
          issue(
            'keyed-subtree',
            plan.groupPath,
            index,
            'groupId',
            `${kind} "${track.nodeId}" has authored keys in clip "${clip.id}"; ${plan.commandLabel} does not copy animation`,
          ),
        )
      }
    }
  }

  const rig = working.sharedRig
  if (rig !== undefined) {
    const controlByGroupId = new Map(
      rig.controls.map((control) => [control.groupId, control] as const),
    )
    for (const group of subtree.groups) {
      const control = controlByGroupId.get(group.id)
      if (control !== undefined) {
        fail(
          issue(
            'duplicate-group-rig-member',
            plan.groupPath,
            index,
            'groupId',
            `group "${group.id}" is a Shared Rig control ("${control.bindingName}") of "${rig.exportNamespace}"; ${plan.commandLabel} does not copy Shared Rig membership`,
          ),
        )
      }
    }
  }

  for (const node of [...subtree.groups, ...subtree.parts]) {
    const components = [
      node.position.x, node.position.y, node.position.z,
      node.pivot.x, node.pivot.y, node.pivot.z,
      node.scale.x, node.scale.y, node.scale.z,
      node.rotation.x, node.rotation.y, node.rotation.z, node.rotation.w,
    ]
    if (components.some((value) => !Number.isFinite(value))) {
      fail(
        issue(
          'invalid-transform',
          plan.groupPath,
          index,
          'groupId',
          `node "${node.id}" has a non-finite transform component`,
        ),
      )
    }
  }

  // Generated ids for every placement, preflighted before any copy.
  const takenNodeIds = new Set<string>([
    ...working.parts.map((candidate) => candidate.id),
    ...working.groups.map((group) => group.id),
  ])
  const seenPlacementIds = new Set<string>()
  const idMapsByPlacement: Array<Map<string, string>> = []
  plan.placements.forEach((placement, placementIndex) => {
    const placementPath = plan.placementIdPath(placementIndex)
    if (seenPlacementIds.has(placement.id)) {
      fail(
        issue(
          'duplicate-id',
          placementPath,
          index,
          plan.placementField,
          `duplicate placement id "${placement.id}"`,
        ),
      )
    }
    seenPlacementIds.add(placement.id)
    for (const [sourceMaterialId, replacementMaterialId] of Object.entries(
      placement.materialOverrides ?? {},
    )) {
      if (!(working.materials ?? []).some((material) => material.id === sourceMaterialId)) {
        fail(
          issue(
            'unknown-material',
            `${placementPath}.materialOverrides`,
            index,
            'materialOverrides',
            `unknown source material "${sourceMaterialId}"`,
          ),
        )
      }
      if (!(working.materials ?? []).some((material) => material.id === replacementMaterialId)) {
        fail(
          issue(
            'unknown-material',
            `${placementPath}.materialOverrides`,
            index,
            'materialOverrides',
            `unknown replacement material "${replacementMaterialId}"`,
          ),
        )
      }
    }
    const idBySourceId = new Map<string, string>()
    for (const node of [...subtree.groups, ...subtree.parts]) {
      const generatedId = `${placement.id}-${node.id}`
      if (generatedId.length > MAX_STABLE_ID_LENGTH) {
        fail(
          issue(
            'invalid-id',
            placementPath,
            index,
            plan.placementField,
            `generated id "${generatedId}" would exceed ${MAX_STABLE_ID_LENGTH} characters`,
          ),
        )
      }
      if (takenNodeIds.has(generatedId)) {
        fail(
          issue(
            'duplicate-id',
            placementPath,
            index,
            plan.placementField,
            `id "${generatedId}" is already used by another node`,
          ),
        )
      }
      takenNodeIds.add(generatedId)
      idBySourceId.set(node.id, generatedId)
    }
    idMapsByPlacement.push(idBySourceId)
  })

  const budgetFail = (message: string): never =>
    fail(
      issue(
        'expansion-budget-exceeded',
        plan.budgetPath,
        index,
        plan.budgetField,
        `${message}${plan.budgetDetail}`,
      ),
    )
  const placementCount = plan.placements.length
  const generatedParts = subtree.parts.length * placementCount
  if (generatedParts > 0) {
    const facesPerCopy = subtree.parts.reduce(
      (sum, part) => sum + part.mesh.faces.length,
      0,
    )
    const verticesPerCopy = subtree.parts.reduce(
      (sum, part) => sum + part.mesh.vertices.length,
      0,
    )
    const generatedFaces = facesPerCopy * placementCount
    const generatedVertices = verticesPerCopy * placementCount
    const generatedWork = generatedParts + generatedFaces + generatedVertices
    if (generatedFaces > MAX_EXPANSION_FACES_PER_COMMAND) {
      budgetFail(
        `${plan.commandLabel} would generate ${generatedFaces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`,
      )
    }
    const cumulativeParts = affected.expansion.generatedParts + generatedParts
    if (cumulativeParts > MAX_GENERATED_PARTS_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`,
      )
    }
    const cumulativeFaces = affected.expansion.generatedFaces + generatedFaces
    if (cumulativeFaces > MAX_GENERATED_FACES_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
      )
    }
    const cumulativeWork =
      affected.expansion.generatedParts +
      affected.expansion.generatedFaces +
      affected.expansion.generatedVertices +
      generatedWork
    if (cumulativeWork > MAX_EXPANSION_WORK_PER_BATCH) {
      budgetFail(
        `batch would generate ${cumulativeWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
      )
    }
  }

  const initialWorking = working
  const linkedSignature = plan.linked
    ? instanceSourceSignature(working, root.id)
    : null
  const newLinks: InstanceLinkRecord[] = []
  let current = working
  plan.placements.forEach((placement, placementIndex) => {
    const placementPath = plan.placementIdPath(placementIndex)
    const nameBySourceId = new Map<string, string>()
    for (const node of [...subtree.groups, ...subtree.parts]) {
      nameBySourceId.set(
        node.id,
        node.id === root.id
          ? (placement.name ?? `${node.name} copy`)
          : `${node.name} copy`,
      )
    }
    let result: ReturnType<typeof duplicateGroup>
    try {
      result = duplicateGroup(current, root.id, {
        idBySourceId: idMapsByPlacement[placementIndex],
        nameBySourceId,
      })
    } catch (error) {
      if (error instanceof PaintAllocationError) {
        fail(
          issue(
            'paint-allocation-failed',
            placementPath,
            index,
            'id',
            `could not allocate a paint region for a stamped copy of group "${plan.groupId}"`,
          ),
        )
      }
      const message = error instanceof Error ? error.message : ''
      if (message.includes('already exists') || message.includes('duplicate generated id')) {
        fail(
          issue('duplicate-id', placementPath, index, plan.placementField, message),
        )
      }
      fail(
        issue(
          'copy-failed',
          placementPath,
          index,
          plan.placementField,
          message || `failed to stamp the group with ${plan.commandLabel}`,
        ),
      )
    }
    const copiedRootId = result.groupIdBySourceId.get(root.id)!
    const posed = {
      ...result.document,
      groups: result.document.groups.map((group) =>
        group.id === copiedRootId
          ? {
              ...group,
              position: { ...placement.position },
              ...(placement.rotation === undefined
                ? {}
                : { rotation: normalizeQuaternion(placement.rotation) }),
              ...(placement.scale === undefined
                ? {}
                : { scale: { ...placement.scale } }),
            }
          : group,
      ),
    }
    for (const copiedGroupId of result.groupIdBySourceId.values()) {
      recordAffected(affected, 'group', copiedGroupId)
    }
    for (const copiedPartId of result.partIdBySourceId.values()) {
      recordAffected(affected, 'part', copiedPartId)
      const copy = result.document.parts.find(
        (candidate) => candidate.id === copiedPartId,
      )
      if (copy !== undefined) {
        for (const face of copy.mesh.faces) {
          recordAffected(affected, 'face', face.id)
        }
      }
    }
    // Stamp-time material overrides (I07): resolve after copying.
    const stampOverrides = placement.materialOverrides ?? {}
    if (Object.keys(stampOverrides).length > 0) {
      const sourceFaceByDestId = new Map(
        [...result.faceIdBySourceId.entries()].map(
          ([sourceFaceId, destFaceId]) => [destFaceId, sourceFaceId] as const,
        ),
      )
      const sourceFaceById = new Map<string, (typeof subtree.parts)[number]['mesh']['faces'][number]>()
      for (const sourcePart of subtree.parts) {
        for (const face of sourcePart.mesh.faces) sourceFaceById.set(face.id, face)
      }
      posed.parts = posed.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) => {
            const sourceFaceId = sourceFaceByDestId.get(face.id)
            if (sourceFaceId === undefined) return face
            const sourceFace = sourceFaceById.get(sourceFaceId)
            if (sourceFace?.materialId == null) return face
            const replacement = stampOverrides[sourceFace.materialId]
            return replacement === undefined
              ? face
              : { ...face, materialId: replacement }
          }),
        },
      }))
    }
    current = posed
    if (linkedSignature !== null) {
      newLinks.push({
        sourceGroupId: root.id,
        copyRootId: copiedRootId,
        signature: linkedSignature,
        nodeIds: {
          ...Object.fromEntries(result.groupIdBySourceId),
          ...Object.fromEntries(result.partIdBySourceId),
        },
        faceIds: Object.fromEntries(result.faceIdBySourceId),
        ...(Object.keys(stampOverrides).length > 0
          ? { materialOverrides: { ...stampOverrides } }
          : {}),
      })
    }
  })

  if (newLinks.length > 0) {
    current = {
      ...current,
      instanceLinks: [...(initialWorking.instanceLinks ?? []), ...newLinks],
    }
  }
  recordTextureChanges(initialWorking, current, affected)
  recordClipChanges(initialWorking, current, affected)
  return current
}

/**
 * Repeat one group subtree around a parent-local axis through an explicit
 * pivot as editable copies, reusing the `radial-array` seam and
 * include-source rules and the `instance-group` preflight/stamp core.
 *
 * Copy-root step `k` sits at
 * `pivot + axisRotation(phase + k*stepAngle) * (source root position - pivot)`
 * in the source parent space. A complete circle divides by the total step
 * count (last copy one step short of the seam), a partial arc by total
 * steps minus one (endpoints inclusive); total steps is `count` with the
 * source included or `count + 1` without it. The included source group is
 * never moved. Step `k` uses placement id `${idPrefix}-${k}` and every
 * copied node (root included) is `${idPrefix}-${k}-${sourceId}`, with copied
 * paint, no animation tracks and, when `linked`, a source link exactly as
 * `instance-group`.
 *
 * Source existence, locks, authored keys, Shared Rig membership, generated
 * ids and all copies' expansion budgets are preflighted by the shared
 * stamp core before the first copy exists, so any failure preserves the
 * pre-edit document. Budget messages carry the exact copy count and
 * per-copy part/face/vertex totals for the detailed source.
 */
function applyRadialGroupArray(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'radial-group-array' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  if (command.linked !== undefined && typeof command.linked !== 'boolean') {
    fail(
      issue(
        'invalid-link-mode',
        `${commandPath}.linked`,
        index,
        'linked',
        'expected a boolean linked flag',
      ),
    )
  }

  const root = working.groups.find((candidate) => candidate.id === command.groupId)
  if (root === undefined) {
    const wrongKind = working.parts.some((part) => part.id === command.groupId)
    fail(
      issue(
        'unknown-group',
        `${commandPath}.groupId`,
        index,
        'groupId',
        wrongKind
          ? `"${command.groupId}" is a part, not a group`
          : `unknown group "${command.groupId}"`,
      ),
    )
  }

  const placements = planRadialGroupPlacements({
    position: root.position,
    rotation: root.rotation,
    axis: command.axis,
    pivot: command.pivot,
    sweepDegrees: command.sweepDegrees,
    count: command.count,
    phaseDegrees: command.phaseDegrees ?? 0,
    alignRotation: command.alignRotation !== false,
    includeSource: command.includeSource !== false,
    idPrefix: command.idPrefix,
  })

  for (const placement of placements) {
    const values = [
      placement.position.x,
      placement.position.y,
      placement.position.z,
      placement.rotation.x,
      placement.rotation.y,
      placement.rotation.z,
      placement.rotation.w,
    ]
    if (values.some((value) => !Number.isFinite(value))) {
      fail(
        issue(
          'invalid-transform',
          `${commandPath}.pivot`,
          index,
          'pivot',
          `computed transform for step ${placement.step} is not finite`,
        ),
      )
    }
  }

  let budgetDetail = ''
  if (placements.length > 0) {
    const subtree = collectGroupSubtree(working, root.id)
    const facesPerCopy = subtree.parts.reduce(
      (sum, part) => sum + part.mesh.faces.length,
      0,
    )
    const verticesPerCopy = subtree.parts.reduce(
      (sum, part) => sum + part.mesh.vertices.length,
      0,
    )
    budgetDetail =
      ` (${placements.length} copies of ${subtree.parts.length} nested parts = ` +
      `${placements.length * subtree.parts.length} parts, ` +
      `${placements.length * facesPerCopy} faces, ` +
      `${placements.length * verticesPerCopy} vertices)`
  }

  const stamped = applyGroupStampPlan(
    working,
    {
      commandLabel: 'radial-group-array',
      groupId: command.groupId,
      linked: command.linked === true,
      placements: placements.map((placement) => ({
        id: placement.id,
        position: placement.position,
        rotation: placement.rotation,
        name: `${root.name} ${placement.step}`,
      })),
      groupPath: `${commandPath}.groupId`,
      placementIdPath: () => `${commandPath}.idPrefix`,
      placementField: 'idPrefix',
      budgetPath: `${commandPath}.count`,
      budgetField: 'count',
      budgetDetail,
    },
    index,
    viewState,
    affected,
  )

  if (command.recipe !== true) {
    if (command.spokePartId !== undefined || command.spokeAxis !== undefined) {
      fail(
        issue(
          'invalid-recipe',
          `${commandPath}.recipe`,
          index,
          'recipe',
          'spoke fields require recipe: true',
        ),
      )
    }
    return stamped
  }

  // VUB.5: fit attached spokes, then persist the layout record. The recipe
  // parameters mirror the stamped command exactly (defaults resolved here).
  const params = {
    axis: command.axis,
    pivot: { ...command.pivot },
    sweepDegrees: command.sweepDegrees,
    count: command.count,
    phaseDegrees: command.phaseDegrees ?? 0,
    alignRotation: command.alignRotation !== false,
    includeSource: command.includeSource !== false,
    idPrefix: command.idPrefix,
    ...(command.spokePartId === undefined
      ? {}
      : {
          spoke: {
            partId: command.spokePartId,
            axis:
              command.spokeAxis === undefined
                ? { x: 1, y: 0, z: 0 }
                : command.spokeAxis === 'x'
                  ? { x: 1, y: 0, z: 0 }
                  : command.spokeAxis === 'y'
                    ? { x: 0, y: 1, z: 0 }
                    : { x: 0, y: 0, z: 1 },
            ringOffset: command.spokeRingOffset ?? { x: 0, y: 0, z: 0 },
            hubInset: command.spokeHubInset ?? 0,
            ringInset: command.spokeRingInset ?? 0,
          },
        }),
  }
  let current = stamped
  if (command.spokePartId !== undefined) {
    const subtree = collectGroupSubtree(current, root.id)
    if (!subtree.parts.some((part) => part.id === command.spokePartId)) {
      fail(
        issue(
          'invalid-recipe',
          `${commandPath}.spokePartId`,
          index,
          'spokePartId',
          `spoke part "${command.spokePartId}" is not inside source group "${root.id}"`,
        ),
      )
    }
    const fitted = resolveRadialAssemblySpokes(current, root.id, params)
    if (!fitted.ok) {
      failAnnularRecipePlan(fitted, commandPath, index)
    }
    current = fitted.document
    for (const partId of fitted.affected.partIds) {
      recordAffected(affected, 'part', partId)
      const spoke = current.parts.find((part) => part.id === partId)
      if (spoke !== undefined) {
        for (const face of spoke.mesh.faces) {
          recordAffected(affected, 'face', face.id)
        }
      }
    }
  }
  let record: ReturnType<typeof createRadialAssemblyRecipeRecord>
  try {
    record = createRadialAssemblyRecipeRecord(current, root.id, params)
  } catch (error) {
    fail(
      issue(
        'recipe-rebuild-failed',
        `${commandPath}.groupId`,
        index,
        'groupId',
        error instanceof Error
          ? error.message
          : 'failed to record the radial assembly layout',
      ),
    )
  }
  return {
    ...current,
    recipes: [...(current.recipes ?? []), record],
  }
}

interface LocatedFace {
  partIndex: number
  face: Face
}

/** Find one face by its globally unique id across every part. */
function locateFace(
  document: ProjectDocument,
  faceId: string,
): LocatedFace | null {
  for (
    let partIndex = 0;
    partIndex < document.parts.length;
    partIndex += 1
  ) {
    const face = document.parts[partIndex].mesh.faces.find(
      (candidate) => candidate.id === faceId,
    )
    if (face !== undefined) {
      return { partIndex, face }
    }
  }
  return null
}

/**
 * Resolve the mapped face and its texture index with the same checks shared by
 * fill and shape drawing. Unknown, unmapped, invalid-region and missing-texture
 * failures all report on the command's `faceId`.
 */
function requireMappedFaceTexture(
  working: ProjectDocument,
  faceId: string,
  commandPath: string,
  index: number,
  report?: { path: string; field: string },
): { face: MappedFace; textureIndex: number } {
  const reportPath = report?.path ?? `${commandPath}.faceId`
  const reportField = report?.field ?? 'faceId'
  const located = locateFace(working, faceId)
  if (located === null) {
    fail(
      issue(
        'unknown-face',
        reportPath,
        index,
        reportField,
        `unknown face "${faceId}"`,
      ),
    )
  }

  const face = located.face
  if (face.textureId === null || face.slot === null || face.uvs === null) {
    fail(
      issue(
        'unmapped-face',
        reportPath,
        index,
        reportField,
        `face "${faceId}" is solid and has no texture mapping. Send ${JSON.stringify(
          { type: 'make-face-paintable', faceId },
        )} first, then retry the fill or draw.`,
      ),
    )
  }

  if (face.uvs.length < 3) {
    fail(
      issue(
        'invalid-paint-region',
        reportPath,
        index,
        reportField,
        `face "${faceId}" has an invalid paint region`,
      ),
    )
  }

  const textureIndex = working.textures.findIndex(
    (texture) => texture.id === face.textureId,
  )
  if (textureIndex === -1) {
    fail(
      issue(
        'missing-texture',
        reportPath,
        index,
        reportField,
        `face "${faceId}" references missing texture "${face.textureId}"`,
      ),
    )
  }

  return { face: face as MappedFace, textureIndex }
}

interface ResolvedFaceTarget {
  readonly faceId: string
  readonly path: string
  readonly field: string
}

/** Outcome of resolving one semantic face reference (shared N02/N03). */
type FaceRefLookup =
  | { readonly status: 'ok'; readonly faceId: string }
  | { readonly status: 'missing-part'; readonly isGroup: boolean }
  | { readonly status: 'missing-face' }
  | { readonly status: 'ambiguous'; readonly count: number }

/**
 * Resolve a semantic face reference by exact primitive suffix membership
 * (`primitiveFaceIdForName`) on the named part's current mesh. Shared by
 * the edit commands (N02/N03) and the face-paint inspection lookup; the
 * callers map failures onto their own error surfaces.
 */
function lookupFaceRef(document: ProjectDocument, faceRef: FaceRef): FaceRefLookup {
  const part = document.parts.find((candidate) => candidate.id === faceRef.partId)
  if (part === undefined) {
    return {
      status: 'missing-part',
      isGroup: document.groups.some((candidate) => candidate.id === faceRef.partId),
    }
  }
  const faceId = primitiveFaceIdForName(faceRef.partId, faceRef.name)
  const matches = part.mesh.faces.filter((face) => face.id === faceId)
  if (matches.length === 0) {
    return { status: 'missing-face' }
  }
  if (matches.length > 1) {
    return { status: 'ambiguous', count: matches.length }
  }
  return { status: 'ok', faceId }
}

/**
 * Resolve a command's mutually exclusive face target (N02/N03) against the
 * working document. Unknown parts, wrong-kind groups, missing suffixes
 * (unsupported for that part kind or edited away) and ambiguous duplicates
 * all reject before anything is painted, with the whole batch rolled back.
 */
function resolveFaceTarget(
  working: ProjectDocument,
  command: { readonly faceId?: string; readonly faceRef?: FaceRef },
  commandPath: string,
  index: number,
): ResolvedFaceTarget {
  if (command.faceRef === undefined) {
    return {
      faceId: command.faceId!,
      path: `${commandPath}.faceId`,
      field: 'faceId',
    }
  }
  const { partId, name } = command.faceRef
  const lookup = lookupFaceRef(working, command.faceRef)
  if (lookup.status === 'missing-part') {
    fail(
      issue(
        'unknown-part',
        `${commandPath}.faceRef.partId`,
        index,
        'faceRef.partId',
        lookup.isGroup ? `"${partId}" is a group, not a part` : `unknown part "${partId}"`,
      ),
    )
  }
  if (lookup.status === 'missing-face') {
    fail(
      issue(
        'unknown-face',
        `${commandPath}.faceRef.name`,
        index,
        'faceRef.name',
        `part "${partId}" has no face named "${name}"`,
      ),
    )
  }
  if (lookup.status === 'ambiguous') {
    fail(
      issue(
        'unknown-face',
        `${commandPath}.faceRef.name`,
        index,
        'faceRef.name',
        `ambiguous face name "${name}" on part "${partId}" matches ${lookup.count} faces`,
      ),
    )
  }
  return {
    faceId: lookup.faceId,
    path: `${commandPath}.faceRef.name`,
    field: 'faceRef.name',
  }
}

function applyFillFace(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'fill-face' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const target = resolveFaceTarget(working, command, commandPath, index)
  const { face, textureIndex } = requireMappedFaceTexture(
    working,
    target.faceId,
    commandPath,
    index,
    { path: target.path, field: target.field },
  )
  // The fill is clipped to this face's writable region, so only the
  // owning part's lock blocks it; other parts on the same page do not.
  requireUnlocked(
    faceLockedBlock(working, face.id, viewState),
    commandPath,
    index,
    target.field,
  )
  const painted = paintMappedFaceInDocument(
    working,
    face,
    textureIndex,
    command.color,
  )
  if (!painted.changed) {
    return working
  }

  recordAffected(affected, 'face', face.id)
  return painted.document
}

/**
 * The one mapped-face fill shared by `fill-face`, `recolor-faces` and the
 * bulk paint commands (`paint-gradient`/`paint-stripes`):
 * paint the texels inside the face's UV polygon clipped to its slot
 * (see `paintFacePixels`), replacing only that texture's record. The
 * face record itself (baseColor, slot, UVs) is never touched, and an
 * unchanged fill returns the original document.
 */
function paintMappedFaceInDocument(
  working: ProjectDocument,
  face: MappedFace,
  textureIndex: number,
  color: Rgba,
): { document: ProjectDocument; changed: boolean } {
  const texture = working.textures[textureIndex]
  const painted = paintFacePixels(texture, face, color)
  if (!painted.changed) {
    return { document: working, changed: false }
  }
  return {
    document: {
      ...working,
      textures: working.textures.map((candidate, candidateIndex) =>
        candidateIndex === textureIndex
          ? { ...candidate, pixels: painted.pixels }
          : candidate,
      ),
    },
    changed: true,
  }
}

/** One face matched by {@link resolveFaceSelector}, in stable match order. */
export interface ResolvedFaceSelectorFace {
  partIndex: number
  partId: string
  faceIndex: number
  faceId: string
}

/**
 * Whether a face's LOCAL normal matches an orientation criterion: the
 * dominant axis is the largest absolute component (ties keep the
 * earliest x/y/z axis attaining the maximum) and its sign must match.
 * A null normal (degenerate/incomplete face) never matches.
 */
function orientationMatches(
  normal: Vec3 | null,
  orientation: NonNullable<FaceSelector['orientation']>,
): boolean {
  if (normal === null) return false
  let dominant: 'x' | 'y' | 'z' = 'x'
  let dominantMagnitude = Math.abs(normal.x)
  for (const axis of ['y', 'z'] as const) {
    const magnitude = Math.abs(normal[axis])
    if (magnitude > dominantMagnitude) {
      dominant = axis
      dominantMagnitude = magnitude
    }
  }
  if (dominant !== orientation.axis) return false
  return orientation.sign === 'positive'
    ? normal[orientation.axis] > 0
    : normal[orientation.axis] < 0
}

/**
 * Resolve a {@link FaceSelector} against `document` without mutating it.
 * Explicit selectors keep list order; scoped selectors walk parts in
 * document order and faces in mesh order, AND-intersecting scope,
 * face-index range and local orientation. Unknown explicit faces and
 * unknown group/part scopes fail with the indexed issue at `commandPath`
 * (the planner's atomic discard then leaves the document untouched).
 */
export function resolveFaceSelector(
  document: ProjectDocument,
  selector: FaceSelector,
  commandPath: string,
  index: number,
): ResolvedFaceSelectorFace[] {
  if (selector.faceIds !== undefined) {
    return selector.faceIds.map((faceId, entryIndex) => {
      const located = locateFace(document, faceId)
      if (located === null) {
        fail(
          issue(
            'unknown-face',
            `${commandPath}.selector.faceIds[${entryIndex}]`,
            index,
            'selector',
            `unknown face "${faceId}"`,
          ),
        )
      }
      return {
        partIndex: located.partIndex,
        partId: document.parts[located.partIndex].id,
        faceIndex: document.parts[located.partIndex].mesh.faces.findIndex(
          (candidate) => candidate.id === faceId,
        ),
        faceId,
      }
    })
  }

  let parts: PartRecord[]
  if (selector.partId !== undefined) {
    const part = document.parts.find((candidate) => candidate.id === selector.partId)
    if (part === undefined) {
      fail(
        issue(
          'unknown-part',
          `${commandPath}.selector.partId`,
          index,
          'selector',
          `unknown part "${selector.partId}"`,
        ),
      )
    }
    parts = [part]
  } else if (selector.groupId !== undefined) {
    const group = document.groups.find((candidate) => candidate.id === selector.groupId)
    if (group === undefined) {
      fail(
        issue(
          'unknown-group',
          `${commandPath}.selector.groupId`,
          index,
          'selector',
          `unknown group "${selector.groupId}"`,
        ),
      )
    }
    if (selector.includeDescendants === true) {
      const groupIds = descendantGroupIds(document, selector.groupId)
      parts = document.parts.filter(
        (part) => part.parentGroupId !== null && groupIds.has(part.parentGroupId),
      )
    } else {
      parts = document.parts.filter((part) => part.parentGroupId === selector.groupId)
    }
  } else {
    parts = document.parts
  }

  const range = selector.faceIndexRange
  const orientation = selector.orientation
  const resolved: ResolvedFaceSelectorFace[] = []
  for (const part of parts) {
    const partIndex = document.parts.indexOf(part)
    // Vertex lookup is built only when an orientation criterion needs it.
    const vertexById = orientation
      ? new Map(part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const))
      : null
    part.mesh.faces.forEach((face, faceIndex) => {
      if (range !== undefined) {
        if (faceIndex < range.start) return
        if (range.end !== undefined && faceIndex > range.end) return
      }
      if (orientation !== undefined && vertexById !== null) {
        const corners: Vec3[] = []
        for (const vertexId of face.vertexIds) {
          const position = vertexById.get(vertexId)
          if (position === undefined) return
          corners.push(position)
        }
        if (!orientationMatches(faceNormal(corners), orientation)) return
      }
      resolved.push({ partIndex, partId: part.id, faceIndex, faceId: face.id })
    })
  }
  return resolved
}

/**
 * `recolor-faces`: recolour every selector-matched face in one command.
 * Resolution, the matched-face cap, locks and mapped-face validity are
 * all preflighted before anything is painted, and the planner discards
 * the whole candidate on any failure. Per face the semantics are
 * exactly the existing commands: unmapped faces take `color` as
 * `baseColor` (the `set-part` rule, staying unmapped) and mapped faces
 * are filled by the shared `fill-face` core (slot-clipped texels,
 * `baseColor` untouched, never an allocation). Already-colored faces
 * are skipped without recording affected ids, so an empty match (or a
 * fully matching palette) is a no-op.
 */
function applyRecolorFaces(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'recolor-faces' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const resolved = resolveSelectorCapped(working, command.selector, commandPath, index)
  return applyBulkPaint(
    working,
    resolved.map((match) => ({ match, color: command.color })),
    index,
    viewState,
    affected,
  )
}

/** One selector match paired with its computed flat colour. */
interface BulkPaintTarget {
  match: ResolvedFaceSelectorFace
  color: Rgba
}

/**
 * Resolve a selector and enforce the shared matched-face cap before any
 * per-face work (centroids, locks, paint) is planned.
 */
function resolveSelectorCapped(
  working: ProjectDocument,
  selector: FaceSelector,
  commandPath: string,
  index: number,
): ResolvedFaceSelectorFace[] {
  const resolved = resolveFaceSelector(working, selector, commandPath, index)
  if (resolved.length > MAX_RECOLORED_FACES_PER_COMMAND) {
    fail(
      issue(
        'face-selector-too-large',
        `${commandPath}.selector`,
        index,
        'selector',
        `selector matched ${resolved.length} faces, exceeding the cap of ${MAX_RECOLORED_FACES_PER_COMMAND}`,
      ),
    )
  }
  return resolved
}

/**
 * The shared bulk-paint core behind `recolor-faces`, `paint-gradient`
 * and `paint-stripes`: every target is preflighted (locks, mapped-face
 * texture validity via {@link requireMappedFaceTexture}) before any
 * paint is planned, so a late failure can never leave a partial paint —
 * the planner discards the whole candidate. Mapped faces are painted
 * first, in match order, through the shared fill-face core (face
 * records untouched, so resolved indices stay valid); solid faces are
 * grouped by part into one rebuild per part. Already-that-colour faces
 * are skipped without recording affected ids, so an empty match (or a
 * fully matching palette) is a no-op. Affected ids record changed faces
 * in match order plus each mutated texture id (first-seen order).
 */
function applyBulkPaint(
  working: ProjectDocument,
  targets: BulkPaintTarget[],
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`

  // Preflight locks and mapped-face validity for every match before any
  // paint is planned, so a late failure can never leave a partial paint.
  for (const target of targets) {
    requireUnlocked(
      faceLockedBlock(working, target.match.faceId, viewState),
      commandPath,
      index,
      'selector',
    )
    const face = working.parts[target.match.partIndex].mesh.faces[target.match.faceIndex]
    if (face.textureId !== null) {
      requireMappedFaceTexture(working, target.match.faceId, commandPath, index, {
        path: `${commandPath}.selector`,
        field: 'selector',
      })
    }
  }

  const changedFaceIds = new Set<string>()
  const changedTextureIds: string[] = []
  let current = working

  // Mapped faces first, in match order, through the shared fill core.
  for (const target of targets) {
    const { match } = target
    const face = current.parts[match.partIndex].mesh.faces[match.faceIndex]
    if (face.textureId === null) continue
    const textureIndex = current.textures.findIndex(
      (texture) => texture.id === face.textureId,
    )
    const painted = paintMappedFaceInDocument(
      current,
      face as MappedFace,
      textureIndex,
      target.color,
    )
    if (painted.changed) {
      current = painted.document
      changedFaceIds.add(match.faceId)
      const textureId = current.textures[textureIndex].id
      if (!changedTextureIds.includes(textureId)) changedTextureIds.push(textureId)
    }
  }

  // Solid faces grouped by part so each part's face list is rebuilt once.
  // Painting a solid face is a local override: it clears any named-material
  // assignment (even when the painted colour equals the stored baseColor,
  // because the material colour may differ from both), while mapped faces
  // keep their assignment — their texture outranks the material.
  const solidByPart = new Map<number, Map<number, Rgba>>()
  for (const target of targets) {
    const { match } = target
    const face = current.parts[match.partIndex].mesh.faces[match.faceIndex]
    if (
      face.textureId !== null ||
      (rgbaEqual(face.baseColor, target.color) && face.materialId == null)
    ) {
      continue
    }
    const byFace = solidByPart.get(match.partIndex) ?? new Map<number, Rgba>()
    byFace.set(match.faceIndex, target.color)
    solidByPart.set(match.partIndex, byFace)
  }
  if (solidByPart.size > 0) {
    current = {
      ...current,
      parts: current.parts.map((part, partIndex) => {
        const byFace = solidByPart.get(partIndex)
        if (byFace === undefined) return part
        return {
          ...part,
          mesh: {
            ...part.mesh,
            faces: part.mesh.faces.map((face, faceIndex) => {
              const color = byFace.get(faceIndex)
              if (color === undefined) return face
              changedFaceIds.add(face.id)
              return {
                ...face,
                baseColor: cloneRgba(color),
                ...(face.materialId != null ? { materialId: null } : {}),
              }
            }),
          },
        }
      }),
    }
  }

  // Affected ids are recorded in stable match order.
  for (const target of targets) {
    if (changedFaceIds.has(target.match.faceId)) {
      recordAffected(affected, 'face', target.match.faceId)
    }
  }
  for (const textureId of changedTextureIds) {
    recordAffected(affected, 'texture', textureId)
  }
  return current
}

/**
 * Normalize a bulk-paint `direction` (part-local axis). The validator
 * already rejects zero/non-finite directions; this planner-side guard
 * keeps the pure path safe on its own terms.
 */
function normalizedBulkPaintDirection(
  direction: Vec3,
  commandPath: string,
  index: number,
): Vec3 {
  const length = Math.hypot(direction.x, direction.y, direction.z)
  if (!Number.isFinite(length) || length === 0) {
    fail(
      issue(
        'invalid-gradient-direction',
        `${commandPath}.direction`,
        index,
        'direction',
        'expected a direction with finite, non-zero norm',
      ),
    )
  }
  return { x: direction.x / length, y: direction.y / length, z: direction.z / length }
}

/**
 * Per-part normalized bulk-paint parameter for every resolved face, in
 * match order. A face's centroid is the arithmetic mean of its corner
 * positions in PART-LOCAL mesh space (corner list as authored,
 * duplicates counted); its projection onto the unit direction is
 * normalized within its own part alone:
 * `u = (proj - min) / (max - min)` over that part's matched faces.
 * Zero extent (`max === min`, including a single matched face) yields
 * `u = 0.5` for all of that part's faces. Per-part normalization is the
 * defined behaviour, so neighbouring parts seam at their boundary.
 * A face with no corners or a missing vertex has no centroid and
 * rejects the whole batch with `unknown-vertex` on `selector` before
 * anything is painted.
 */
function computeBulkPaintUs(
  working: ProjectDocument,
  resolved: ResolvedFaceSelectorFace[],
  unitDirection: Vec3,
  commandPath: string,
  index: number,
): number[] {
  const us = new Array<number>(resolved.length)
  const indicesByPart = new Map<number, number[]>()
  resolved.forEach((match, targetIndex) => {
    const group = indicesByPart.get(match.partIndex) ?? []
    group.push(targetIndex)
    indicesByPart.set(match.partIndex, group)
  })

  for (const [partIndex, targetIndices] of indicesByPart) {
    const part = working.parts[partIndex]
    const vertexById = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
    )
    const projections = targetIndices.map((targetIndex) => {
      const match = resolved[targetIndex]
      const face = part.mesh.faces[match.faceIndex]
      if (face.vertexIds.length === 0) {
        fail(
          issue(
            'unknown-vertex',
            `${commandPath}.selector`,
            index,
            'selector',
            `face "${face.id}" has no corners, so it has no centroid`,
          ),
        )
      }
      let x = 0
      let y = 0
      let z = 0
      for (const vertexId of face.vertexIds) {
        const position = vertexById.get(vertexId)
        if (position === undefined) {
          fail(
            issue(
              'unknown-vertex',
              `${commandPath}.selector`,
              index,
              'selector',
              `face "${face.id}" references unknown vertex "${vertexId}"`,
            ),
          )
        }
        x += position.x
        y += position.y
        z += position.z
      }
      const count = face.vertexIds.length
      return (
        (x / count) * unitDirection.x +
        (y / count) * unitDirection.y +
        (z / count) * unitDirection.z
      )
    })

    let min = Infinity
    let max = -Infinity
    for (const projection of projections) {
      min = Math.min(min, projection)
      max = Math.max(max, projection)
    }
    const extent = max - min
    targetIndices.forEach((targetIndex, groupIndex) => {
      us[targetIndex] =
        extent === 0 ? 0.5 : (projections[groupIndex] - min) / extent
    })
  }
  return us
}

/**
 * Colour of a validated gradient at parameter `u`: clamped to the end
 * stops outside `[first.offset, last.offset]`, piecewise-linear in
 * straight RGBA channels between stops with `Math.round` per channel.
 * `u` exactly at a stop offset returns that stop's colour exactly.
 */
export function gradientColorAt(stops: readonly GradientStop[], u: number): Rgba {
  const first = stops[0]
  const last = stops[stops.length - 1]
  if (u <= first.offset) return cloneRgba(first.color)
  if (u >= last.offset) return cloneRgba(last.color)
  for (let stopIndex = 0; stopIndex < stops.length - 1; stopIndex += 1) {
    const a = stops[stopIndex]
    const b = stops[stopIndex + 1]
    if (u < a.offset || u > b.offset) continue
    if (u === a.offset) return cloneRgba(a.color)
    if (u === b.offset) return cloneRgba(b.color)
    const fraction = (u - a.offset) / (b.offset - a.offset)
    return [
      Math.round(a.color[0] + (b.color[0] - a.color[0]) * fraction),
      Math.round(a.color[1] + (b.color[1] - a.color[1]) * fraction),
      Math.round(a.color[2] + (b.color[2] - a.color[2]) * fraction),
      Math.round(a.color[3] + (b.color[3] - a.color[3]) * fraction),
    ]
  }
  return cloneRgba(last.color)
}

/**
 * `paint-gradient`: compute every matched face's colour from its
 * per-part part-local `u` BEFORE painting, then apply all colours
 * through the shared bulk core. Resolution, cap, centroid/direction
 * failures, locks and mapped-face validity all preflight before any
 * paint, so a failure leaves the committed document untouched.
 */
function applyPaintGradient(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'paint-gradient' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const resolved = resolveSelectorCapped(working, command.selector, commandPath, index)
  const unitDirection = normalizedBulkPaintDirection(command.direction, commandPath, index)
  const us = computeBulkPaintUs(working, resolved, unitDirection, commandPath, index)
  return applyBulkPaint(
    working,
    resolved.map((match, targetIndex) => ({
      match,
      color: gradientColorAt(command.stops, us[targetIndex]),
    })),
    index,
    viewState,
    affected,
  )
}

/**
 * `paint-stripes`: `stripeIndex = floor((u + phase) / period) mod
 * colors.length` per matched face (exact period multiples take the
 * higher stripe), computed for every face before painting through the
 * shared bulk core. `u` is the same per-part part-local parameter as
 * `paint-gradient`; `phase` defaults to 0.
 */
function applyPaintStripes(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'paint-stripes' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const resolved = resolveSelectorCapped(working, command.selector, commandPath, index)
  const unitDirection = normalizedBulkPaintDirection(command.direction, commandPath, index)
  const us = computeBulkPaintUs(working, resolved, unitDirection, commandPath, index)
  const phase = command.phase ?? 0
  // Degenerate single band: period 1 with phase 0 spans the whole closed
  // u range, so every face — including the u=1 endpoint, where the floor
  // formula would advance one stripe — takes colors[0].
  const singleBand = command.period === 1 && phase === 0
  return applyBulkPaint(
    working,
    resolved.map((match, targetIndex) => {
      const stripeIndex = singleBand
        ? 0
        : Math.floor((us[targetIndex] + phase) / command.period) % command.colors.length
      return { match, color: cloneRgba(command.colors[stripeIndex]) }
    }),
    index,
    viewState,
    affected,
  )
}

/** Named materials of the working document; absence means an empty list. */
function workingMaterials(working: ProjectDocument) {
  return working.materials ?? []
}

function requireMaterial(
  working: ProjectDocument,
  materialId: string,
  commandPath: string,
  index: number,
): NonNullable<ProjectDocument['materials']>[number] {
  const material = workingMaterials(working).find(
    (candidate) => candidate.id === materialId,
  )
  if (material === undefined) {
    fail(
      issue(
        'unknown-material',
        `${commandPath}.materialId`,
        index,
        'materialId',
        `unknown material "${materialId}"`,
      ),
    )
  }
  return material
}

/**
 * `create-material`: append one named material at a caller-supplied stable
 * id. A duplicate id rejects with `duplicate-material`; nothing is created.
 * Thin wrapper over the shared pure op in `materialOps` (M6).
 */
function applyCreateMaterial(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'create-material' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const result = createMaterialDocument(working, {
    id: command.materialId,
    name: command.name,
    color: command.color,
    unlit: command.unlit,
    emissive: command.emissive,
    emissiveStrength: command.emissiveStrength,
    mapTint: command.mapTint,
    alphaMode: command.alphaMode,
    alphaCutoff: command.alphaCutoff,
    metallic: command.metallic,
    roughness: command.roughness,
    doubleSided: command.doubleSided,
  })
  if (!result.ok) {
    fail(issue(result.code, `${commandPath}.${result.field}`, index, result.field, result.message))
  }
  recordAffected(affected, 'material', command.materialId)
  return result.document
}

/**
 * `save-camera`: append one named camera record at a caller-supplied
 * stable id (R06). Pose/lens validity is enforced by the DSL
 * validator; a duplicate camera id rejects with `duplicate-id` and
 * nothing is saved.
 */
function applySaveCamera(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'save-camera' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const cameras = working.cameras ?? []
  const existingIndex = cameras.findIndex(
    (camera) => camera.id === command.cameraId,
  )
  if (command.remove === true) {
    if (existingIndex === -1) {
      fail(
        issue(
          'unknown-camera',
          `${commandPath}.cameraId`,
          index,
          'cameraId',
          `unknown camera "${command.cameraId}"`,
        ),
      )
    }
    recordAffected(affected, 'camera', command.cameraId)
    const withoutRecord: ProjectDocument = {
      ...working,
      cameras: cameras.filter((camera) => camera.id !== command.cameraId),
    }
    // Removing the startup camera restores legacy startup (R08).
    return withoutRecord.presentation?.defaultCameraId === command.cameraId
      ? patchProjectPresentation(withoutRecord, { defaultCameraId: null })
      : withoutRecord
  }
  if (existingIndex === -1 && command.replace === true) {
    fail(
      issue(
        'unknown-camera',
        `${commandPath}.cameraId`,
        index,
        'cameraId',
        `unknown camera "${command.cameraId}"`,
      ),
    )
  }
  if (existingIndex !== -1 && command.replace !== true) {
    fail(
      issue(
        'duplicate-id',
        `${commandPath}.cameraId`,
        index,
        'cameraId',
        `duplicate camera id "${command.cameraId}"`,
      ),
    )
  }
  const record = cloneNamedCameraRecord({
    id: command.cameraId,
    name: command.name!,
    position: command.position!,
    target: command.target!,
    ...(command.up === undefined ? {} : { up: command.up }),
    ...(command.projection === undefined ? {} : { projection: command.projection }),
    ...(command.fovDegrees === undefined ? {} : { fovDegrees: command.fovDegrees }),
    ...(command.orthoHeight === undefined ? {} : { orthoHeight: command.orthoHeight }),
  })
  recordAffected(affected, 'camera', command.cameraId)
  if (existingIndex === -1) {
    return { ...working, cameras: [...cameras, record] }
  }
  return {
    ...working,
    cameras: cameras.map((camera, cameraIndex) =>
      cameraIndex === existingIndex ? record : camera,
    ),
  }
}

/**
 * `set-presentation`: patch project presentation defaults (R12).
 * Omitted fields preserve; explicit null clears that field; clearing
 * every field removes the presentation record entirely. No-op when
 * the patch changes nothing.
 */
function applySetPresentation(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-presentation' }>,
  index: number,
): ProjectDocument {
  // Startup camera must name an existing record (R08); null clears it.
  if (
    command.defaultCameraId !== undefined &&
    command.defaultCameraId !== null &&
    !(working.cameras ?? []).some(
      (camera) => camera.id === command.defaultCameraId,
    )
  ) {
    fail(
      issue(
        'unknown-camera',
        `commands[${index}].defaultCameraId`,
        index,
        'defaultCameraId',
        `unknown camera "${command.defaultCameraId}"`,
      ),
    )
  }
  const candidate = patchProjectPresentation(working, command)
  // M02 cross-field: camera space requires a directional in the candidate
  // (existing or supplied this patch). patchProjectPresentation already
  // canonicalizes world/null to absent, clears space when directional is
  // cleared without a space, and inherits space for a new directional.
  if (
    candidate.presentation?.directionSpace === 'camera' &&
    candidate.presentation.directional === undefined
  ) {
    fail(
      issue(
        'invalid-presentation',
        `commands[${index}].directionSpace`,
        index,
        'directionSpace',
        'camera direction space requires an authored directional light',
      ),
    )
  }
  return candidate
}

/**
 * `update-material`: patch name/colour/appearance fields of one material.
 * Omitted fields preserve; explicit null resets that field. Every
 * assigned face resolves through the shared resolvers, so no face
 * record changes. Locked dependent parts reject; identical is a no-op.
 * Thin wrapper over the shared pure op in `materialOps` (M6).
 */
function applyUpdateMaterial(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'update-material' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  requireMaterial(working, command.materialId, commandPath, index)
  const result = patchMaterialDocument(
    working,
    command.materialId,
    {
      name: command.name,
      color: command.color,
      unlit: command.unlit,
      emissive: command.emissive,
      emissiveStrength: command.emissiveStrength,
      mapTint: command.mapTint,
      alphaMode: command.alphaMode,
      alphaCutoff: command.alphaCutoff,
      metallic: command.metallic,
      roughness: command.roughness,
      doubleSided: command.doubleSided,
    },
    viewState.lockedPartIds,
  )
  if (!result.ok) {
    fail(issue(result.code, `${commandPath}.${result.field}`, index, result.field, result.message))
  }
  if (!result.changed) {
    return working
  }
  recordAffected(affected, 'material', command.materialId)
  return result.document
}

/**
 * `delete-material`: remove one material. Rejects with `material-in-use`
 * while any face still references it — detach those faces first.
 */
function applyDeleteMaterial(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'delete-material' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  requireMaterial(working, command.materialId, commandPath, index)
  const referencing = working.parts.some((part) =>
    part.mesh.faces.some((face) => face.materialId === command.materialId),
  )
  if (referencing) {
    fail(
      issue(
        'material-in-use',
        `${commandPath}.materialId`,
        index,
        'materialId',
        `material "${command.materialId}" is still assigned to faces; detach them first`,
      ),
    )
  }
  recordAffected(affected, 'material', command.materialId)
  return {
    ...working,
    materials: workingMaterials(working).filter(
      (candidate) => candidate.id !== command.materialId,
    ),
  }
}

/**
 * Shared assign/detach core: resolve the selector under the shared cap,
 * preflight every matched part's lock before rebuilding anything, then set
 * (assign) or clear (detach) `materialId` on the matched faces. Faces
 * already in the target state are untouched and record no affected ids, so
 * an empty match is a no-op. Affected face ids record in match order.
 */
function applyAssignOrDetachMaterial(
  working: ProjectDocument,
  selector: FaceSelector,
  materialId: string | null,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const resolved = resolveSelectorCapped(working, selector, commandPath, index)

  for (const match of resolved) {
    requireUnlocked(
      faceLockedBlock(working, match.faceId, viewState),
      commandPath,
      index,
      'selector',
    )
  }

  const targets: MaterialFaceTarget[] = resolved.map((match) => ({
    partIndex: match.partIndex,
    faceIndex: match.faceIndex,
    faceId: match.faceId,
  }))
  return assignMaterialToFaceTargets(working, targets, materialId, affected)
}

/** One resolved face target for the shared material assignment core. */
interface MaterialFaceTarget {
  partIndex: number
  faceIndex: number
  faceId: string
}

/**
 * Shared material assignment core (assign-material, detach-material and
 * bulk-edit-parts): set `materialId` on the listed faces, skip unchanged
 * faces without recording them, and report changed faces once in target
 * order. Callers preflight locks before calling.
 */
function assignMaterialToFaceTargets(
  working: ProjectDocument,
  targets: readonly MaterialFaceTarget[],
  materialId: string | null,
  affected: MutableAffected,
): ProjectDocument {
  const changedFaceIds = new Set<string>()
  const byPart = new Map<number, Set<number>>()
  for (const target of targets) {
    const face = working.parts[target.partIndex].mesh.faces[target.faceIndex]
    if ((face.materialId ?? null) === materialId) continue
    const indices = byPart.get(target.partIndex) ?? new Set<number>()
    indices.add(target.faceIndex)
    byPart.set(target.partIndex, indices)
    changedFaceIds.add(target.faceId)
  }
  if (changedFaceIds.size === 0) {
    return working
  }

  for (const target of targets) {
    if (changedFaceIds.has(target.faceId)) {
      recordAffected(affected, 'face', target.faceId)
    }
  }

  return {
    ...working,
    parts: working.parts.map((part, partIndex) => {
      const indices = byPart.get(partIndex)
      if (indices === undefined) return part
      return {
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face, faceIndex) =>
            indices.has(faceIndex) ? { ...face, materialId } : face,
          ),
        },
      }
    }),
  }
}

/**
 * `assign-material`: set the named material on every selector-matched face
 * (solid or mapped). The material must exist (checked before resolution,
 * so an unknown id rejects untouched); caps and locks behave exactly as
 * `recolor-faces`. See the appearance precedence on
 * `resolveFaceAppearanceColor`.
 */
function applyAssignMaterial(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'assign-material' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  requireMaterial(working, command.materialId, `commands[${index}]`, index)
  return applyAssignOrDetachMaterial(
    working,
    command.selector,
    command.materialId,
    index,
    viewState,
    affected,
  )
}

/** `detach-material`: clear assignments on every selector-matched face. */
function applyDetachMaterial(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'detach-material' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  return applyAssignOrDetachMaterial(
    working,
    command.selector,
    null,
    index,
    viewState,
    affected,
  )
}

/**
 * Allocate one solid face on the shared atlas. An existing mapping is a no-op,
 * and an allocator failure becomes the structured paint-allocation-failed
 * result on `faceId` without exposing internal messages.
 */
function applyMakeFacePaintable(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'make-face-paintable' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const target = resolveFaceTarget(working, command, commandPath, index)
  const located = locateFace(working, target.faceId)
  if (located === null) {
    fail(
      issue(
        'unknown-face',
        target.path,
        index,
        target.field,
        `unknown face "${target.faceId}"`,
      ),
    )
  }

  if (located.face.textureId !== null) {
    return working
  }

  // Allocating a paint region rewrites the face's mapping, so the
  // owning part's lock blocks it like any other paint change.
  requireUnlocked(
    faceLockedBlock(working, located.face.id, viewState),
    commandPath,
    index,
    target.field,
  )

  const part = working.parts[located.partIndex]
  let allocated
  try {
    allocated = allocateUv(working, part.id, [located.face.id])
  } catch (error) {
    if (error instanceof PaintAllocationError) {
      fail(
        issue(
          'paint-allocation-failed',
          target.path,
          index,
          target.field,
          `could not allocate a paint region for face "${target.faceId}"`,
        ),
      )
    }
    throw error
  }

  const allocation = allocated.allocations[0]
  if (allocation === undefined) {
    throw new Error('allocation returned no result for a single face')
  }

  recordAffected(affected, 'face', allocation.faceId)
  recordAffected(affected, 'texture', allocation.textureId)
  return allocated.document
}

/** Fail an image-space endpoint outside the actual candidate texture. */
function requireImageEndpointInsideTexture(
  point: PixelPoint,
  field: 'start' | 'end',
  texture: { width: number; height: number },
  commandPath: string,
  index: number,
): void {
  for (const axis of ['x', 'y'] as const) {
    const limit = axis === 'x' ? texture.width : texture.height
    const value = point[axis]
    if (!Number.isSafeInteger(value) || value < 0 || value >= limit) {
      fail(
        issue(
          'invalid-pixel-coordinate',
          `${commandPath}.${field}.${axis}`,
          index,
          field,
          `${field}.${axis} ${value} is outside the ${texture.width} x ${texture.height} texture`,
        ),
      )
    }
  }
}

/**
 * Map a normalized face-space point into the resolved paint bounds. The origin
 * plus rounded offset includes the far edge; a one-texel dimension therefore
 * resolves to its sole texel.
 */
function mapFaceEndpoint(
  point: PixelPoint,
  bounds: { x: number; y: number; width: number; height: number },
): PixelPoint {
  return {
    x: bounds.x + Math.round(point.x * (bounds.width - 1)),
    y: bounds.y + Math.round(point.y * (bounds.height - 1)),
  }
}

function applyDrawFaceShape(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'draw-face-shape' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const target = resolveFaceTarget(working, command, commandPath, index)
  const { face, textureIndex } = requireMappedFaceTexture(
    working,
    target.faceId,
    commandPath,
    index,
    { path: target.path, field: target.field },
  )
  requireUnlocked(
    faceLockedBlock(working, face.id, viewState),
    commandPath,
    index,
    target.field,
  )
  const texture = working.textures[textureIndex]

  let start: PixelPoint
  let end: PixelPoint
  if ((command.space ?? 'image') === 'image') {
    requireImageEndpointInsideTexture(
      command.start,
      'start',
      texture,
      commandPath,
      index,
    )
    requireImageEndpointInsideTexture(
      command.end,
      'end',
      texture,
      commandPath,
      index,
    )
    start = { x: command.start.x, y: command.start.y }
    end = { x: command.end.x, y: command.end.y }
  } else {
    const bounds = facePaintBounds(texture, face)
    if (bounds === null) {
      return working
    }
    start = mapFaceEndpoint(command.start, bounds)
    end = mapFaceEndpoint(command.end, bounds)
  }

  const painted = drawShapePixels(texture, face, {
    kind: command.kind,
    start,
    end,
    color: command.color,
  })
  if (!painted.changed) {
    return working
  }

  recordAffected(affected, 'face', face.id)
  recordAffected(affected, 'texture', texture.id)

  return {
    ...working,
    textures: working.textures.map((candidate, candidateIndex) =>
      candidateIndex === textureIndex
        ? { ...candidate, pixels: painted.pixels }
        : candidate,
    ),
  }
}

/**
 * Exact candidate texel visits one resolved shape costs the rasterizer
 * (P01 budget): outline shapes visit every Bresenham point per edge,
 * filled shapes visit every texel of the rect clipped to the paint
 * bounds — overdraw counted per shape, matching the kernel loops.
 */
function drawShapeCandidateVisits(
  kind: DrawFaceShapeKind,
  start: PixelPoint,
  end: PixelPoint,
  bounds: { x: number; y: number; width: number; height: number } | null,
): number {
  const dx = Math.abs(end.x - start.x)
  const dy = Math.abs(end.y - start.y)
  if (kind === 'line') {
    return Math.max(dx, dy) + 1
  }
  if (kind === 'rectangle') {
    return 2 * (dx + 1) + 2 * (dy + 1)
  }
  if (bounds === null) {
    return 0
  }
  const left = Math.max(Math.min(start.x, end.x), bounds.x)
  const right = Math.min(Math.max(start.x, end.x), bounds.x + bounds.width - 1)
  const top = Math.max(Math.min(start.y, end.y), bounds.y)
  const bottom = Math.min(Math.max(start.y, end.y), bounds.y + bounds.height - 1)
  return Math.max(0, right - left + 1) * Math.max(0, bottom - top + 1)
}

/**
 * `draw-face-shapes` (P01): paint up to 256 ordered shapes onto one face
 * through the shared `drawShapePixels` kernel. Every shape's endpoints
 * and the summed candidate-texel budget preflight before the first
 * texel is written (indexed failures), so an invalid or over-budget
 * shape discards the whole command with no pixels changed.
 */
function applyDrawFaceShapes(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'draw-face-shapes' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const target = resolveFaceTarget(working, command, commandPath, index)
  const { face, textureIndex } = requireMappedFaceTexture(
    working,
    target.faceId,
    commandPath,
    index,
    { path: target.path, field: target.field },
  )
  requireUnlocked(
    faceLockedBlock(working, face.id, viewState),
    commandPath,
    index,
    target.field,
  )
  const texture = working.textures[textureIndex]
  const paintBounds = facePaintBounds(texture, face)

  // Preflight: resolve every endpoint and total the raster cost before
  // writing anything (indexed by shape).
  const resolved: Array<{
    kind: DrawFaceShapeKind
    start: PixelPoint
    end: PixelPoint
    color: Rgba
  }> = []
  let candidateVisits = 0
  command.shapes.forEach((shape, shapeIndex) => {
    const entryPath = `${commandPath}.shapes[${shapeIndex}]`
    let start: PixelPoint
    let end: PixelPoint
    if ((shape.space ?? 'image') === 'image') {
      requireImageEndpointInsideTexture(shape.start, 'start', texture, entryPath, index)
      requireImageEndpointInsideTexture(shape.end, 'end', texture, entryPath, index)
      start = { x: shape.start.x, y: shape.start.y }
      end = { x: shape.end.x, y: shape.end.y }
    } else {
      if (paintBounds === null) {
        // Mirrors the single-shape no-op for unmappable face coverage.
        return
      }
      start = mapFaceEndpoint(shape.start, paintBounds)
      end = mapFaceEndpoint(shape.end, paintBounds)
    }
    candidateVisits += drawShapeCandidateVisits(shape.kind, start, end, paintBounds)
    resolved.push({ kind: shape.kind, start, end, color: shape.color })
  })
  if (candidateVisits > MAX_DRAW_FACE_SHAPE_TEXEL_VISITS) {
    fail(
      issue(
        'paint-cost-exceeded',
        `${commandPath}.shapes`,
        index,
        'shapes',
        `draw-face-shapes candidate texel visits ${candidateVisits} exceed the ${MAX_DRAW_FACE_SHAPE_TEXEL_VISITS} budget`,
      ),
    )
  }

  let current = texture
  let changed = false
  for (const shape of resolved) {
    const painted = drawShapePixels(current, face, shape)
    if (painted.changed) {
      changed = true
      current = { ...current, pixels: painted.pixels }
    }
  }
  if (!changed) {
    return working
  }
  recordAffected(affected, 'face', face.id)
  recordAffected(affected, 'texture', texture.id)
  return {
    ...working,
    textures: working.textures.map((candidate, candidateIndex) =>
      candidateIndex === textureIndex ? current : candidate,
    ),
  }
}

/**
 * Resolve one relief-target paint page or reject `missing-texture`.
 * Relief commands name pages directly (7t3.8), never pixel payloads.
 */
function requireReliefTexture(
  working: ProjectDocument,
  textureId: string,
  commandPath: string,
  index: number,
): { textureIndex: number } {
  const textureIndex = working.textures.findIndex(
    (candidate) => candidate.id === textureId,
  )
  if (textureIndex === -1) {
    fail(
      issue(
        'missing-texture',
        `${commandPath}.textureId`,
        index,
        'textureId',
        `unknown paint page "${textureId}"`,
      ),
    )
  }
  return { textureIndex }
}

/**
 * Shared-page guard for relief edits (7t3.8): a page mapped into any
 * locked or hidden part rejects the whole command untouched, mirroring
 * the pinned Paint-session rule that protected parts are never edited
 * through a shared page.
 */
function requireReliefPageUnlocked(
  working: ProjectDocument,
  textureId: string,
  commandPath: string,
  index: number,
  viewState: PartViewState,
  field = 'textureId',
): void {
  requireUnlocked(
    texturePageLockedBlock(working, textureId, viewState),
    commandPath,
    index,
    field,
  )
}

/**
 * `generate-height-from-paint` (7t3.8): seed editable height from the
 * page colour through the shared editor seed (`previewHeightSeed`),
 * bounded by MAX_RELIEF_TEXELS_PER_COMMAND in-scope texels. The seed
 * preview runs on the working copy only; an over-budget or invalid
 * scope rejects before anything is published.
 */
function applyGenerateHeightFromPaint(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'generate-height-from-paint' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const { textureIndex } = requireReliefTexture(
    working,
    command.textureId,
    commandPath,
    index,
  )
  requireReliefPageUnlocked(working, command.textureId, commandPath, index, viewState)

  const scope =
    command.scope === 'page'
      ? ({ kind: 'page' } as const)
      : command.scope === 'face'
        ? ({ kind: 'face', faceId: command.faceId! } as const)
        : ({ kind: 'rect', rect: { ...command.rect! } } as const)

  let preview: ReturnType<typeof previewHeightSeed>
  try {
    preview = previewHeightSeed(working, {
      textureId: command.textureId,
      scope,
      invert: command.invert === true,
    })
  } catch (error) {
    fail(
      issue(
        'invalid-relief-scope',
        `${commandPath}.scope`,
        index,
        'scope',
        error instanceof Error ? error.message : String(error),
      ),
    )
  }
  const inScopeTexels =
    preview.summary.texelCount + preview.summary.transparentCount
  if (inScopeTexels > MAX_RELIEF_TEXELS_PER_COMMAND) {
    fail(
      issue(
        'relief-edit-too-large',
        `${commandPath}.scope`,
        index,
        'scope',
        `generate-height-from-paint scope covers ${inScopeTexels} texels, exceeding the ${MAX_RELIEF_TEXELS_PER_COMMAND} per-command relief bound; split the page into smaller rect scopes`,
      ),
    )
  }

  let result = preview.document
  if (command.strength !== undefined) {
    result = setNormalMapStrength(result, command.textureId, command.strength)
  }
  const previous = working.textures[textureIndex]!.normalMap
  const next = result.textures[textureIndex]!.normalMap
  if (
    previous?.kind === 'height' &&
    next?.kind === 'height' &&
    previous.enabled === next.enabled &&
    previous.strength === next.strength &&
    previous.sourceBytes.length === next.sourceBytes.length &&
    previous.sourceBytes.every((byte, offset) => byte === next.sourceBytes[offset])
  ) {
    return working
  }
  recordAffected(affected, 'texture', command.textureId)
  if (preview.summary.faceId !== null) {
    recordAffected(affected, 'face', preview.summary.faceId)
  }
  return result
}

/**
 * `draw-height-shape` (7t3.8): paint one bounded grayscale height shape
 * through the shared height-shape rasterizer. A flat page gains a
 * neutral height layer first; a PNG-normal page rejects. Candidate
 * visits preflight against MAX_RELIEF_TEXELS_PER_COMMAND.
 */
function applyDrawHeightShape(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'draw-height-shape' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const target = resolveFaceTarget(working, command, commandPath, index)
  const { face, textureIndex } = requireMappedFaceTexture(
    working,
    target.faceId,
    commandPath,
    index,
    { path: target.path, field: target.field },
  )
  const texture = working.textures[textureIndex]!
  requireReliefPageUnlocked(
    working,
    texture.id,
    commandPath,
    index,
    viewState,
    target.field,
  )
  const bounds = facePaintBounds(texture, face)

  let start: PixelPoint
  let end: PixelPoint
  if ((command.space ?? 'image') === 'image') {
    requireImageEndpointInsideTexture(command.start, 'start', texture, commandPath, index)
    requireImageEndpointInsideTexture(command.end, 'end', texture, commandPath, index)
    start = { x: command.start.x, y: command.start.y }
    end = { x: command.end.x, y: command.end.y }
  } else {
    if (bounds === null) {
      return working
    }
    start = mapFaceEndpoint(command.start, bounds)
    end = mapFaceEndpoint(command.end, bounds)
  }

  const candidateVisits = drawShapeCandidateVisits(command.kind, start, end, bounds)
  if (candidateVisits > MAX_RELIEF_TEXELS_PER_COMMAND) {
    fail(
      issue(
        'relief-edit-too-large',
        `${commandPath}.kind`,
        index,
        'kind',
        `draw-height-shape candidate texel visits ${candidateVisits} exceed the ${MAX_RELIEF_TEXELS_PER_COMMAND} per-command relief bound; split the shape into smaller regions`,
      ),
    )
  }

  if (texture.normalMap?.kind === 'png') {
    fail(
      issue(
        'missing-relief',
        target.path,
        index,
        target.field,
        `paint page "${texture.id}" carries an imported PNG normal map, not editable height; send remove-relief or generate-height-from-paint before draw-height-shape`,
      ),
    )
  }

  const created = texture.normalMap === undefined
  const base = created ? createHeightMap(working, texture.id) : working
  const baseTexture = base.textures[textureIndex]!
  const painted = drawHeightShapePixels(baseTexture, face, {
    kind: command.kind,
    start,
    end,
    value: command.value,
  })
  if (!painted.changed || painted.pixels === null) {
    if (!created) {
      return working
    }
    recordAffected(affected, 'face', face.id)
    recordAffected(affected, 'texture', texture.id)
    return base
  }
  recordAffected(affected, 'face', face.id)
  recordAffected(affected, 'texture', texture.id)
  return withHeightPixels(base, texture.id, painted.pixels)
}

/**
 * `set-relief-strength` (7t3.8): strength-only edit on one page layer.
 */
function applySetReliefStrength(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-relief-strength' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const { textureIndex } = requireReliefTexture(
    working,
    command.textureId,
    commandPath,
    index,
  )
  requireReliefPageUnlocked(working, command.textureId, commandPath, index, viewState)
  const layer = working.textures[textureIndex]!.normalMap
  if (layer === undefined) {
    fail(
      issue(
        'missing-relief',
        `${commandPath}.textureId`,
        index,
        'textureId',
        `paint page "${command.textureId}" has no relief layer to restyle; generate height or import a normal map first`,
      ),
    )
  }
  if (layer.strength === command.strength) {
    return working
  }
  recordAffected(affected, 'texture', command.textureId)
  return setNormalMapStrength(working, command.textureId, command.strength)
}

/**
 * `set-relief-enabled` (7t3.8): enable/disable one page layer.
 */
function applySetReliefEnabled(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-relief-enabled' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const { textureIndex } = requireReliefTexture(
    working,
    command.textureId,
    commandPath,
    index,
  )
  requireReliefPageUnlocked(working, command.textureId, commandPath, index, viewState)
  const layer = working.textures[textureIndex]!.normalMap
  if (layer === undefined) {
    fail(
      issue(
        'missing-relief',
        `${commandPath}.textureId`,
        index,
        'textureId',
        `paint page "${command.textureId}" has no relief layer to ${
          command.enabled ? 'enable' : 'disable'
        }`,
      ),
    )
  }
  if (layer.enabled === command.enabled) {
    return working
  }
  recordAffected(affected, 'texture', command.textureId)
  return setNormalMapEnabled(working, command.textureId, command.enabled)
}

/**
 * `remove-relief` (7t3.8): drop one page layer (absent layer = no-op).
 */
function applyRemoveRelief(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'remove-relief' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const { textureIndex } = requireReliefTexture(
    working,
    command.textureId,
    commandPath,
    index,
  )
  requireReliefPageUnlocked(working, command.textureId, commandPath, index, viewState)
  if (working.textures[textureIndex]!.normalMap === undefined) {
    return working
  }
  recordAffected(affected, 'texture', command.textureId)
  return removeNormalMap(working, command.textureId)
}

/**
 * `paint-pattern` (P02): expand the window-grid pattern onto the
 * resolved mapped faces through the shared shape rasterizer. Targets are
 * explicit — one faceId/faceRef, or a bounded selector resolving to at
 * most MAX_PAINT_PATTERN_FACES faces — and every member preflights
 * (unlocked, mapped) plus the summed candidate-texel budget before any
 * texel is written, so a locked or unmapped member aborts all writes.
 * Panes are centred in each grid cell; only cells whose
 * (column+row+phase) parity is even are filled.
 */
function applyPaintPattern(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'paint-pattern' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const columns = command.columns ?? 2
  const rows = command.rows ?? columns
  const phase = command.phase ?? 0

  interface PatternMember {
    faceId: string
    reportPath: string
    reportField: string
  }
  let members: PatternMember[]
  if (command.selector !== undefined) {
    const matches = resolveFaceSelector(working, command.selector, commandPath, index)
    if (matches.length > MAX_PAINT_PATTERN_FACES) {
      fail(
        issue(
          'face-selector-too-large',
          `${commandPath}.selector`,
          index,
          'selector',
          `selector matched ${matches.length} faces, exceeding the cap of ${MAX_PAINT_PATTERN_FACES}`,
        ),
      )
    }
    members = matches.map((match) => ({
      faceId: match.faceId,
      reportPath: `${commandPath}.selector`,
      reportField: 'selector',
    }))
  } else {
    const target = resolveFaceTarget(working, command, commandPath, index)
    members = [{
      faceId: target.faceId,
      reportPath: target.path,
      reportField: target.field,
    }]
  }
  if (members.length === 0) {
    return working
  }

  // Preflight every member and total the raster cost before painting.
  interface ResolvedPatternFace {
    face: MappedFace
    textureIndex: number
    shapes: Array<{ start: PixelPoint; end: PixelPoint; kind?: DrawFaceShapeKind }>
  }
  const resolved: ResolvedPatternFace[] = []
  let candidateVisits = 0
  for (const member of members) {
    requireUnlocked(
      faceLockedBlock(working, member.faceId, viewState),
      commandPath,
      index,
      member.reportField,
    )
    const { face, textureIndex } = requireMappedFaceTexture(
      working,
      member.faceId,
      commandPath,
      index,
      { path: member.reportPath, field: member.reportField },
    )
    const texture = working.textures[textureIndex]
    const bounds = facePaintBounds(texture, face)
    const shapes: ResolvedPatternFace['shapes'] = []
    if (bounds !== null && (command.pattern === 'hazard-bands' || command.pattern === 'dotted-lights')) {
      for (const shape of paintPeriodicShapes(bounds, command)) {
        candidateVisits += drawShapeCandidateVisits(shape.kind, shape.start, shape.end, bounds)
        if (candidateVisits > MAX_DRAW_FACE_SHAPE_TEXEL_VISITS) {
          fail(
            issue(
              'paint-cost-exceeded',
              `${commandPath}.pattern`,
              index,
              'pattern',
              `paint-pattern candidate texel visits exceed the ${MAX_DRAW_FACE_SHAPE_TEXEL_VISITS} budget`,
            ),
          )
        }
        shapes.push(shape)
      }
    } else if (bounds !== null && command.pattern !== 'window-grid') {
      for (const shape of paintSlatShapes(bounds, command)) {
        candidateVisits += drawShapeCandidateVisits('filled-rectangle', shape.start, shape.end, bounds)
        if (candidateVisits > MAX_DRAW_FACE_SHAPE_TEXEL_VISITS) {
          fail(
            issue(
              'paint-cost-exceeded',
              `${commandPath}.pattern`,
              index,
              'pattern',
              `paint-pattern candidate texel visits exceed the ${MAX_DRAW_FACE_SHAPE_TEXEL_VISITS} budget`,
            ),
          )
        }
        shapes.push(shape)
      }
    } else if (bounds !== null) {
      for (let row = 0; row < rows; row += 1) {
        for (let column = 0; column < columns; column += 1) {
          if ((column + row + phase) % 2 !== 0) continue
          const start = mapFaceEndpoint({
            x: (column + 0.25) / columns,
            y: (row + 0.25) / rows,
          }, bounds)
          const end = mapFaceEndpoint({
            x: (column + 0.75) / columns,
            y: (row + 0.75) / rows,
          }, bounds)
          candidateVisits += drawShapeCandidateVisits('filled-rectangle', start, end, bounds)
          if (candidateVisits > MAX_DRAW_FACE_SHAPE_TEXEL_VISITS) {
            fail(
              issue(
                'paint-cost-exceeded',
                `${commandPath}.pattern`,
                index,
                'pattern',
                `paint-pattern candidate texel visits exceed the ${MAX_DRAW_FACE_SHAPE_TEXEL_VISITS} budget`,
              ),
            )
          }
          shapes.push({ start, end })
        }
      }
    }
    resolved.push({ face, textureIndex, shapes })
  }

  // Paint in member order through the shared kernel, chaining the
  // copy-on-write texture record per texture so faces sharing a page
  // compose without ever mutating the committed record.
  const currentByTexture = new Map<number, ProjectDocument['textures'][number]>()
  const changedFaceIds: string[] = []
  for (const target of resolved) {
    let changed = false
    let current = currentByTexture.get(target.textureIndex)
      ?? working.textures[target.textureIndex]
    for (const shape of target.shapes) {
      const painted = drawShapePixels(current, target.face, {
        kind: shape.kind ?? 'filled-rectangle',
        start: shape.start,
        end: shape.end,
        color: command.color,
      })
      if (painted.changed) {
        changed = true
        current = { ...current, pixels: painted.pixels }
      }
    }
    if (changed) {
      currentByTexture.set(target.textureIndex, current)
      changedFaceIds.push(target.face.id)
    }
  }
  if (changedFaceIds.length === 0) {
    return working
  }
  for (const faceId of changedFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  for (const textureIndex of [...currentByTexture.keys()].sort((a, b) => a - b)) {
    recordAffected(affected, 'texture', working.textures[textureIndex].id)
  }
  return {
    ...working,
    textures: working.textures.map((candidate, candidateIndex) =>
      currentByTexture.get(candidateIndex) ?? candidate,
    ),
  }
}

/**
 * Expand a vent/grille slat pattern (P04) into filled-rectangle texel
 * shapes over one face's paint bounds: alternating painted bands and
 * gaps with period `pitch` (painted thickness ceil(pitch/2)) along the
 * chosen axis, perpendicular cross bars when `cross` is set (default:
 * grille crosses, vent does not), and an optional border frame of
 * thickness max(1, floor(pitch/4)). Order: primary slats, cross bars,
 * border — all one colour, so overdraw order is only mechanical.
 */
function paintSlatShapes(
  bounds: { x: number; y: number; width: number; height: number },
  command: Pick<Extract<EditCommand, { type: 'paint-pattern' }>, 'pattern' | 'pitch' | 'axis' | 'border' | 'cross'>,
): Array<{ start: PixelPoint; end: PixelPoint }> {
  const pitch = command.pitch ?? 16
  const thickness = Math.ceil(pitch / 2)
  const horizontal = (command.axis ?? 'horizontal') === 'horizontal'
  const cross = command.cross ?? command.pattern === 'grille'
  const shapes: Array<{ start: PixelPoint; end: PixelPoint }> = []
  const right = bounds.x + bounds.width - 1
  const bottom = bounds.y + bounds.height - 1
  const bands = (alongHorizontal: boolean): void => {
    if (alongHorizontal) {
      for (let y = bounds.y; y <= bottom; y += pitch) {
        shapes.push({
          start: { x: bounds.x, y },
          end: { x: right, y: Math.min(y + thickness - 1, bottom) },
        })
      }
    } else {
      for (let x = bounds.x; x <= right; x += pitch) {
        shapes.push({
          start: { x, y: bounds.y },
          end: { x: Math.min(x + thickness - 1, right), y: bottom },
        })
      }
    }
  }
  bands(horizontal)
  if (cross) {
    bands(!horizontal)
  }
  if (command.border === true) {
    const frame = Math.max(1, Math.floor(pitch / 4))
    shapes.push(
      { start: { x: bounds.x, y: bounds.y }, end: { x: right, y: Math.min(bounds.y + frame - 1, bottom) } },
      { start: { x: bounds.x, y: Math.max(bottom - frame + 1, bounds.y) }, end: { x: right, y: bottom } },
      { start: { x: bounds.x, y: bounds.y }, end: { x: Math.min(bounds.x + frame - 1, right), y: bottom } },
      { start: { x: Math.max(right - frame + 1, bounds.x), y: bounds.y }, end: { x: right, y: bottom } },
    )
  }
  return shapes
}

/**
 * Expand the shared periodic mask patterns (P05) into texel shapes over
 * one face's paint bounds, as a lazy generator so the caller's budget
 * preflight can stop before materializing an over-budget expansion.
 * `hazard-bands`: diagonal 45° stripes — per row, runs where
 * `(x + y + phase) mod pitch < width`, emitted as one-texel-tall
 * filled rectangles clipped to the bounds (never wrapped). `dotted-lights`:
 * ellipse dots of diameter `width` centred in pitch cells offset by
 * `phase`, so rows align across adjacent faces sharing pitch/phase.
 * Width defaults to ceil(pitch/2); phase is a texel offset taken mod
 * pitch. Dot bounding boxes may extend past the bounds; the kernel
 * clips them (ellipse geometry uses the unclipped box).
 */
function* paintPeriodicShapes(
  bounds: { x: number; y: number; width: number; height: number },
  command: Pick<Extract<EditCommand, { type: 'paint-pattern' }>, 'pattern' | 'pitch' | 'width' | 'phase'>,
): Generator<{ kind: DrawFaceShapeKind; start: PixelPoint; end: PixelPoint }> {
  const pitch = command.pitch ?? 16
  const width = command.width ?? Math.ceil(pitch / 2)
  const phaseMod = ((command.phase ?? 0) % pitch + pitch) % pitch
  const right = bounds.x + bounds.width - 1
  const bottom = bounds.y + bounds.height - 1
  if (command.pattern === 'hazard-bands') {
    for (let row = 0; row < bounds.height; row += 1) {
      const residue = (row + phaseMod) % pitch
      let x = residue < width ? 0 : pitch - residue
      let runLength = residue < width ? width - residue : width
      while (x < bounds.width) {
        yield {
          kind: 'filled-rectangle',
          start: { x: bounds.x + x, y: bounds.y + row },
          end: { x: Math.min(bounds.x + x + runLength - 1, right), y: bounds.y + row },
        }
        x += pitch
        runLength = width
      }
    }
    return
  }
  // dotted-lights
  const inset = Math.floor((pitch - width) / 2)
  for (
    let top = bounds.y + inset + phaseMod;
    top <= bottom;
    top += pitch
  ) {
    for (
      let left = bounds.x + inset + phaseMod;
      left <= right;
      left += pitch
    ) {
      yield {
        kind: 'filled-ellipse',
        start: { x: left, y: top },
        end: { x: left + width - 1, y: top + width - 1 },
      }
    }
  }
}

/**
 * Stable face-specific sub-seed for `industrial-panels` (P03): FNV-1a
 * 32-bit over the face id, XOR-mixed with the command seed. Integer ops
 * only, so the derivation is identical on every run and platform.
 */
function industrialPanelFaceSeed(seed: number, faceId: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < faceId.length; index += 1) {
    hash ^= faceId.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return ((seed >>> 0) ^ hash) >>> 0
}

/**
 * `industrial-panels` (P03): seeded panel patches over each resolved
 * face's paint bounds. Traversal is documented and deterministic:
 * members in resolution order; per face, the pitch-texel grid is walked
 * row-major (top row first, left to right) with exactly one draw per
 * cell from that face's mulberry32 scatter stream (see
 * {@link createScatterUint32Stream} and {@link industrialPanelFaceSeed});
 * a cell is a panel iff its draw is below `density * 2^32`, and panels
 * take palette colours cyclically in traversal order. Every member and
 * the summed candidate visits (panel cell areas, one per non-panel
 * cell) preflight before any write.
 */
function applyIndustrialPanels(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'industrial-panels' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const pitch = command.pitch ?? 16

  interface PanelsMember {
    faceId: string
    reportPath: string
    reportField: string
  }
  let members: PanelsMember[]
  if (command.selector !== undefined) {
    const matches = resolveFaceSelector(working, command.selector, commandPath, index)
    if (matches.length > MAX_PAINT_PATTERN_FACES) {
      fail(
        issue(
          'face-selector-too-large',
          `${commandPath}.selector`,
          index,
          'selector',
          `selector matched ${matches.length} faces, exceeding the cap of ${MAX_PAINT_PATTERN_FACES}`,
        ),
      )
    }
    members = matches.map((match) => ({
      faceId: match.faceId,
      reportPath: `${commandPath}.selector`,
      reportField: 'selector',
    }))
  } else {
    const target = resolveFaceTarget(working, command, commandPath, index)
    members = [{
      faceId: target.faceId,
      reportPath: target.path,
      reportField: target.field,
    }]
  }
  if (members.length === 0) {
    return working
  }

  interface ResolvedPanelsFace {
    face: MappedFace
    textureIndex: number
    shapes: Array<{ start: PixelPoint; end: PixelPoint; color: Rgba }>
  }
  const resolved: ResolvedPanelsFace[] = []
  let candidateVisits = 0
  for (const member of members) {
    requireUnlocked(
      faceLockedBlock(working, member.faceId, viewState),
      commandPath,
      index,
      member.reportField,
    )
    const { face, textureIndex } = requireMappedFaceTexture(
      working,
      member.faceId,
      commandPath,
      index,
      { path: member.reportPath, field: member.reportField },
    )
    const texture = working.textures[textureIndex]
    const bounds = facePaintBounds(texture, face)
    const shapes: ResolvedPanelsFace['shapes'] = []
    if (bounds !== null) {
      const nextUint32 = createScatterUint32Stream(
        industrialPanelFaceSeed(command.seed, face.id),
      )
      const threshold = command.density * 4294967296
      const cellColumns = Math.ceil(bounds.width / pitch)
      const cellRows = Math.ceil(bounds.height / pitch)
      const charge = (visits: number): void => {
        candidateVisits += visits
        if (candidateVisits > MAX_DRAW_FACE_SHAPE_TEXEL_VISITS) {
          fail(
            issue(
              'paint-cost-exceeded',
              `${commandPath}.seed`,
              index,
              'seed',
              `industrial-panels candidate texel visits exceed the ${MAX_DRAW_FACE_SHAPE_TEXEL_VISITS} budget`,
            ),
          )
        }
      }
      // Pass 1 (placement): exactly one draw per cell, row-major — the
      // pre-P06 stream order, so field-less commands are unchanged.
      const panels: Array<{ start: PixelPoint; end: PixelPoint }> = []
      for (let row = 0; row < cellRows; row += 1) {
        for (let column = 0; column < cellColumns; column += 1) {
          const isPanel = nextUint32() < threshold
          if (!isPanel) {
            charge(1)
          } else {
            const start = {
              x: bounds.x + column * pitch,
              y: bounds.y + row * pitch,
            }
            const end = {
              x: Math.min(start.x + pitch - 1, bounds.x + bounds.width - 1),
              y: Math.min(start.y + pitch - 1, bounds.y + bounds.height - 1),
            }
            charge(drawShapeCandidateVisits('filled-rectangle', start, end, bounds))
            panels.push({ start, end })
          }
        }
      }
      // Pass 2 (tone, P06): one draw per panel when toneVariation > 0,
      // scaling RGB (alpha preserved) by a seeded factor in
      // [1-variation, 1+variation].
      panels.forEach((panel, panelOrdinal) => {
        const base = command.palette[panelOrdinal % command.palette.length]
        let color = base
        if (command.toneVariation !== undefined && command.toneVariation > 0) {
          const unit = nextUint32() / 4294967295
          const factor = 1 + (unit * 2 - 1) * command.toneVariation
          color = [
            Math.min(255, Math.max(0, Math.round(base[0] * factor))),
            Math.min(255, Math.max(0, Math.round(base[1] * factor))),
            Math.min(255, Math.max(0, Math.round(base[2] * factor))),
            base[3],
          ]
        }
        shapes.push({ start: panel.start, end: panel.end, color })
      })
      // Pass 3 (wear, P06): one draw per panel-perimeter texel in
      // row-major perimeter order (top row, middle sides, bottom row);
      // centers never draw. Chips are 1x1 shapes clipped by the kernel.
      if (command.wearColor !== undefined) {
        const wearThreshold = (command.wearDensity ?? 0.25) * 4294967296
        const wearColor = command.wearColor
        for (const panel of panels) {
          const perimeter: PixelPoint[] = []
          for (let x = panel.start.x; x <= panel.end.x; x += 1) {
            perimeter.push({ x, y: panel.start.y })
          }
          for (let y = panel.start.y + 1; y < panel.end.y; y += 1) {
            perimeter.push({ x: panel.start.x, y })
            if (panel.end.x > panel.start.x) {
              perimeter.push({ x: panel.end.x, y })
            }
          }
          if (panel.end.y > panel.start.y) {
            for (let x = panel.start.x; x <= panel.end.x; x += 1) {
              perimeter.push({ x, y: panel.end.y })
            }
          }
          for (const texel of perimeter) {
            if (nextUint32() < wearThreshold) {
              charge(1)
              shapes.push({ start: texel, end: texel, color: wearColor })
            }
          }
        }
      }
      // Pass 4 (seams, P06): one-texel perimeter lines per panel, no draws.
      if (command.seamColor !== undefined) {
        const seamColor = command.seamColor
        for (const panel of panels) {
          const seamShapes = [
            { start: { ...panel.start }, end: { x: panel.end.x, y: panel.start.y } },
            { start: { x: panel.start.x, y: panel.end.y }, end: { ...panel.end } },
            { start: { ...panel.start }, end: { x: panel.start.x, y: panel.end.y } },
            { start: { x: panel.end.x, y: panel.start.y }, end: { ...panel.end } },
          ]
          for (const seam of seamShapes) {
            charge(drawShapeCandidateVisits('filled-rectangle', seam.start, seam.end, bounds))
            shapes.push({ ...seam, color: seamColor })
          }
        }
      }
    }
    resolved.push({ face, textureIndex, shapes })
  }

  const currentByTexture = new Map<number, ProjectDocument['textures'][number]>()
  const changedFaceIds: string[] = []
  for (const target of resolved) {
    let changed = false
    let current = currentByTexture.get(target.textureIndex)
      ?? working.textures[target.textureIndex]
    for (const shape of target.shapes) {
      const painted = drawShapePixels(current, target.face, {
        kind: 'filled-rectangle',
        start: shape.start,
        end: shape.end,
        color: shape.color,
      })
      if (painted.changed) {
        changed = true
        current = { ...current, pixels: painted.pixels }
      }
    }
    if (changed) {
      currentByTexture.set(target.textureIndex, current)
      changedFaceIds.push(target.face.id)
    }
  }
  if (changedFaceIds.length === 0) {
    return working
  }
  for (const faceId of changedFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  for (const textureIndex of [...currentByTexture.keys()].sort((a, b) => a - b)) {
    recordAffected(affected, 'texture', working.textures[textureIndex].id)
  }
  return {
    ...working,
    textures: working.textures.map((candidate, candidateIndex) =>
      currentByTexture.get(candidateIndex) ?? candidate,
    ),
  }
}

function applyCreateClip(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'create-clip' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  if (working.clips.some((clip) => clip.id === command.clipId)) {
    fail(
      issue(
        'duplicate-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `clip "${command.clipId}" already exists`,
      ),
    )
  }

  const next = createClip(working, {
    id: command.clipId,
    name: command.name,
    ...(command.endFrame === undefined ? {} : { endFrame: command.endFrame }),
    ...(command.loop === undefined ? {} : { loop: command.loop }),
  })
  recordAffected(affected, 'clip', command.clipId)
  return next
}

function applyUpdateClip(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'update-clip' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  let next = working
  let changed = false
  const endFrame = command.endFrame

  // Length first: a shrink must be blocked before any other metadata lands.
  if (endFrame !== undefined && endFrame !== clip.endFrame) {
    if (endFrame < clip.endFrame) {
      for (const track of clip.tracks) {
        const blocking = track.keys.find((key) => key.frame > endFrame)
        if (blocking !== undefined) {
          fail(
            issue(
              'clip-truncates-keys',
              `${commandPath}.endFrame`,
              index,
              'endFrame',
              `Cannot shorten clip "${clip.id}" to frame ${endFrame}: node "${track.nodeId}" has a key at frame ${blocking.frame}`,
            ),
          )
        }
      }
    }
    next = setClipLength(next, clip.id, endFrame)
    changed = true
  }

  if (command.name !== undefined && command.name !== clip.name) {
    next = renameClip(next, clip.id, command.name)
    changed = true
  }

  if (command.loop !== undefined && command.loop !== clip.loop) {
    next = setClipLoop(next, clip.id, command.loop)
    changed = true
  }

  if (changed) {
    recordAffected(affected, 'clip', clip.id)
  }
  return next
}

function applyDeleteClip(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'delete-clip' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  if (!working.clips.some((clip) => clip.id === command.clipId)) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  recordAffected(affected, 'clip', command.clipId)
  return deleteClip(working, command.clipId)
}

function applySetKey(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-key' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  if (findNode(working, command.nodeId) === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }

  if (command.frame > clip.endFrame) {
    fail(
      issue(
        'frame-out-of-range',
        `${commandPath}.frame`,
        index,
        'frame',
        `frame ${command.frame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      ),
    )
  }

  const node = findNode(working, command.nodeId)!
  const track = clip.tracks.find(
    (candidate) => candidate.nodeId === command.nodeId,
  )
  const stored = track?.keys.find((key) => key.frame === command.frame)
  if (
    stored !== undefined &&
    poseMatchesStoredKey(stored, command, node.scale)
  ) {
    return working
  }

  const next = setKey(working, clip.id, command.nodeId, {
    frame: command.frame,
    position: cloneVec3(command.position),
    rotation: cloneQuaternion(command.rotation),
    ...(command.scale === undefined
      ? {}
      : { scale: cloneVec3(command.scale) }),
  })
  recordAffected(affected, 'clip', clip.id)
  return next
}

function applyMoveKey(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'move-key' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  if (findNode(working, command.nodeId) === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }

  if (command.fromFrame > clip.endFrame) {
    fail(
      issue(
        'frame-out-of-range',
        `${commandPath}.fromFrame`,
        index,
        'fromFrame',
        `source frame ${command.fromFrame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      ),
    )
  }

  if (command.toFrame > clip.endFrame) {
    fail(
      issue(
        'frame-out-of-range',
        `${commandPath}.toFrame`,
        index,
        'toFrame',
        `destination frame ${command.toFrame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      ),
    )
  }

  const track = clip.tracks.find(
    (candidate) => candidate.nodeId === command.nodeId,
  )
  const source = track?.keys.find((key) => key.frame === command.fromFrame)
  if (track === undefined || source === undefined) {
    fail(
      issue(
        'missing-key',
        `${commandPath}.fromFrame`,
        index,
        'fromFrame',
        `node "${command.nodeId}" has no key at frame ${command.fromFrame}`,
      ),
    )
  }

  if (command.fromFrame === command.toFrame) {
    return working
  }

  if (track.keys.some((key) => key.frame === command.toFrame)) {
    fail(
      issue(
        'key-collision',
        `${commandPath}.toFrame`,
        index,
        'toFrame',
        `node "${command.nodeId}" already has a key at frame ${command.toFrame}`,
      ),
    )
  }

  const next = moveKey(
    working,
    clip.id,
    command.nodeId,
    command.fromFrame,
    command.toFrame,
  )
  recordAffected(affected, 'clip', clip.id)
  return next
}

function applyDeleteKey(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'delete-key' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  if (findNode(working, command.nodeId) === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }

  if (command.frame > clip.endFrame) {
    fail(
      issue(
        'frame-out-of-range',
        `${commandPath}.frame`,
        index,
        'frame',
        `frame ${command.frame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      ),
    )
  }

  const track = clip.tracks.find(
    (candidate) => candidate.nodeId === command.nodeId,
  )
  if (!track?.keys.some((key) => key.frame === command.frame)) {
    fail(
      issue(
        'missing-key',
        `${commandPath}.frame`,
        index,
        'frame',
        `node "${command.nodeId}" has no key at frame ${command.frame}`,
      ),
    )
  }

  const next = deleteKey(
    working,
    clip.id,
    command.nodeId,
    command.frame,
  )
  recordAffected(affected, 'clip', clip.id)
  return next
}

/**
 * Capture the project Shared Rig through the editor's capture operation.
 *
 * The editor operation derives binding names and rest poses, treats an
 * identical recapture as a no-op, and requires explicit replacement intent
 * plus a distinct namespace to supersede a differing declaration. The
 * planner maps those outcomes onto the indexed rig issue codes. Whether
 * the committed declaration changed is reported once per batch by
 * comparing the stored declaration before and after planning, so this
 * command records no affected ids of its own.
 */
function applyCaptureSharedRig(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'capture-shared-rig' }>,
  index: number,
): ProjectDocument {
  const commandPath = `commands[${index}]`

  let next: ProjectDocument
  try {
    next = captureSharedRig(
      working,
      command.rootGroupId,
      command.exportNamespace,
      command.replace === undefined ? undefined : { replace: command.replace },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('invalid export namespace')) {
      fail(
        issue(
          'invalid-rig-namespace',
          `${commandPath}.exportNamespace`,
          index,
          'exportNamespace',
          message,
        ),
      )
    }
    if (
      message.includes('is a part') ||
      message.includes('is not top-level')
    ) {
      fail(
        issue(
          'invalid-rig-root',
          `${commandPath}.rootGroupId`,
          index,
          'rootGroupId',
          message,
        ),
      )
    }
    if (message.includes('unknown root group')) {
      fail(
        issue(
          'unknown-group',
          `${commandPath}.rootGroupId`,
          index,
          'rootGroupId',
          `unknown group "${command.rootGroupId}"`,
        ),
      )
    }
    if (message.includes('needs a distinct export namespace')) {
      fail(
        issue(
          'invalid-rig-namespace',
          `${commandPath}.exportNamespace`,
          index,
          'exportNamespace',
          message,
        ),
      )
    }
    if (message.includes('already declares')) {
      fail(
        issue(
          'shared-rig-exists',
          `${commandPath}.replace`,
          index,
          'replace',
          message,
        ),
      )
    }
    fail(
      issue(
        'edit-failed',
        commandPath,
        index,
        'type',
        message || 'failed to capture the shared rig',
      ),
    )
  }

  return next
}

/**
 * Remove the Shared Rig declaration through the editor's clear operation.
 * Clearing an absent declaration returns the working document unchanged.
 */
function applyClearSharedRig(working: ProjectDocument): ProjectDocument {
  return clearSharedRig(working)
}

/**
 * Close every open loop seam in a looping clip through the editor's
 * loop-closing operation. Animation authoring bypasses the part lock
 * policy, matching `set-key`. Already-closed and empty looping clips
 * return the working document unchanged.
 */
function applyCloseLoop(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'close-loop' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  if (!clip.loop) {
    fail(
      issue(
        'clip-not-looping',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `clip "${clip.id}" does not loop`,
      ),
    )
  }

  let next: ProjectDocument
  try {
    next = closeLoop(working, clip.id)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    fail(
      issue(
        'edit-failed',
        commandPath,
        index,
        'type',
        message || 'failed to close the clip loop',
      ),
    )
  }

  if (next === working) {
    return working
  }

  recordAffected(affected, 'clip', clip.id)
  return next
}

/**
 * Sampled bake frames shared by every `animate-*` command: `steps + 1`
 * frames from `startFrame + round(k * range / steps)` for k = 0..steps,
 * deduplicated with exact endpoints always present. Callers preflight
 * `range >= steps`, which makes consecutive rounds strictly increasing, so
 * the list has exactly `steps + 1` entries whenever it is used.
 */
function bakedSampleFrames(
  startFrame: number,
  endFrame: number,
  steps: number,
): number[] {
  const rangeFrames = endFrame - startFrame
  const frames: number[] = []
  for (let step = 0; step <= steps; step += 1) {
    const frame = startFrame + Math.round((step * rangeFrames) / steps)
    if (frames.length === 0 || frames[frames.length - 1] !== frame) {
      frames.push(frame)
    }
  }
  return frames
}

/** Issue codes for one baked-motion command family. */
interface AnimateMotionCodes {
  readonly conflict: EditDslIssueCode
  readonly rangeTooShort: EditDslIssueCode
  readonly keyCap: EditDslIssueCode
}

/**
 * Shared multi-target baking core for `animate-orbit`, `animate-oscillate`
 * and `animate-pulse` (lowpoly-modler-1p3.16).
 *
 * Preflight runs before any track is written, in this order: clip exists
 * (`unknown-clip`), `endFrame` within the clip (`frame-out-of-range`),
 * every target exists (`unknown-node` on `nodeIds[i]`), per-target key cap
 * (`codes.keyCap` on `cycles`), per-command total key cap
 * (`animate-total-key-cap` on `nodeIds`), range long enough for one frame
 * per step (`codes.rangeTooShort` on `endFrame`), then per-target in-range
 * conflicts when `onConflict` is not `'overwrite'` (`codes.conflict` on
 * `startFrame`, naming the node, count and first frame). Any failure throws
 * through the planner, leaving the whole batch untouched.
 *
 * Each target then bakes from its own working-document rest pose taken at
 * apply time (sequential semantics): `poseFor(node, targetIndex, progress)`
 * returns the parent-local pose channels to store (orbit/oscillate omit
 * scale; pulse stores it). Overwrite replaces only the in-range keys;
 * otherwise the baked keys merge sorted into the existing track. Re-baking
 * an identical pose is a no-op for that target. Like `set-key` and
 * `animate-rotation`, no part lock is consulted.
 */
function applyAnimateMotion(
  working: ProjectDocument,
  command: {
    clipId: string
    nodeIds: string[]
    cycles: number
    startFrame: number
    endFrame: number
    phaseCycles?: number
    staggerCycles?: number
    onConflict?: 'reject' | 'overwrite'
  },
  commandType: string,
  steps: number,
  codes: AnimateMotionCodes,
  poseFor: (
    node: PartRecord | GroupRecord,
    targetIndex: number,
    bakedKey: { frame: number; progress: number },
  ) => { position: Vec3; rotation: Quaternion; scale?: Vec3 },
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  if (command.endFrame > clip.endFrame) {
    fail(
      issue(
        'frame-out-of-range',
        `${commandPath}.endFrame`,
        index,
        'endFrame',
        `end frame ${command.endFrame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      ),
    )
  }

  for (let targetIndex = 0; targetIndex < command.nodeIds.length; targetIndex += 1) {
    const nodeId = command.nodeIds[targetIndex]
    if (findNode(working, nodeId) === undefined) {
      fail(
        issue(
          'unknown-node',
          `${commandPath}.nodeIds[${targetIndex}]`,
          index,
          'nodeIds',
          `unknown node "${nodeId}"`,
        ),
      )
    }
  }

  if (steps + 1 > MAX_ANIMATE_MOTION_KEYS) {
    fail(
      issue(
        codes.keyCap,
        `${commandPath}.cycles`,
        index,
        'cycles',
        `${commandType} would generate ${steps + 1} keys per target, exceeding the cap of ${MAX_ANIMATE_MOTION_KEYS}`,
      ),
    )
  }
  const totalKeys = (steps + 1) * command.nodeIds.length
  if (totalKeys > MAX_ANIMATE_KEYS_PER_COMMAND) {
    fail(
      issue(
        'animate-total-key-cap',
        `${commandPath}.nodeIds`,
        index,
        'nodeIds',
        `${commandType} would generate ${totalKeys} keys across ${command.nodeIds.length} targets, exceeding the cap of ${MAX_ANIMATE_KEYS_PER_COMMAND}`,
      ),
    )
  }

  const rangeFrames = command.endFrame - command.startFrame
  if (rangeFrames < steps) {
    fail(
      issue(
        codes.rangeTooShort,
        `${commandPath}.endFrame`,
        index,
        'endFrame',
        `frame range ${command.startFrame}..${command.endFrame} offers ${rangeFrames} steps but ${steps} steps are required`,
      ),
    )
  }

  if (command.onConflict !== 'overwrite') {
    for (const nodeId of command.nodeIds) {
      const track = clip.tracks.find((candidate) => candidate.nodeId === nodeId)
      const inRange = (track?.keys ?? []).filter(
        (key) => key.frame >= command.startFrame && key.frame <= command.endFrame,
      )
      if (inRange.length > 0) {
        fail(
          issue(
            codes.conflict,
            `${commandPath}.startFrame`,
            index,
            'startFrame',
            `node "${nodeId}" already has ${inRange.length} existing keys in frames ${command.startFrame}..${command.endFrame}, first at frame ${inRange[0].frame}; pass onConflict "overwrite" to replace them`,
          ),
        )
      }
    }
  }

  const frames = bakedSampleFrames(command.startFrame, command.endFrame, steps)
  let next = working
  let changed = false
  for (let targetIndex = 0; targetIndex < command.nodeIds.length; targetIndex += 1) {
    const nodeId = command.nodeIds[targetIndex]
    const node = findNode(next, nodeId)!
    const currentClip = findClip(next, command.clipId)!
    const track = currentClip.tracks.find(
      (candidate) => candidate.nodeId === nodeId,
    )
    const samples = frames.map((frame) => {
      const progress = (frame - command.startFrame) / rangeFrames
      const pose = poseFor(node, targetIndex, { frame, progress })
      return {
        frame,
        position: pose.position,
        rotation: pose.rotation,
        ...(pose.scale === undefined ? {} : { scale: pose.scale }),
      }
    })
    const baseKeys =
      command.onConflict === 'overwrite'
        ? (track?.keys ?? []).filter(
            (key) =>
              key.frame < command.startFrame || key.frame > command.endFrame,
          )
        : (track?.keys ?? [])
    const merged = [...baseKeys, ...samples].sort((a, b) => a.frame - b.frame)

    if (
      track !== undefined &&
      merged.length === track.keys.length &&
      merged.every((key, keyIndex) =>
        poseMatchesStoredKey(track.keys[keyIndex], key, node.scale),
      )
    ) {
      continue
    }

    const tracks =
      track === undefined
        ? [...currentClip.tracks, { nodeId, keys: merged }]
        : currentClip.tracks.map((candidate) =>
            candidate.nodeId === nodeId ? { ...candidate, keys: merged } : candidate,
          )
    next = {
      ...next,
      clips: next.clips.map((candidate) =>
        candidate.id === currentClip.id ? { ...currentClip, tracks } : candidate,
      ),
    }
    changed = true
  }

  if (!changed) {
    return working
  }
  recordAffected(affected, 'clip', clip.id)
  return next
}

/**
 * Bake a signed spin about one local axis into ordinary pose keys.
 *
 * The rest pose is the node's current local position and rotation in the
 * working document (sequential batch semantics: an earlier transform in the
 * same batch counts). Each baked key stores the rest position verbatim and
 * `axisQuat(axis, phase + 360*turns*(frame-start)/(end-start)) *
 * restRotation`; keys carry no scale, so the rest scale is preserved.
 * Sampling caps the step at MAX_ROTATION_STEP_DEGREES (90) because
 * quaternion interpolation takes the shortest arc: steps under 180 degrees
 * keep the interpolator following the intended signed direction through
 * full turns. Exact start/end keys are always baked, and a range with fewer
 * frames than required steps rejects instead of merging samples. Existing
 * in-range keys reject by default; `onConflict: 'overwrite'` replaces only
 * the in-range slice. Integer turns close the loop as rotations (endpoint
 * equals the start rotation up to quaternion sign); fractional turns end
 * elsewhere. Animation authoring bypasses the part lock policy, matching
 * `set-key` and `close-loop`.
 */
function applyAnimateRotation(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'animate-rotation' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const clip = findClip(working, command.clipId)
  if (clip === undefined) {
    fail(
      issue(
        'unknown-clip',
        `${commandPath}.clipId`,
        index,
        'clipId',
        `unknown clip "${command.clipId}"`,
      ),
    )
  }

  const node = findNode(working, command.nodeId)
  if (node === undefined) {
    fail(
      issue(
        'unknown-node',
        `${commandPath}.nodeId`,
        index,
        'nodeId',
        `unknown node "${command.nodeId}"`,
      ),
    )
  }

  if (command.endFrame > clip.endFrame) {
    fail(
      issue(
        'frame-out-of-range',
        `${commandPath}.endFrame`,
        index,
        'endFrame',
        `end frame ${command.endFrame} is outside clip "${clip.id}" ending at ${clip.endFrame}`,
      ),
    )
  }

  const rangeFrames = command.endFrame - command.startFrame
  const requiredSteps = Math.ceil(
    Math.abs(360 * command.turns) / MAX_ROTATION_STEP_DEGREES,
  )
  if (requiredSteps + 1 > MAX_ANIMATE_ROTATION_KEYS) {
    fail(
      issue(
        'animate-rotation-key-cap',
        `${commandPath}.turns`,
        index,
        'turns',
        `animate-rotation would generate ${requiredSteps + 1} keys, exceeding the cap of ${MAX_ANIMATE_ROTATION_KEYS}`,
      ),
    )
  }
  if (rangeFrames < requiredSteps) {
    fail(
      issue(
        'animate-rotation-range-too-short',
        `${commandPath}.endFrame`,
        index,
        'endFrame',
        `frame range ${command.startFrame}..${command.endFrame} offers ${rangeFrames} steps but ${requiredSteps} steps are required to sample at most ${MAX_ROTATION_STEP_DEGREES} degrees per step`,
      ),
    )
  }

  const track = clip.tracks.find(
    (candidate) => candidate.nodeId === command.nodeId,
  )
  const inRange = (track?.keys ?? []).filter(
    (key) => key.frame >= command.startFrame && key.frame <= command.endFrame,
  )
  if (inRange.length > 0 && command.onConflict !== 'overwrite') {
    fail(
      issue(
        'animate-rotation-conflict',
        `${commandPath}.startFrame`,
        index,
        'startFrame',
        `node "${command.nodeId}" already has ${inRange.length} existing keys in frames ${command.startFrame}..${command.endFrame}, first at frame ${inRange[0].frame}; pass onConflict "overwrite" to replace them`,
      ),
    )
  }

  const axisVector =
    command.axis === 'x'
      ? new THREE.Vector3(1, 0, 0)
      : command.axis === 'y'
        ? new THREE.Vector3(0, 1, 0)
        : new THREE.Vector3(0, 0, 1)
  const restQuaternion = new THREE.Quaternion(
    node.rotation.x,
    node.rotation.y,
    node.rotation.z,
    node.rotation.w,
  )
  const phaseDegrees = command.phaseDegrees ?? 0
  const byFrame = new Map<number, { frame: number; position: Vec3; rotation: Quaternion }>()
  for (const frame of bakedSampleFrames(
    command.startFrame,
    command.endFrame,
    requiredSteps,
  )) {
    const angleDegrees =
      phaseDegrees +
      (360 * command.turns * (frame - command.startFrame)) / rangeFrames
    const axisQuaternion = new THREE.Quaternion().setFromAxisAngle(
      axisVector,
      (angleDegrees * Math.PI) / 180,
    )
    const composed = axisQuaternion.multiply(restQuaternion)
    byFrame.set(frame, {
      frame,
      position: cloneVec3(node.position),
      rotation: normalizeQuaternion({
        x: composed.x,
        y: composed.y,
        z: composed.z,
        w: composed.w,
      }),
    })
  }
  const samples = [...byFrame.values()].sort((a, b) => a.frame - b.frame)
  const baseKeys =
    command.onConflict === 'overwrite'
      ? (track?.keys ?? []).filter(
          (key) =>
            key.frame < command.startFrame || key.frame > command.endFrame,
        )
      : (track?.keys ?? [])
  const merged = [...baseKeys, ...samples].sort((a, b) => a.frame - b.frame)

  // Re-baking the identical spin over identical keys is a no-op.
  if (
    track !== undefined &&
    merged.length === track.keys.length &&
    merged.every((key, keyIndex) =>
      poseMatchesStoredKey(track.keys[keyIndex], key, node.scale),
    )
  ) {
    return working
  }

  const tracks =
    track === undefined
      ? [...clip.tracks, { nodeId: command.nodeId, keys: merged }]
      : clip.tracks.map((candidate) =>
          candidate.nodeId === command.nodeId
            ? { ...candidate, keys: merged }
            : candidate,
        )
  recordAffected(affected, 'clip', clip.id)
  return {
    ...working,
    clips: working.clips.map((candidate) =>
      candidate.id === clip.id ? { ...clip, tracks } : candidate,
    ),
  }
}

/**
 * Bake pivot orbits for one or more nodes (lowpoly-modler-1p3.16).
 *
 * Target `i` has phase `phaseCycles + i * staggerCycles` cycles. With
 * `theta = 360 * (cycles * p + phase)` degrees about the named local axis,
 * the baked position is `pivot + R_axis(theta) * (restPosition - pivot)` in
 * parent-local space and the rotation is
 * `axisQuat(axis, theta) * restRotation` when `alignRotation` (default
 * true), else the rest rotation verbatim. Steps reuse the rotation baker's
 * 90-degree cap, so `theta` may exceed one turn while interpolation still
 * follows the intended direction. Keys carry no scale.
 */
function applyAnimateOrbit(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'animate-orbit' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const axisVector =
    command.axis === 'x'
      ? new THREE.Vector3(1, 0, 0)
      : command.axis === 'y'
        ? new THREE.Vector3(0, 1, 0)
        : new THREE.Vector3(0, 0, 1)
  const pivot = new THREE.Vector3(
    command.pivot.x,
    command.pivot.y,
    command.pivot.z,
  )
  const phaseCycles = command.phaseCycles ?? 0
  const staggerCycles = command.staggerCycles ?? 0
  const alignRotation = command.alignRotation ?? true
  const steps = Math.ceil(
    Math.abs(360 * command.cycles) / MAX_ROTATION_STEP_DEGREES,
  )
  return applyAnimateMotion(
    working,
    command,
    'animate-orbit',
    steps,
    {
      conflict: 'animate-orbit-conflict',
      rangeTooShort: 'animate-orbit-range-too-short',
      keyCap: 'animate-orbit-key-cap',
    },
    (node, targetIndex, { progress }) => {
      const phase = phaseCycles + targetIndex * staggerCycles
      const angleDegrees = 360 * (command.cycles * progress + phase)
      const axisQuaternion = new THREE.Quaternion().setFromAxisAngle(
        axisVector,
        (angleDegrees * Math.PI) / 180,
      )
      const restOffset = new THREE.Vector3(
        node.position.x - pivot.x,
        node.position.y - pivot.y,
        node.position.z - pivot.z,
      ).applyQuaternion(axisQuaternion)
      const position = {
        x: pivot.x + restOffset.x,
        y: pivot.y + restOffset.y,
        z: pivot.z + restOffset.z,
      }
      if (!alignRotation) {
        return { position, rotation: cloneQuaternion(node.rotation) }
      }
      const restQuaternion = new THREE.Quaternion(
        node.rotation.x,
        node.rotation.y,
        node.rotation.z,
        node.rotation.w,
      )
      const composed = axisQuaternion.multiply(restQuaternion)
      return {
        position,
        rotation: normalizeQuaternion({
          x: composed.x,
          y: composed.y,
          z: composed.z,
          w: composed.w,
        }),
      }
    },
    index,
    affected,
  )
}

/**
 * Bake positional sine oscillations for one or more nodes
 * (lowpoly-modler-1p3.16).
 *
 * The direction is normalized (the validator rejects a zero vector); each
 * key stores `restPosition + dirHat * amplitude * sin(2*pi*(cycles*p +
 * phase_i))` and the rest rotation verbatim, with no scale. Steps are
 * `ceil(|cycles| * SAMPLES_PER_CYCLE)`.
 */
function applyAnimateOscillate(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'animate-oscillate' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const length = Math.hypot(
    command.direction.x,
    command.direction.y,
    command.direction.z,
  )
  const unit = {
    x: command.direction.x / length,
    y: command.direction.y / length,
    z: command.direction.z / length,
  }
  const phaseCycles = command.phaseCycles ?? 0
  const staggerCycles = command.staggerCycles ?? 0
  const steps = Math.ceil(Math.abs(command.cycles) * SAMPLES_PER_CYCLE)
  return applyAnimateMotion(
    working,
    command,
    'animate-oscillate',
    steps,
    {
      conflict: 'animate-oscillate-conflict',
      rangeTooShort: 'animate-oscillate-range-too-short',
      keyCap: 'animate-oscillate-key-cap',
    },
    (node, targetIndex, { progress }) => {
      const phase = phaseCycles + targetIndex * staggerCycles
      const offset =
        command.amplitude *
        Math.sin(2 * Math.PI * (command.cycles * progress + phase))
      return {
        position: {
          x: node.position.x + unit.x * offset,
          y: node.position.y + unit.y * offset,
          z: node.position.z + unit.z * offset,
        },
        rotation: cloneQuaternion(node.rotation),
      }
    },
    index,
    affected,
  )
}

/**
 * Bake scale pulses for one or more nodes (lowpoly-modler-1p3.16).
 *
 * Each key stores scale `restScale * (1 + amplitude * sin(2*pi*(cycles*p +
 * phase_i)))` on every axis — the validator's `[0, 1)` amplitude bound
 * keeps the factor strictly positive — plus the rest position/rotation
 * verbatim. Scale-bearing keys are the established `PoseKey.scale` record:
 * the document sampler (`resolveClipTracks`) resolves a bare key to the
 * node rest scale and interpolates scale linearly, and the GLB exporter
 * emits a scale channel filled with the rest scale for bare keys, so pulse
 * tracks compose with older clips. `set-key` is unchanged and writes bare
 * keys.
 */
function applyAnimatePulse(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'animate-pulse' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const phaseCycles = command.phaseCycles ?? 0
  const staggerCycles = command.staggerCycles ?? 0
  const steps = Math.ceil(Math.abs(command.cycles) * SAMPLES_PER_CYCLE)
  return applyAnimateMotion(
    working,
    command,
    'animate-pulse',
    steps,
    {
      conflict: 'animate-pulse-conflict',
      rangeTooShort: 'animate-pulse-range-too-short',
      keyCap: 'animate-pulse-key-cap',
    },
    (node, targetIndex, { progress }) => {
      const phase = phaseCycles + targetIndex * staggerCycles
      const factor =
        1 +
        command.amplitude *
          Math.sin(2 * Math.PI * (command.cycles * progress + phase))
      return {
        position: cloneVec3(node.position),
        rotation: cloneQuaternion(node.rotation),
        scale: {
          x: node.scale.x * factor,
          y: node.scale.y * factor,
          z: node.scale.z * factor,
        },
      }
    },
    index,
    affected,
  )
}

/**
 * Resolve the part addressed by a discrete modeling command against the
 * working document, so earlier commands in the batch are taken into account.
 */
function resolveModelingPart(
  working: ProjectDocument,
  partId: string,
  commandPath: string,
  index: number,
): PartRecord {
  const part = working.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    const wrongKind = working.groups.some((group) => group.id === partId)
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        wrongKind
          ? `"${partId}" is a group, not a part`
          : `unknown part "${partId}"`,
      ),
    )
  }
  return part
}

/**
 * Mirror the editor modeling actions (Edge Length, Face Shading, Cut Face,
 * Bevel Edge): a locked part blocks through the shared policy and a hidden
 * part blocks through the same visibility gate, in that order.
 */
function requireModelingPartEditable(
  working: ProjectDocument,
  part: PartRecord,
  viewState: PartViewState,
  commandPath: string,
  index: number,
): void {
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )
  if (isPartHidden(part.id, viewState)) {
    fail(
      issue(
        'part-hidden',
        `${commandPath}.partId`,
        index,
        'partId',
        `part "${part.id}" is hidden`,
      ),
    )
  }
}

/** Resolve one endpoint of a modeling vertex pair against its part. */
function requireModelingVertex(
  part: PartRecord,
  vertexId: string,
  vertexIndex: number,
  commandPath: string,
  index: number,
): void {
  if (!part.mesh.vertices.some((vertex) => vertex.id === vertexId)) {
    fail(
      issue(
        'unknown-vertex',
        `${commandPath}.vertexIds[${vertexIndex}]`,
        index,
        'vertexIds',
        `unknown vertex "${vertexId}" in part "${part.id}"`,
      ),
    )
  }
}

/**
 * Resolve the canonical edge named by a modeling vertex pair. Both endpoints
 * must exist on the part and share a face-loop walk, exactly as the editor
 * selection probes require.
 */
function requireModelingEdge(
  part: PartRecord,
  vertexIds: readonly [string, string],
  commandPath: string,
  index: number,
): { vertexIds: readonly [string, string]; faceIds: readonly string[] } {
  vertexIds.forEach((vertexId, vertexIndex) => {
    requireModelingVertex(part, vertexId, vertexIndex, commandPath, index)
  })
  const edge = findMeshEdge(
    buildMeshAdjacency(part.mesh),
    vertexIds[0],
    vertexIds[1],
  )
  if (edge === undefined) {
    const canonical = canonicalEdgeVertexIds(vertexIds[0], vertexIds[1])
    fail(
      issue(
        'unknown-edge',
        `${commandPath}.vertexIds`,
        index,
        'vertexIds',
        `points "${canonical[0]}" and "${canonical[1]}" do not form an edge on part "${part.id}"`,
      ),
    )
  }
  return { vertexIds: edge.vertexIds, faceIds: edge.faceIds }
}

/** Whether a geometry failure came from a paint mapping the edit cannot keep. */
function isUnsupportedPaintMapping(message: string): boolean {
  return (
    message.includes('UV mapping') ||
    message.includes('affine') ||
    message.includes('unknown texture')
  )
}

/**
 * Resize one edge symmetrically about its saved midpoint through the
 * editor's `resizeEdgeLength` operation, keeping loops and UVs. A no-op
 * resize to the current length leaves the working document untouched.
 */
function applySetEdgeLength(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-edge-length' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireModelingPartEditable(working, part, viewState, commandPath, index)
  const edge = requireModelingEdge(part, command.vertexIds, commandPath, index)

  let next: ProjectDocument
  try {
    next = resizeEdgeLength(working, part.id, command.vertexIds, command.length)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('unknown vertex')) {
      fail(
        issue(
          'unknown-vertex',
          `${commandPath}.vertexIds`,
          index,
          'vertexIds',
          message,
        ),
      )
    }
    if (message.includes('do not form an edge')) {
      fail(
        issue(
          'unknown-edge',
          `${commandPath}.vertexIds`,
          index,
          'vertexIds',
          message,
        ),
      )
    }
    fail(
      issue(
        'invalid-edge-length',
        `${commandPath}.length`,
        index,
        'length',
        message || 'failed to resize the edge',
      ),
    )
  }

  if (next === working) {
    return working
  }

  recordAffected(affected, 'part', part.id)
  for (const vertexId of edge.vertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  for (const faceId of edge.faceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * Translate selected vertices of one part by one shared part-local delta
 * through the editor's `translateVertices` kernel. Every target is resolved
 * against the working document before any mutation: the part must exist
 * (a group id reports the wrong kind), must be unlocked under the shared
 * edit policy (the same lock gate as `transform-part`), and every vertex id
 * must live on that part — an id owned by another part gets a distinct
 * foreign-vertex message. A zero delta is a no-op after those checks.
 * Shared vertices move once (the kernel rewrites vertex records only), so
 * loops, UVs, shading flags and paint are preserved.
 */
function applyMoveVertices(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'move-vertices' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  command.vertexIds.forEach((vertexId, vertexIndex) => {
    if (part.mesh.vertices.some((vertex) => vertex.id === vertexId)) {
      return
    }
    const foreign = working.parts.some(
      (candidate) =>
        candidate.id !== part.id &&
        candidate.mesh.vertices.some((vertex) => vertex.id === vertexId),
    )
    fail(
      issue(
        'unknown-vertex',
        `${commandPath}.vertexIds[${vertexIndex}]`,
        index,
        'vertexIds',
        foreign
          ? `vertex "${vertexId}" is not on part "${part.id}"`
          : `unknown vertex "${vertexId}" in part "${part.id}"`,
      ),
    )
  })

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!Number.isFinite(command.delta[axis])) {
      fail(
        issue(
          'invalid-delta',
          `${commandPath}.delta.${axis}`,
          index,
          'delta',
          `expected delta.${axis} to be a finite number`,
        ),
      )
    }
  }

  if (
    command.delta.x === 0 &&
    command.delta.y === 0 &&
    command.delta.z === 0
  ) {
    return working
  }

  const selected = new Set(command.vertexIds)
  const incidentFaceIds = part.mesh.faces
    .filter((face) => face.vertexIds.some((vertexId) => selected.has(vertexId)))
    .map((face) => face.id)

  let next: ProjectDocument
  try {
    next = translateVertices(
      working,
      part.id,
      command.vertexIds,
      cloneVec3(command.delta),
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('unknown vertex')) {
      fail(
        issue(
          'unknown-vertex',
          `${commandPath}.vertexIds`,
          index,
          'vertexIds',
          message,
        ),
      )
    }
    fail(
      issue(
        'invalid-delta',
        `${commandPath}.delta`,
        index,
        'delta',
        message || 'failed to move the selected vertices',
      ),
    )
  }

  recordAffected(affected, 'part', part.id)
  for (const vertexId of command.vertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  for (const faceId of incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `randomize-vertices` (G01): seeded per-vertex jitter in stored mesh
 * order through the shared mulberry32 stream. Each unpinned vertex
 * draws x, y, z in turn (pinned vertices consume no draws) and moves by
 * (2u-1)*amplitude[axis] in part-local units, so displacements are
 * bounded and equal seed+input reproduce identical positions. A face
 * whose Newell normal collapses or inverts against its source normal
 * rejects with collapsed-geometry before anything is published.
 */
function applyRandomizeVertices(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'randomize-vertices' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const pinned = new Set(command.pinnedVertexIds ?? [])
  command.pinnedVertexIds?.forEach((vertexId, vertexIndex) => {
    if (part.mesh.vertices.some((vertex) => vertex.id === vertexId)) {
      return
    }
    const foreign = working.parts.some(
      (candidate) =>
        candidate.id !== part.id &&
        candidate.mesh.vertices.some((vertex) => vertex.id === vertexId),
    )
    fail(
      issue(
        'unknown-vertex',
        `${commandPath}.pinnedVertexIds[${vertexIndex}]`,
        index,
        'pinnedVertexIds',
        foreign
          ? `vertex "${vertexId}" is not on part "${part.id}"`
          : `unknown vertex "${vertexId}" in part "${part.id}"`,
      ),
    )
  })

  for (const axis of ['x', 'y', 'z'] as const) {
    if (!Number.isFinite(command.amplitudes[axis]) || command.amplitudes[axis] < 0) {
      fail(
        issue(
          'invalid-amplitude',
          `${commandPath}.amplitudes.${axis}`,
          index,
          'amplitudes',
          `expected amplitudes.${axis} to be a finite nonnegative number`,
        ),
      )
    }
  }

  if (
    command.amplitudes.x === 0 &&
    command.amplitudes.y === 0 &&
    command.amplitudes.z === 0
  ) {
    return working
  }

  const nextUint32 = createScatterUint32Stream(command.seed)
  const movedVertexIds: string[] = []
  const vertices = part.mesh.vertices.map((vertex) => {
    if (pinned.has(vertex.id)) {
      return vertex
    }
    movedVertexIds.push(vertex.id)
    const ux = nextUint32() / 4294967295
    const uy = nextUint32() / 4294967295
    const uz = nextUint32() / 4294967295
    const position = {
      x: vertex.position.x + (2 * ux - 1) * command.amplitudes.x,
      y: vertex.position.y + (2 * uy - 1) * command.amplitudes.y,
      z: vertex.position.z + (2 * uz - 1) * command.amplitudes.z,
    }
    if (
      !Number.isFinite(position.x) ||
      !Number.isFinite(position.y) ||
      !Number.isFinite(position.z)
    ) {
      fail(
        issue(
          'collapsed-geometry',
          `${commandPath}.amplitudes`,
          index,
          'amplitudes',
          `jitter would move vertex "${vertex.id}" to a non-finite position`,
        ),
      )
    }
    return { ...vertex, position }
  })

  const beforeById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const afterById = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const newell = (
    face: (typeof part.mesh.faces)[number],
    byId: ReadonlyMap<string, Vec3>,
  ): Vec3 | null => {
    let nx = 0
    let ny = 0
    let nz = 0
    for (let corner = 0; corner < face.vertexIds.length; corner += 1) {
      const a = byId.get(face.vertexIds[corner])
      const b = byId.get(face.vertexIds[(corner + 1) % face.vertexIds.length])
      if (a === undefined || b === undefined) return null
      nx += a.y * b.z - a.z * b.y
      ny += a.z * b.x - a.x * b.z
      nz += a.x * b.y - a.y * b.x
    }
    return { x: nx, y: ny, z: nz }
  }
  for (const face of part.mesh.faces) {
    const beforeNormal = newell(face, beforeById)
    const afterNormal = newell(face, afterById)
    if (beforeNormal === null || afterNormal === null) continue
    const beforeMagnitude =
      beforeNormal.x ** 2 + beforeNormal.y ** 2 + beforeNormal.z ** 2
    if (beforeMagnitude === 0) continue
    const alignment =
      beforeNormal.x * afterNormal.x +
      beforeNormal.y * afterNormal.y +
      beforeNormal.z * afterNormal.z
    if (!Number.isFinite(alignment) || alignment <= 0) {
      fail(
        issue(
          'collapsed-geometry',
          `${commandPath}.amplitudes`,
          index,
          'amplitudes',
          `jitter would collapse or invert face "${face.id}"`,
        ),
      )
    }
  }

  const moved = new Set(movedVertexIds)
  const incidentFaceIds = part.mesh.faces
    .filter((face) => face.vertexIds.some((vertexId) => moved.has(vertexId)))
    .map((face) => face.id)

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? { ...candidate, mesh: { ...candidate.mesh, vertices } }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexId of movedVertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  for (const faceId of incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `taper-part` profile form (M01): transverse scale pairs from a D02
 * profile (default linear), optionally gated by the shared falloff
 * region, planned through the pure copy-on-write pass in
 * `profileTaper.ts`. Same lock, bounds, collapsed-face and affected-id
 * discipline as the legacy branch: a nonpositive interpolated scale,
 * a collapsible/inverted face or a non-finite result rejects with
 * collapsed-geometry on `profile` before anything is published.
 * Identity scales, a fully pinned region and a zero-extent axis are
 * exact no-ops returning the identical document.
 */
function applyProfileTaperPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'taper-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const interpolation = command.interpolation ?? 'linear'
  const profileFound = validateTaperProfile(command.profile ?? [], interpolation)
  if (profileFound) {
    fail(
      issue(
        profileFound.path === 'interpolation'
          ? 'invalid-taper-interpolation'
          : 'invalid-taper-profile',
        `${commandPath}.${profileFound.path}`,
        index,
        profileFound.path === 'interpolation' ? 'interpolation' : 'profile',
        profileFound.message,
      ),
    )
  }
  if (command.region !== undefined) {
    const regionFound = validateTaperRegion(command.region)
    if (regionFound) {
      fail(
        issue(
          'invalid-taper-region',
          `${commandPath}.${regionFound.path}`,
          index,
          'region',
          regionFound.message,
        ),
      )
    }
  }

  let plan
  try {
    plan = planProfileTaper(
      part.mesh.vertices.map((vertex) => vertex.position),
      {
        axis: command.axis,
        knots: command.profile ?? [],
        interpolation,
        ...(command.region === undefined ? {} : { region: command.region }),
      },
    )
  } catch (error) {
    if (error instanceof ProfileTaperError) {
      fail(
        issue(
          'collapsed-geometry',
          `${commandPath}.profile`,
          index,
          'profile',
          error.message,
        ),
      )
    }
    throw error
  }
  if (plan.movedIndices.length === 0) {
    return working
  }

  const moved = new Set(plan.movedIndices)
  const vertices = part.mesh.vertices.map((vertex, vertexIndex) =>
    moved.has(vertexIndex) ? { ...vertex, position: plan.positions[vertexIndex] } : vertex,
  )
  const beforeById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const afterById = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const collapsedFaceId = findCollapsedFaceId(part.mesh.faces, beforeById, afterById)
  if (collapsedFaceId !== null) {
    fail(
      issue(
        'collapsed-geometry',
        `${commandPath}.profile`,
        index,
        'profile',
        `taper would collapse or invert face "${collapsedFaceId}"`,
      ),
    )
  }

  const movedIds = new Set(
    plan.movedIndices.map((vertexIndex) => part.mesh.vertices[vertexIndex].id),
  )
  const incidentFaceIds = part.mesh.faces
    .filter((face) => face.vertexIds.some((vertexId) => movedIds.has(vertexId)))
    .map((face) => face.id)

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? { ...candidate, mesh: { ...candidate.mesh, vertices } }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexIndex of plan.movedIndices) {
    recordAffected(affected, 'vertex', part.mesh.vertices[vertexIndex].id)
  }
  for (const faceId of incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `taper-part` (G02): transverse linear taper along one axis in stored
 * mesh space. Each vertex keeps its axial coordinate; normalized axial
 * position t over the part bounds linearly interpolates the transverse
 * scale between startFactor and endFactor, applied about the
 * transverse bounds centres. Topology, face ids and UVs are preserved.
 * A face whose Newell normal collapses or inverts against its source
 * normal, or a non-finite result, rejects with collapsed-geometry
 * before anything is published.
 */
function applyTaperPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'taper-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  // Profile form (M01) plans through the shared pure pass; the legacy
  // branch below is unchanged.
  if (command.profile !== undefined) {
    return applyProfileTaperPart(working, command, index, viewState, affected)
  }
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const startFactor = command.startFactor
  const endFactor = command.endFactor
  if (startFactor === undefined || endFactor === undefined) {
    fail(
      issue(
        'invalid-taper-factor',
        `${commandPath}.startFactor`,
        index,
        'startFactor',
        'expected the legacy taper form to provide startFactor and endFactor, or the profile form',
      ),
    )
  }

  for (const [field, value] of [
    ['startFactor', startFactor],
    ['endFactor', endFactor],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0) {
      fail(
        issue(
          'invalid-taper-factor',
          `${commandPath}.${field}`,
          index,
          field,
          `expected ${field} to be a finite positive number`,
        ),
      )
    }
  }

  if (startFactor === 1 && endFactor === 1) {
    return working
  }

  const axis = command.axis
  const transverse = (['x', 'y', 'z'] as const).filter((candidate) => candidate !== axis)
  const boundsOf = (axisName: 'x' | 'y' | 'z') => {
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (const vertex of part.mesh.vertices) {
      min = Math.min(min, vertex.position[axisName])
      max = Math.max(max, vertex.position[axisName])
    }
    return { min, max }
  }
  const axial = boundsOf(axis)
  const extent = axial.max - axial.min
  if (part.mesh.vertices.length === 0 || !(extent > 0)) {
    return working
  }
  const centers = transverse.map((axisName) => {
    const bounds = boundsOf(axisName)
    return (bounds.min + bounds.max) / 2
  })

  const movedVertexIds: string[] = []
  const vertices = part.mesh.vertices.map((vertex) => {
    const t = (vertex.position[axis] - axial.min) / extent
    const factor = startFactor + (endFactor - startFactor) * t
    const position = { ...vertex.position }
    transverse.forEach((axisName, transverseIndex) => {
      position[axisName] =
        centers[transverseIndex] +
        (vertex.position[axisName] - centers[transverseIndex]) * factor
    })
    if (
      !Number.isFinite(position.x) ||
      !Number.isFinite(position.y) ||
      !Number.isFinite(position.z)
    ) {
      fail(
        issue(
          'collapsed-geometry',
          `${commandPath}.startFactor`,
          index,
          'startFactor',
          `taper would move vertex "${vertex.id}" to a non-finite position`,
        ),
      )
    }
    if (
      position.x !== vertex.position.x ||
      position.y !== vertex.position.y ||
      position.z !== vertex.position.z
    ) {
      movedVertexIds.push(vertex.id)
      return { ...vertex, position }
    }
    return vertex
  })
  if (movedVertexIds.length === 0) {
    return working
  }

  const beforeById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const afterById = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const newell = (
    face: (typeof part.mesh.faces)[number],
    byId: ReadonlyMap<string, Vec3>,
  ): Vec3 | null => {
    let nx = 0
    let ny = 0
    let nz = 0
    for (let corner = 0; corner < face.vertexIds.length; corner += 1) {
      const a = byId.get(face.vertexIds[corner])
      const b = byId.get(face.vertexIds[(corner + 1) % face.vertexIds.length])
      if (a === undefined || b === undefined) return null
      nx += a.y * b.z - a.z * b.y
      ny += a.z * b.x - a.x * b.z
      nz += a.x * b.y - a.y * b.x
    }
    return { x: nx, y: ny, z: nz }
  }
  for (const face of part.mesh.faces) {
    const beforeNormal = newell(face, beforeById)
    const afterNormal = newell(face, afterById)
    if (beforeNormal === null || afterNormal === null) continue
    const beforeMagnitude =
      beforeNormal.x ** 2 + beforeNormal.y ** 2 + beforeNormal.z ** 2
    if (beforeMagnitude === 0) continue
    const alignment =
      beforeNormal.x * afterNormal.x +
      beforeNormal.y * afterNormal.y +
      beforeNormal.z * afterNormal.z
    if (!Number.isFinite(alignment) || alignment <= 0) {
      fail(
        issue(
          'collapsed-geometry',
          `${commandPath}.startFactor`,
          index,
          'startFactor',
          `taper would collapse or invert face "${face.id}"`,
        ),
      )
    }
  }

  const moved = new Set(movedVertexIds)
  const incidentFaceIds = part.mesh.faces
    .filter((face) => face.vertexIds.some((vertexId) => moved.has(vertexId)))
    .map((face) => face.id)

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? { ...candidate, mesh: { ...candidate.mesh, vertices } }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexId of movedVertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  for (const faceId of incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `bend-part` (G03): bend one part along a circular arc in stored mesh
 * space through the shared `bendPointAlongArc` helper. Radius is axial
 * extent / |angle|; inner radius (radius minus max transverse
 * deviation) must stay strictly positive. A face whose Newell normal
 * collapses or inverts against its source normal, or a non-finite
 * result, rejects with collapsed-geometry before anything is
 * published. Zero angle is an explicit no-op.
 */
function applyBendPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'bend-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  if (
    !Number.isFinite(command.angleDegrees) ||
    Math.abs(command.angleDegrees) > 180
  ) {
    fail(
      issue(
        'invalid-bend-angle',
        `${commandPath}.angleDegrees`,
        index,
        'angleDegrees',
        'expected a finite angleDegrees with absolute value at most 180',
      ),
    )
  }
  if (command.transverseAxis === command.axis) {
    fail(
      issue(
        'invalid-axis',
        `${commandPath}.transverseAxis`,
        index,
        'transverseAxis',
        'transverseAxis must differ from axis',
      ),
    )
  }
  if (command.angleDegrees === 0) {
    return working
  }

  const axis = command.axis
  const transverseAxis = command.transverseAxis
  const boundsOf = (axisName: 'x' | 'y' | 'z') => {
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    for (const vertex of part.mesh.vertices) {
      min = Math.min(min, vertex.position[axisName])
      max = Math.max(max, vertex.position[axisName])
    }
    return { min, max }
  }
  const axial = boundsOf(axis)
  const extent = axial.max - axial.min
  if (part.mesh.vertices.length === 0 || !(extent > 0)) {
    return working
  }
  const transverse = boundsOf(transverseAxis)
  const transverseCenter = (transverse.min + transverse.max) / 2
  const angleRadians = (command.angleDegrees * Math.PI) / 180
  const radius = extent / Math.abs(angleRadians)
  const maxDeviation = Math.max(
    Math.abs(transverse.min - transverseCenter),
    Math.abs(transverse.max - transverseCenter),
  )
  if (!(radius - maxDeviation > 0)) {
    fail(
      issue(
        'collapsed-geometry',
        `${commandPath}.angleDegrees`,
        index,
        'angleDegrees',
        'bend inner radius must be strictly positive (radius must exceed the transverse half-extent)',
      ),
    )
  }

  const movedVertexIds: string[] = []
  const vertices = part.mesh.vertices.map((vertex) => {
    const position = bendPointAlongArc(vertex.position, {
      axis,
      transverseAxis,
      axialMin: axial.min,
      axialMax: axial.max,
      transverseCenter,
      radius,
      angleRadians,
    })
    if (
      !Number.isFinite(position.x) ||
      !Number.isFinite(position.y) ||
      !Number.isFinite(position.z)
    ) {
      fail(
        issue(
          'collapsed-geometry',
          `${commandPath}.angleDegrees`,
          index,
          'angleDegrees',
          `bend would move vertex "${vertex.id}" to a non-finite position`,
        ),
      )
    }
    if (
      position.x !== vertex.position.x ||
      position.y !== vertex.position.y ||
      position.z !== vertex.position.z
    ) {
      movedVertexIds.push(vertex.id)
      return { ...vertex, position }
    }
    return vertex
  })
  if (movedVertexIds.length === 0) {
    return working
  }

  const beforeById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const afterById = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const newell = (
    face: (typeof part.mesh.faces)[number],
    byId: ReadonlyMap<string, Vec3>,
  ): Vec3 | null => {
    let nx = 0
    let ny = 0
    let nz = 0
    for (let corner = 0; corner < face.vertexIds.length; corner += 1) {
      const a = byId.get(face.vertexIds[corner])
      const b = byId.get(face.vertexIds[(corner + 1) % face.vertexIds.length])
      if (a === undefined || b === undefined) return null
      nx += a.y * b.z - a.z * b.y
      ny += a.z * b.x - a.x * b.z
      nz += a.x * b.y - a.y * b.x
    }
    return { x: nx, y: ny, z: nz }
  }
  for (const face of part.mesh.faces) {
    const beforeNormal = newell(face, beforeById)
    const afterNormal = newell(face, afterById)
    if (beforeNormal === null || afterNormal === null) continue
    const beforeMagnitude =
      beforeNormal.x ** 2 + beforeNormal.y ** 2 + beforeNormal.z ** 2
    if (beforeMagnitude === 0) continue
    const alignment =
      beforeNormal.x * afterNormal.x +
      beforeNormal.y * afterNormal.y +
      beforeNormal.z * afterNormal.z
    if (!Number.isFinite(alignment) || alignment <= 0) {
      fail(
        issue(
          'collapsed-geometry',
          `${commandPath}.angleDegrees`,
          index,
          'angleDegrees',
          `bend would collapse or invert face "${face.id}"`,
        ),
      )
    }
  }

  const moved = new Set(movedVertexIds)
  const incidentFaceIds = part.mesh.faces
    .filter((face) => face.vertexIds.some((vertexId) => moved.has(vertexId)))
    .map((face) => face.id)

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? { ...candidate, mesh: { ...candidate.mesh, vertices } }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexId of movedVertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  for (const faceId of incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `twist-part` (S05): rotate transverse planes about one axis in stored
 * mesh space through the pure copy-on-write `planTwist` pass (shared
 * M01 falloff/bounds helpers). Each vertex keeps its axial coordinate;
 * its effective angle is angleDegrees * normalized axial position *
 * region weight about the transverse bounds centres, right-handed
 * about the positive axis. Topology, face ids, UV order, paint and
 * materials are preserved — only positions change. A face whose
 * Newell normal collapses or inverts against its source normal, or a
 * non-finite result, rejects with collapsed-geometry on
 * `angleDegrees` before anything is published (paint is never deleted
 * to make a fold fit). Zero angle, a zero-extent axis and a fully
 * pinned region are exact no-ops returning the identical document.
 */
function applyTwistPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'twist-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const angleFound = validateTwistAngle(command.angleDegrees)
  if (angleFound) {
    fail(
      issue(
        'invalid-twist-angle',
        `${commandPath}.angleDegrees`,
        index,
        'angleDegrees',
        angleFound.message,
      ),
    )
  }
  if (command.region !== undefined) {
    const regionFound = validateTwistRegion(command.region)
    if (regionFound) {
      fail(
        issue(
          'invalid-twist-region',
          `${commandPath}.${regionFound.path}`,
          index,
          'region',
          regionFound.message,
        ),
      )
    }
  }

  let plan
  try {
    plan = planTwist(
      part.mesh.vertices.map((vertex) => vertex.position),
      {
        axis: command.axis,
        angleDegrees: command.angleDegrees,
        ...(command.region === undefined ? {} : { region: command.region }),
      },
    )
  } catch (error) {
    if (error instanceof TwistPartError) {
      fail(
        issue(
          error.code === 'invalid-twist-angle' ? 'invalid-twist-angle' : 'collapsed-geometry',
          `${commandPath}.angleDegrees`,
          index,
          'angleDegrees',
          error.message,
        ),
      )
    }
    throw error
  }
  if (plan.movedIndices.length === 0) {
    return working
  }

  const moved = new Set(plan.movedIndices)
  const vertices = part.mesh.vertices.map((vertex, vertexIndex) =>
    moved.has(vertexIndex) ? { ...vertex, position: plan.positions[vertexIndex] } : vertex,
  )
  const beforeById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const afterById = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const collapsedFaceId = findCollapsedFaceId(part.mesh.faces, beforeById, afterById)
  if (collapsedFaceId !== null) {
    fail(
      issue(
        'collapsed-geometry',
        `${commandPath}.angleDegrees`,
        index,
        'angleDegrees',
        `twist would collapse or invert face "${collapsedFaceId}"`,
      ),
    )
  }

  const movedIds = new Set(
    plan.movedIndices.map((vertexIndex) => part.mesh.vertices[vertexIndex].id),
  )
  const incidentFaceIds = part.mesh.faces
    .filter((face) => face.vertexIds.some((vertexId) => movedIds.has(vertexId)))
    .map((face) => face.id)

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? { ...candidate, mesh: { ...candidate.mesh, vertices } }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexIndex of plan.movedIndices) {
    recordAffected(affected, 'vertex', part.mesh.vertices[vertexIndex].id)
  }
  for (const faceId of incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `shear-part` (M03): displace one transverse axis in stored mesh
 * space through the pure copy-on-write `planShear` pass (shared M01
 * falloff/bounds helpers). Each vertex moves along `transverseAxis`
 * by factor * (axial - axial bounds midpoint) * region weight, so
 * opposite rings offset equally in opposite directions. Topology,
 * face ids, UV order, paint, materials, part transform, pivot and
 * parent are preserved — only part-local positions change. A face
 * whose Newell normal collapses or inverts against its source
 * normal, or a non-finite result, rejects with collapsed-geometry
 * on `factor` before anything is published (paint is never deleted
 * to make a fold fit). Zero factor, a zero-extent axis and a fully
 * pinned region are exact no-ops returning the identical document.
 */
function applyShearPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'shear-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const axesFound = validateShearAxes(command.axis, command.transverseAxis)
  if (axesFound) {
    fail(
      issue(
        'invalid-axis',
        `${commandPath}.${axesFound.path}`,
        index,
        axesFound.path,
        axesFound.message,
      ),
    )
  }
  const factorFound = validateShearFactor(command.factor)
  if (factorFound) {
    fail(
      issue(
        'invalid-shear-factor',
        `${commandPath}.factor`,
        index,
        'factor',
        factorFound.message,
      ),
    )
  }
  if (command.region !== undefined) {
    const regionFound = validateShearRegion(command.region)
    if (regionFound) {
      fail(
        issue(
          'invalid-shear-region',
          `${commandPath}.${regionFound.path}`,
          index,
          'region',
          regionFound.message,
        ),
      )
    }
  }

  let plan
  try {
    plan = planShear(
      part.mesh.vertices.map((vertex) => vertex.position),
      {
        axis: command.axis,
        transverseAxis: command.transverseAxis,
        factor: command.factor,
        ...(command.region === undefined ? {} : { region: command.region }),
      },
    )
  } catch (error) {
    if (error instanceof ShearPartError) {
      fail(
        issue(
          error.code === 'invalid-shear-factor'
            ? 'invalid-shear-factor'
            : error.code === 'invalid-axis'
              ? 'invalid-axis'
              : 'collapsed-geometry',
          `${commandPath}.factor`,
          index,
          'factor',
          error.message,
        ),
      )
    }
    throw error
  }
  if (plan.movedIndices.length === 0) {
    return working
  }

  const moved = new Set(plan.movedIndices)
  const vertices = part.mesh.vertices.map((vertex, vertexIndex) =>
    moved.has(vertexIndex) ? { ...vertex, position: plan.positions[vertexIndex] } : vertex,
  )
  const beforeById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const afterById = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const collapsedFaceId = findCollapsedFaceId(part.mesh.faces, beforeById, afterById)
  if (collapsedFaceId !== null) {
    fail(
      issue(
        'collapsed-geometry',
        `${commandPath}.factor`,
        index,
        'factor',
        `shear would collapse or invert face "${collapsedFaceId}"`,
      ),
    )
  }

  const movedIds = new Set(
    plan.movedIndices.map((vertexIndex) => part.mesh.vertices[vertexIndex].id),
  )
  const incidentFaceIds = part.mesh.faces
    .filter((face) => face.vertexIds.some((vertexId) => movedIds.has(vertexId)))
    .map((face) => face.id)

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? { ...candidate, mesh: { ...candidate.mesh, vertices } }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexIndex of plan.movedIndices) {
    recordAffected(affected, 'vertex', part.mesh.vertices[vertexIndex].id)
  }
  for (const faceId of incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `smooth-part` (M04): relax positions toward neighbour averages
 * through the pure copy-on-write `planSmooth` pass (shared M01
 * falloff helpers). Indexed adjacency comes from the shared
 * `buildMeshAdjacency` index rebuilt for this snapshot: a vertex
 * incident to a boundary edge (exactly one occurrence) is pinned,
 * and pinned vertices still anchor their neighbours' averages.
 * Passes are simultaneous (each reads only the previous buffer),
 * so results never depend on vertex storage order. Arithmetic
 * work (iterations x (vertices + neighbour entries)) preflights
 * the cumulative batch modifier-work cap before any pass runs.
 * Topology, face ids, UV order, paint, smooth-shading flags,
 * materials, part transform, pivot and parent are preserved —
 * face shading stays independent; only part-local positions
 * change. A face referencing an unknown vertex rejects
 * `invalid-topology` on partId; a face whose Newell normal
 * collapses or inverts against its source normal, or a
 * non-finite result, rejects with collapsed-geometry on
 * `strength` before anything is published. Zero strength charges
 * no work and, like a fully pinned/isolated mesh, is an exact
 * no-op returning the identical document.
 */
function applySmoothPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'smooth-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const strengthFound = validateSmoothStrength(command.strength)
  if (strengthFound) {
    fail(
      issue(
        'invalid-smooth-strength',
        `${commandPath}.strength`,
        index,
        'strength',
        strengthFound.message,
      ),
    )
  }
  const iterationsFound = validateSmoothIterations(command.iterations)
  if (iterationsFound) {
    fail(
      issue(
        'invalid-smooth-iterations',
        `${commandPath}.iterations`,
        index,
        'iterations',
        iterationsFound.message,
      ),
    )
  }
  if (command.region !== undefined) {
    const regionFound = validateSmoothRegion(command.region)
    if (regionFound) {
      fail(
        issue(
          'invalid-smooth-region',
          `${commandPath}.${regionFound.path}`,
          index,
          'region',
          regionFound.message,
        ),
      )
    }
  }

  // Indexed adjacency for this snapshot: neighbour indices plus
  // the boundary pin mask (an edge used by exactly one face pins
  // both endpoints). Unknown/duplicate vertex ids and self-edges
  // are corrupt topology, rejected before anything runs.
  const adjacency = buildMeshAdjacency(part.mesh)
  const indexById = new Map<string, number>()
  for (let vertexIndex = 0; vertexIndex < part.mesh.vertices.length; vertexIndex += 1) {
    const vertexId = part.mesh.vertices[vertexIndex].id
    if (indexById.has(vertexId)) {
      fail(
        issue(
          'invalid-topology',
          `${commandPath}.partId`,
          index,
          'partId',
          `part "${part.id}" contains duplicate vertex "${vertexId}"`,
        ),
      )
    }
    indexById.set(vertexId, vertexIndex)
  }
  const neighbors: number[][] = part.mesh.vertices.map(() => [])
  const pinned: boolean[] = part.mesh.vertices.map(() => false)
  for (const edge of adjacency.edges) {
    const [firstId, secondId] = edge.vertexIds
    const first = indexById.get(firstId)
    const second = indexById.get(secondId)
    if (first === undefined || second === undefined) {
      const unknownId = first === undefined ? firstId : secondId
      fail(
        issue(
          'invalid-topology',
          `${commandPath}.partId`,
          index,
          'partId',
          `face "${edge.faceIds[0]}" references unknown vertex "${unknownId}"`,
        ),
      )
    }
    if (first === second) {
      fail(
        issue(
          'invalid-topology',
          `${commandPath}.partId`,
          index,
          'partId',
          `face "${edge.faceIds[0]}" contains a self-edge on vertex "${firstId}"`,
        ),
      )
    }
    neighbors[first].push(second)
    neighbors[second].push(first)
    if (edge.occurrences.length === 1) {
      pinned[first] = true
      pinned[second] = true
    }
  }
  for (const list of neighbors) list.sort((a, b) => a - b)

  // Cumulative modifier-work preflight (design B) before any pass
  // runs; zero strength charges no work.
  const neighborEntries = neighbors.reduce((total, list) => total + list.length, 0)
  const work =
    command.strength === 0
      ? 0
      : countSmoothWork(part.mesh.vertices.length, neighborEntries, command.iterations)
  if (work > 0 && affected.modifierWork + work > MAX_SMOOTH_WORK_PER_BATCH) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.iterations`,
        index,
        'iterations',
        `batch modifier work ${affected.modifierWork + work} (iterations x (vertices + neighbour entries), cumulative) exceeds the cap of ${MAX_SMOOTH_WORK_PER_BATCH}`,
      ),
    )
  }

  let plan
  try {
    plan = planSmooth(
      part.mesh.vertices.map((vertex) => vertex.position),
      { neighbors, pinned },
      {
        strength: command.strength,
        iterations: command.iterations,
        ...(command.region === undefined ? {} : { region: command.region }),
      },
    )
  } catch (error) {
    if (error instanceof SmoothPartError) {
      if (error.code === 'invalid-smooth-strength') {
        fail(issue('invalid-smooth-strength', `${commandPath}.strength`, index, 'strength', error.message))
      }
      if (error.code === 'invalid-smooth-iterations') {
        fail(issue('invalid-smooth-iterations', `${commandPath}.iterations`, index, 'iterations', error.message))
      }
      if (error.code === 'invalid-neighborhood') {
        fail(issue('invalid-topology', `${commandPath}.partId`, index, 'partId', error.message))
      }
      if (error.code === 'work-exceeded') {
        fail(
          issue(
            'expansion-budget-exceeded',
            `${commandPath}.iterations`,
            index,
            'iterations',
            error.message,
          ),
        )
      }
      fail(issue('collapsed-geometry', `${commandPath}.strength`, index, 'strength', error.message))
    }
    throw error
  }
  affected.modifierWork += plan.work
  if (plan.movedIndices.length === 0) {
    return working
  }

  const moved = new Set(plan.movedIndices)
  const vertices = part.mesh.vertices.map((vertex, vertexIndex) =>
    moved.has(vertexIndex) ? { ...vertex, position: plan.positions[vertexIndex] } : vertex,
  )
  const beforeById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const afterById = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const collapsedFaceId = findCollapsedFaceId(part.mesh.faces, beforeById, afterById)
  if (collapsedFaceId !== null) {
    fail(
      issue(
        'collapsed-geometry',
        `${commandPath}.strength`,
        index,
        'strength',
        `smoothing would collapse or invert face "${collapsedFaceId}"`,
      ),
    )
  }

  const movedIds = new Set(
    plan.movedIndices.map((vertexIndex) => part.mesh.vertices[vertexIndex].id),
  )
  const incidentFaceIds = part.mesh.faces
    .filter((face) => face.vertexIds.some((vertexId) => movedIds.has(vertexId)))
    .map((face) => face.id)

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? { ...candidate, mesh: { ...candidate.mesh, vertices } }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexIndex of plan.movedIndices) {
    recordAffected(affected, 'vertex', part.mesh.vertices[vertexIndex].id)
  }
  for (const faceId of incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `displace-part` (M05): seeded relief along averaged incident unit
 * normals through the pure copy-on-write `planDisplace` pass.
 * Normals are averaged from the original geometry first; every
 * vertex draws exactly one mulberry32 sample in stored order
 * (region-pinned vertices still draw), so equal seed+input repeat
 * exactly after undo and offsets stay within `|amplitude|`. Face
 * index loops are resolved here: a duplicate vertex id or a face
 * referencing an unknown vertex rejects `invalid-topology` on
 * partId, and a vertex that would move without an unambiguous
 * averaged normal rejects `ambiguous-normal` on partId. Topology,
 * face ids, UV order, paint, smooth-shading flags, materials, part
 * transform, pivot and parent are preserved — shading flags are
 * never read — and only part-local positions change. A face whose
 * Newell normal collapses or inverts against its source normal, or
 * a non-finite result, rejects with collapsed-geometry on
 * `amplitude` before anything is published. Zero amplitude charges
 * nothing and, like an empty part, is an exact no-op returning the
 * identical document (after validation).
 */
function applyDisplacePart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'displace-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const seedFound = validateDisplaceSeed(command.seed)
  if (seedFound) {
    fail(
      issue(
        'invalid-displace-seed',
        `${commandPath}.seed`,
        index,
        'seed',
        seedFound.message,
      ),
    )
  }
  const amplitudeFound = validateDisplaceAmplitude(command.amplitude)
  if (amplitudeFound) {
    fail(
      issue(
        'invalid-displace-amplitude',
        `${commandPath}.amplitude`,
        index,
        'amplitude',
        amplitudeFound.message,
      ),
    )
  }
  if (command.region !== undefined) {
    const regionFound = validateDisplaceRegion(command.region)
    if (regionFound) {
      fail(
        issue(
          'invalid-displace-region',
          `${commandPath}.${regionFound.path}`,
          index,
          'region',
          regionFound.message,
        ),
      )
    }
  }

  // Face loops as vertex indices for this snapshot. Duplicate
  // vertex ids and faces referencing unknown vertices are corrupt
  // topology, rejected before anything runs; repeated corners are
  // rejected by the pure pass as invalid-topology.
  const indexById = new Map<string, number>()
  for (let vertexIndex = 0; vertexIndex < part.mesh.vertices.length; vertexIndex += 1) {
    const vertexId = part.mesh.vertices[vertexIndex].id
    if (indexById.has(vertexId)) {
      fail(
        issue(
          'invalid-topology',
          `${commandPath}.partId`,
          index,
          'partId',
          `part "${part.id}" contains duplicate vertex "${vertexId}"`,
        ),
      )
    }
    indexById.set(vertexId, vertexIndex)
  }
  const faces = part.mesh.faces.map((face) => ({
    indices: face.vertexIds.map((vertexId) => {
      const vertexIndex = indexById.get(vertexId)
      if (vertexIndex === undefined) {
        fail(
          issue(
            'invalid-topology',
            `${commandPath}.partId`,
            index,
            'partId',
            `face "${face.id}" references unknown vertex "${vertexId}"`,
          ),
        )
      }
      return vertexIndex
    }),
  }))

  let plan
  try {
    plan = planDisplace(
      part.mesh.vertices.map((vertex) => vertex.position),
      faces,
      {
        seed: command.seed,
        amplitude: command.amplitude,
        ...(command.region === undefined ? {} : { region: command.region }),
      },
    )
  } catch (error) {
    if (error instanceof DisplacePartError) {
      if (error.code === 'invalid-displace-seed') {
        fail(issue('invalid-displace-seed', `${commandPath}.seed`, index, 'seed', error.message))
      }
      if (error.code === 'invalid-displace-amplitude') {
        fail(
          issue(
            'invalid-displace-amplitude',
            `${commandPath}.amplitude`,
            index,
            'amplitude',
            error.message,
          ),
        )
      }
      if (error.code === 'invalid-topology') {
        fail(issue('invalid-topology', `${commandPath}.partId`, index, 'partId', error.message))
      }
      if (error.code === 'ambiguous-normal') {
        fail(issue('ambiguous-normal', `${commandPath}.partId`, index, 'partId', error.message))
      }
      fail(issue('collapsed-geometry', `${commandPath}.amplitude`, index, 'amplitude', error.message))
    }
    throw error
  }
  if (plan.movedIndices.length === 0) {
    return working
  }

  const moved = new Set(plan.movedIndices)
  const vertices = part.mesh.vertices.map((vertex, vertexIndex) =>
    moved.has(vertexIndex) ? { ...vertex, position: plan.positions[vertexIndex] } : vertex,
  )
  const beforeById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const afterById = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const collapsedFaceId = findCollapsedFaceId(part.mesh.faces, beforeById, afterById)
  if (collapsedFaceId !== null) {
    fail(
      issue(
        'collapsed-geometry',
        `${commandPath}.amplitude`,
        index,
        'amplitude',
        `displacement would collapse or invert face "${collapsedFaceId}"`,
      ),
    )
  }

  const movedIds = new Set(
    plan.movedIndices.map((vertexIndex) => part.mesh.vertices[vertexIndex].id),
  )
  const incidentFaceIds = part.mesh.faces
    .filter((face) => face.vertexIds.some((vertexId) => movedIds.has(vertexId)))
    .map((face) => face.id)

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? { ...candidate, mesh: { ...candidate.mesh, vertices } }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexIndex of plan.movedIndices) {
    recordAffected(affected, 'vertex', part.mesh.vertices[vertexIndex].id)
  }
  for (const faceId of incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `subdivide-part` (M02): slice a straight extrusion at shared axial
 * planes through the pure `planSubdivision` pass. Eligibility, the
 * full replacement recount (generated-mesh caps) and the batch
 * expansion ledger are all preflighted before anything is built:
 * unsupported meshes reject `unsupported-geometry` on partId, caps
 * reject `expansion-budget-exceeded` on segments. Each distinct axial
 * edge cut is created once and shared by neighbouring strips (one
 * shared vertex per edge per cut); the first strip keeps the source
 * face id, mapped UVs interpolate per face edge, and end caps plus
 * original vertices are retained by reference. Only the target part's
 * mesh arrays change — transform, pivot, parent, tracks and paint
 * textures are preserved (new strips share the source slot).
 */
function applySubdividePart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'subdivide-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const segmentsFound = validateSubdivideSegments(command.segments)
  if (segmentsFound) {
    fail(
      issue(
        'invalid-segments',
        `${commandPath}.segments`,
        index,
        'segments',
        segmentsFound.message,
      ),
    )
  }

  const spec = { axis: command.axis, segments: command.segments }
  const meshLike = { vertices: part.mesh.vertices, faces: part.mesh.faces }
  let counts
  try {
    counts = countSubdivision(meshLike, spec)
  } catch (error) {
    if (error instanceof SubdividePartError) {
      if (error.code === 'expansion-budget-exceeded') {
        fail(
          issue(
            'expansion-budget-exceeded',
            `${commandPath}.segments`,
            index,
            'segments',
            error.message,
          ),
        )
      }
      fail(
        issue(
          'unsupported-geometry',
          `${commandPath}.partId`,
          index,
          'partId',
          error.message,
        ),
      )
    }
    throw error
  }

  // Batch ledger preflight (the generic post-command accounting remains
  // the backstop): new strip faces and inserted vertices charge
  // against the shared totals before construction.
  const ledger = affected.expansion
  const batchFaces = ledger.generatedFaces + counts.newFaces
  const batchWork =
    ledger.generatedParts + batchFaces + ledger.generatedVertices + counts.insertedVertices
  if (batchFaces > MAX_GENERATED_FACES_PER_BATCH) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.segments`,
        index,
        'segments',
        `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
      ),
    )
  }
  if (batchWork > MAX_EXPANSION_WORK_PER_BATCH) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.segments`,
        index,
        'segments',
        `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
      ),
    )
  }

  const occupiedVertexIds = new Set<string>()
  const occupiedFaceIds = new Set<string>()
  for (const candidate of working.parts) {
    for (const vertex of candidate.mesh.vertices) occupiedVertexIds.add(vertex.id)
    for (const face of candidate.mesh.faces) occupiedFaceIds.add(face.id)
  }

  let plan
  try {
    plan = planSubdivision(meshLike, spec, {
      vertexIds: occupiedVertexIds,
      faceIds: occupiedFaceIds,
    })
  } catch (error) {
    if (error instanceof SubdividePartError) {
      if (error.code === 'expansion-budget-exceeded') {
        fail(
          issue(
            'expansion-budget-exceeded',
            `${commandPath}.segments`,
            index,
            'segments',
            error.message,
          ),
        )
      }
      if (error.code === 'collapsed-subdivision') {
        fail(
          issue(
            'collapsed-geometry',
            `${commandPath}.segments`,
            index,
            'segments',
            error.message,
          ),
        )
      }
      fail(
        issue(
          'unsupported-geometry',
          `${commandPath}.partId`,
          index,
          'partId',
          error.message,
        ),
      )
    }
    throw error
  }

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? {
            ...candidate,
            mesh: { ...candidate.mesh, vertices: plan.vertices, faces: plan.faces },
          }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexId of plan.insertedVertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  for (const faceId of plan.changedFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `shell-part` (M06): give a planar sheet a closed thin-solid
 * thickness through the pure `planShell` pass. Eligibility (indexed
 * boundary cycles: one simple convex boundary, consistently wound,
 * coplanar, solid faces only), the full replacement recount
 * (generated-mesh caps) and the batch expansion ledger are all
 * preflighted before anything is built: unsupported sheets reject
 * `unsupported-geometry` on partId, caps reject
 * `expansion-budget-exceeded` on thickness. Front faces keep their ids
 * and objects; one inner vertex per original is offset inward against
 * the sheet normal and shared by every incident inner face; inner
 * faces reverse their source loops, rim quads bridge only boundary
 * edges, and the built solid is rechecked for closed directed
 * incidence and positive signed volume before publishing. Only the
 * target part's mesh arrays change — transform, pivot, parent, tracks
 * and paint textures are preserved (inner/rim faces are solid copies).
 */
function applyShellPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'shell-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const thicknessFound = validateShellThickness(command.thickness)
  if (thicknessFound) {
    fail(
      issue(
        'invalid-thickness',
        `${commandPath}.thickness`,
        index,
        'thickness',
        thicknessFound.message,
      ),
    )
  }

  const spec = { thickness: command.thickness }
  const meshLike = { vertices: part.mesh.vertices, faces: part.mesh.faces }
  let counts
  try {
    counts = countShell(meshLike, spec)
  } catch (error) {
    if (error instanceof ShellPartError) {
      if (error.code === 'expansion-budget-exceeded') {
        fail(
          issue(
            'expansion-budget-exceeded',
            `${commandPath}.thickness`,
            index,
            'thickness',
            error.message,
          ),
        )
      }
      fail(
        issue(
          'unsupported-geometry',
          `${commandPath}.partId`,
          index,
          'partId',
          error.message,
        ),
      )
    }
    throw error
  }

  // Batch ledger preflight (the generic post-command accounting remains
  // the backstop): inner faces, rim bridges and inner vertices charge
  // against the shared totals before construction.
  const ledger = affected.expansion
  const batchFaces = ledger.generatedFaces + counts.newFaces
  const batchWork =
    ledger.generatedParts + batchFaces + ledger.generatedVertices + counts.insertedVertices
  if (batchFaces > MAX_GENERATED_FACES_PER_BATCH) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.thickness`,
        index,
        'thickness',
        `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
      ),
    )
  }
  if (batchWork > MAX_EXPANSION_WORK_PER_BATCH) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.thickness`,
        index,
        'thickness',
        `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
      ),
    )
  }

  const occupiedVertexIds = new Set<string>()
  const occupiedFaceIds = new Set<string>()
  for (const candidate of working.parts) {
    for (const vertex of candidate.mesh.vertices) occupiedVertexIds.add(vertex.id)
    for (const face of candidate.mesh.faces) occupiedFaceIds.add(face.id)
  }

  let plan
  try {
    plan = planShell(meshLike, spec, {
      vertexIds: occupiedVertexIds,
      faceIds: occupiedFaceIds,
    })
  } catch (error) {
    if (error instanceof ShellPartError) {
      if (error.code === 'expansion-budget-exceeded') {
        fail(
          issue(
            'expansion-budget-exceeded',
            `${commandPath}.thickness`,
            index,
            'thickness',
            error.message,
          ),
        )
      }
      if (error.code === 'collapsed-shell') {
        fail(
          issue(
            'collapsed-geometry',
            `${commandPath}.thickness`,
            index,
            'thickness',
            error.message,
          ),
        )
      }
      fail(
        issue(
          'unsupported-geometry',
          `${commandPath}.partId`,
          index,
          'partId',
          error.message,
        ),
      )
    }
    throw error
  }

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? {
            ...candidate,
            mesh: { ...candidate.mesh, vertices: plan.vertices, faces: plan.faces },
          }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexId of plan.insertedVertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  for (const faceId of plan.changedFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `bridge-loops` (M08): join two open boundary loops within one part
 * with solid strips through the pure `planBridgeLoops` pass. Loop
 * shape, opposite traversal, open-boundary and stitch-occupancy
 * checks, the S01 strip splits and the full replacement recount
 * (generated-mesh caps) preflight before anything is built:
 * ineligible loops reject `unsupported-geometry` on the offending
 * loop field, a collapsed/reversed strip rejects
 * `collapsed-geometry`, and caps reject
 * `expansion-budget-exceeded` on loopA (plus the batch ledger).
 * Existing faces/vertices are retained by reference — adjacent paint
 * and winding are never flipped; only solid bridge faces are
 * appended. Only the target part's mesh faces change.
 */
function applyBridgeLoops(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'bridge-loops' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const spec = {
    loopA: command.loopA,
    loopB: command.loopB,
    ...(command.baseColor !== undefined ? { baseColor: command.baseColor } : {}),
  }
  const meshLike = { vertices: part.mesh.vertices, faces: part.mesh.faces }
  const mapBridgeError = (error: BridgeLoopsError): never => {
    if (error.code === 'expansion-budget-exceeded') {
      fail(
        issue(
          'expansion-budget-exceeded',
          `${commandPath}.loopA`,
          index,
          'loopA',
          error.message,
        ),
      )
    }
    if (error.code === 'collapsed-bridge') {
      fail(
        issue(
          'collapsed-geometry',
          `${commandPath}.${error.path}`,
          index,
          error.path,
          error.message,
        ),
      )
    }
    return fail(
      issue(
        'unsupported-geometry',
        `${commandPath}.${error.path}`,
        index,
        error.path,
        error.message,
      ),
    )
  }
  let counts
  try {
    counts = countBridgeLoops(meshLike, spec)
  } catch (error) {
    if (error instanceof BridgeLoopsError) mapBridgeError(error)
    throw error
  }

  // Batch ledger preflight (the generic post-command accounting
  // remains the backstop): new bridge faces charge against the
  // shared totals before construction.
  const ledger = affected.expansion
  const batchFaces = ledger.generatedFaces + counts.newFaces
  const batchWork =
    ledger.generatedParts + batchFaces + ledger.generatedVertices + counts.insertedVertices
  if (batchFaces > MAX_GENERATED_FACES_PER_BATCH) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.loopA`,
        index,
        'loopA',
        `batch generated ${batchFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
      ),
    )
  }
  if (batchWork > MAX_EXPANSION_WORK_PER_BATCH) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.loopA`,
        index,
        'loopA',
        `batch generated ${batchWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
      ),
    )
  }

  const occupiedVertexIds = new Set<string>()
  const occupiedFaceIds = new Set<string>()
  for (const candidate of working.parts) {
    for (const vertex of candidate.mesh.vertices) occupiedVertexIds.add(vertex.id)
    for (const face of candidate.mesh.faces) occupiedFaceIds.add(face.id)
  }

  let plan
  try {
    plan = planBridgeLoops(meshLike, spec, {
      vertexIds: occupiedVertexIds,
      faceIds: occupiedFaceIds,
    })
  } catch (error) {
    if (error instanceof BridgeLoopsError) mapBridgeError(error)
    throw error
  }

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? {
            ...candidate,
            mesh: { ...candidate.mesh, vertices: plan.vertices, faces: plan.faces },
          }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const faceId of plan.changedFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * A world matrix is singular when its determinant vanishes against
 * its column norms (the `weldOperands` convention) or any element is
 * non-finite.
 */
function conformWorldMatrixSingular(matrix: THREE.Matrix4): boolean {
  const elements = matrix.elements
  if (elements.some((value) => !Number.isFinite(value))) {
    return true
  }
  const determinant = matrix.determinant()
  if (!Number.isFinite(determinant)) {
    return true
  }
  const reference =
    Math.hypot(elements[0], elements[1], elements[2]) *
    Math.hypot(elements[4], elements[5], elements[6]) *
    Math.hypot(elements[8], elements[9], elements[10])
  if (!(reference > 0)) {
    return true
  }
  return Math.abs(determinant) <= 1e-9 * reference
}

/**
 * `conform-part` (M07): move a source part onto a different target
 * part along a signed source-local axis through the pure staged
 * `planConform` pass. Target triangles are built in stored face
 * order (then `triangulateFace` order) and transformed into source
 * space through the relative world matrix
 * `inverse(sourceWorld) x targetWorld`, composing each part's
 * parent chain, so source and target may sit in different
 * transformed groups; the target record itself is never modified
 * and may be locked. Singular source/target world transforms
 * reject `singular-transform` on the offending field, duplicate
 * vertex ids and target faces referencing unknown vertices reject
 * `invalid-topology`, and the source-count x target-triangles work
 * preflights the cumulative modifier-work cap before any ray runs.
 * Any missed vertex rejects `no-hit` on targetPartId before
 * anything is published (positions and paint untouched). Topology,
 * face ids, UV order, paint, materials, transforms, pivots and
 * parents are preserved — only source part-local positions change.
 * A face whose Newell normal collapses or inverts against its
 * source normal, or a non-finite result, rejects
 * `collapsed-geometry` on `maxDistance`. An already-conformed
 * source is an exact no-op returning the identical document.
 */
function applyConformPart(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'conform-part' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  if (command.targetPartId === command.partId) {
    fail(
      issue(
        'invalid-target',
        `${commandPath}.targetPartId`,
        index,
        'targetPartId',
        'targetPartId must differ from partId',
      ),
    )
  }
  const target = working.parts.find((candidate) => candidate.id === command.targetPartId)
  if (target === undefined) {
    const wrongKind = working.groups.some((group) => group.id === command.targetPartId)
    fail(
      issue(
        'unknown-part',
        `${commandPath}.targetPartId`,
        index,
        'targetPartId',
        wrongKind
          ? `"${command.targetPartId}" is a group, not a part`
          : `unknown part "${command.targetPartId}"`,
      ),
    )
  }

  const axisFound = validateConformAxis(command.axis)
  if (axisFound) {
    fail(
      issue(
        'invalid-axis',
        `${commandPath}.${axisFound.path}`,
        index,
        axisFound.path,
        axisFound.message,
      ),
    )
  }
  const directionFound = validateConformDirection(command.direction)
  if (directionFound) {
    fail(
      issue(
        'invalid-direction',
        `${commandPath}.direction`,
        index,
        'direction',
        directionFound.message,
      ),
    )
  }
  const maxDistanceFound = validateConformMaxDistance(command.maxDistance)
  if (maxDistanceFound) {
    fail(
      issue(
        'invalid-max-distance',
        `${commandPath}.maxDistance`,
        index,
        'maxDistance',
        maxDistanceFound.message,
      ),
    )
  }

  // Duplicate source vertex ids make moved-index reporting ambiguous.
  const sourceIndexById = new Map<string, number>()
  for (let vertexIndex = 0; vertexIndex < part.mesh.vertices.length; vertexIndex += 1) {
    const vertexId = part.mesh.vertices[vertexIndex].id
    if (sourceIndexById.has(vertexId)) {
      fail(
        issue(
          'invalid-topology',
          `${commandPath}.partId`,
          index,
          'partId',
          `part "${part.id}" contains duplicate vertex "${vertexId}"`,
        ),
      )
    }
    sourceIndexById.set(vertexId, vertexIndex)
  }

  // Relative world transform into source space; singular transforms
  // on either side reject before any triangle is built.
  const groupsById = buildGroupLookup(working)
  const sourceWorld = createPartWorldMatrix(part, working, undefined, groupsById)
  if (conformWorldMatrixSingular(sourceWorld)) {
    fail(
      issue(
        'singular-transform',
        `${commandPath}.partId`,
        index,
        'partId',
        `source part "${part.id}" has a singular world transform`,
      ),
    )
  }
  const targetWorld = createPartWorldMatrix(target, working, undefined, groupsById)
  if (conformWorldMatrixSingular(targetWorld)) {
    fail(
      issue(
        'singular-transform',
        `${commandPath}.targetPartId`,
        index,
        'targetPartId',
        `target part "${target.id}" has a singular world transform`,
      ),
    )
  }
  const relative = sourceWorld.clone().invert().multiply(targetWorld)
  if (relative.elements.some((value) => !Number.isFinite(value))) {
    fail(
      issue(
        'singular-transform',
        `${commandPath}.partId`,
        index,
        'partId',
        `relative transform from target "${target.id}" to source "${part.id}" is not finite`,
      ),
    )
  }

  // Target triangles in source space, stored face order then
  // triangulateFace order (the tie-break order). Scene-intersection
  // conventions: degenerate faces (null normal) contribute no
  // triangles; unknown/duplicate references are corrupt topology.
  const targetPositionById = new Map<string, number>()
  for (let vertexIndex = 0; vertexIndex < target.mesh.vertices.length; vertexIndex += 1) {
    const vertexId = target.mesh.vertices[vertexIndex].id
    if (targetPositionById.has(vertexId)) {
      fail(
        issue(
          'invalid-topology',
          `${commandPath}.targetPartId`,
          index,
          'targetPartId',
          `target part "${target.id}" contains duplicate vertex "${vertexId}"`,
        ),
      )
    }
    targetPositionById.set(vertexId, vertexIndex)
  }
  const toSourceSpace = (position: { x: number; y: number; z: number }) => {
    const point = new THREE.Vector3(position.x, position.y, position.z).applyMatrix4(relative)
    return { x: point.x, y: point.y, z: point.z }
  }
  const triangles: ConformTriangle[] = []
  for (const face of target.mesh.faces) {
    if (face.vertexIds.length < 3) {
      fail(
        issue(
          'invalid-topology',
          `${commandPath}.targetPartId`,
          index,
          'targetPartId',
          `target face "${face.id}" has fewer than three corners`,
        ),
      )
    }
    const corners: Array<{ x: number; y: number; z: number }> = []
    for (const vertexId of face.vertexIds) {
      const vertexIndex = targetPositionById.get(vertexId)
      if (vertexIndex === undefined) {
        fail(
          issue(
            'invalid-topology',
            `${commandPath}.targetPartId`,
            index,
            'targetPartId',
            `target face "${face.id}" references unknown vertex "${vertexId}"`,
          ),
        )
      }
      corners.push(target.mesh.vertices[vertexIndex].position)
    }
    const normal = faceNormal(corners, 1e-12)
    if (normal === null) {
      continue
    }
    for (const indices of triangulateFace(corners, normal)) {
      triangles.push({
        a: toSourceSpace(corners[indices[0]]),
        b: toSourceSpace(corners[indices[1]]),
        c: toSourceSpace(corners[indices[2]]),
      })
    }
  }

  // Cumulative modifier-work preflight (design B) before any ray
  // runs; the pure pass re-checks the per-command cap itself.
  const work = countConformWork(part.mesh.vertices.length, triangles.length)
  if (work > 0 && affected.modifierWork + work > MAX_CONFORM_WORK_PER_BATCH) {
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.targetPartId`,
        index,
        'targetPartId',
        `batch modifier work ${affected.modifierWork + work} (source vertices x target triangles, cumulative) exceeds the cap of ${MAX_CONFORM_WORK_PER_BATCH}`,
      ),
    )
  }

  let plan
  try {
    plan = planConform(
      part.mesh.vertices.map((vertex) => vertex.position),
      triangles,
      {
        axis: command.axis,
        direction: command.direction,
        maxDistance: command.maxDistance,
      },
    )
  } catch (error) {
    if (error instanceof ConformPartError) {
      if (error.code === 'invalid-direction') {
        fail(issue('invalid-direction', `${commandPath}.direction`, index, 'direction', error.message))
      }
      if (error.code === 'invalid-max-distance') {
        fail(issue('invalid-max-distance', `${commandPath}.maxDistance`, index, 'maxDistance', error.message))
      }
      if (error.code === 'invalid-axis') {
        fail(issue('invalid-axis', `${commandPath}.axis`, index, 'axis', error.message))
      }
      if (error.code === 'work-exceeded') {
        fail(
          issue(
            'expansion-budget-exceeded',
            `${commandPath}.targetPartId`,
            index,
            'targetPartId',
            error.message,
          ),
        )
      }
      if (error.code === 'no-hit') {
        fail(
          issue(
            'no-hit',
            `${commandPath}.targetPartId`,
            index,
            'targetPartId',
            error.message,
          ),
        )
      }
      fail(issue('collapsed-geometry', `${commandPath}.maxDistance`, index, 'maxDistance', error.message))
    }
    throw error
  }
  affected.modifierWork += plan.work
  if (plan.movedIndices.length === 0) {
    return working
  }

  const moved = new Set(plan.movedIndices)
  const vertices = part.mesh.vertices.map((vertex, vertexIndex) =>
    moved.has(vertexIndex) ? { ...vertex, position: plan.positions[vertexIndex] } : vertex,
  )
  const beforeById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const afterById = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const collapsedFaceId = findCollapsedFaceId(part.mesh.faces, beforeById, afterById)
  if (collapsedFaceId !== null) {
    fail(
      issue(
        'collapsed-geometry',
        `${commandPath}.maxDistance`,
        index,
        'maxDistance',
        `conform would collapse or invert face "${collapsedFaceId}"`,
      ),
    )
  }

  const movedIds = new Set(
    plan.movedIndices.map((vertexIndex) => part.mesh.vertices[vertexIndex].id),
  )
  const incidentFaceIds = part.mesh.faces
    .filter((face) => face.vertexIds.some((vertexId) => movedIds.has(vertexId)))
    .map((face) => face.id)

  const next: ProjectDocument = {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id
        ? { ...candidate, mesh: { ...candidate.mesh, vertices } }
        : candidate,
    ),
  }
  recordAffected(affected, 'part', part.id)
  for (const vertexIndex of plan.movedIndices) {
    recordAffected(affected, 'vertex', part.mesh.vertices[vertexIndex].id)
  }
  for (const faceId of incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * `connect-points` (G06): one box/cylinder strut between two world
 * endpoints. The part is posed by midpoint, shortest-arc signed-axis
 * rotation from +Y to the normalized direction (deterministic roll),
 * and scale transverse-size × length, so both ends land exactly on
 * the endpoints. With a parent group, endpoints convert
 * world→parent-local; the parent world matrix must be a similarity
 * (uniform scale + rotation) or the transverse size cannot represent
 * (`parent-shear`). All validation preflights before creation.
 */
function applyConnectPoints(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'connect-points' }>,
  index: number,
  baseRevision: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`

  if (!Number.isFinite(command.size) || command.size <= 0) {
    fail(
      issue(
        'invalid-dimensions',
        `${commandPath}.size`,
        index,
        'size',
        'expected size to be a finite positive number',
      ),
    )
  }
  if (
    command.segments !== undefined &&
    command.primitive !== 'cylinder'
  ) {
    fail(
      issue(
        'invalid-segments',
        `${commandPath}.segments`,
        index,
        'segments',
        'segments is only supported for cylinder primitives',
      ),
    )
  }

  if (command.partId !== undefined) {
    const usedIds = new Set<string>([
      ...working.groups.map((group) => group.id),
      ...working.parts.map((part) => part.id),
    ])
    if (usedIds.has(command.partId)) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.partId`,
          index,
          'partId',
          `id "${command.partId}" is already used by another node`,
        ),
      )
    }
  }
  const id = command.partId
    ?? generatePartId(working, command.primitive, baseRevision, index)
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )

  let parentScale = 1
  let inverseParent: THREE.Matrix4 | null = null
  if (parentGroupId !== null) {
    const ancestorSeen = new Set<string>()
    let ancestor: string | null = parentGroupId
    while (ancestor !== null && !ancestorSeen.has(ancestor)) {
      ancestorSeen.add(ancestor)
      if (viewState.lockedPartIds.has(ancestor)) {
        fail(
          issue(
            'part-locked',
            `${commandPath}.parentGroupId`,
            index,
            'parentGroupId',
            `parent group "${ancestor}" is locked`,
          ),
        )
      }
      ancestor =
        working.groups.find((group) => group.id === ancestor)?.parentGroupId ??
        null
    }
    const parentRecord = working.groups.find((group) => group.id === parentGroupId)!
    const parentWorld = createNodeWorldMatrix(parentRecord, working)
    const e = parentWorld.elements
    const columns = [
      new THREE.Vector3(e[0], e[1], e[2]),
      new THREE.Vector3(e[4], e[5], e[6]),
      new THREE.Vector3(e[8], e[9], e[10]),
    ]
    const norms = columns.map((column) => column.length())
    if (norms.some((norm) => !(norm > 0))) {
      fail(
        issue(
          'singular-parent',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          `parent group "${parentGroupId}" has a singular world matrix`,
        ),
      )
    }
    parentScale = norms[0]
    const similar =
      norms.every((norm) => Math.abs(norm - parentScale) <= 1e-6 * parentScale) &&
      Math.abs(columns[0].dot(columns[1])) <= 1e-6 * norms[0] * norms[1] &&
      Math.abs(columns[0].dot(columns[2])) <= 1e-6 * norms[0] * norms[2] &&
      Math.abs(columns[1].dot(columns[2])) <= 1e-6 * norms[1] * norms[2]
    if (!similar) {
      fail(
        issue(
          'parent-shear',
          `${commandPath}.parentGroupId`,
          index,
          'parentGroupId',
          `parent group "${parentGroupId}" world matrix is not a similarity (non-uniform scale or shear); the transverse size cannot represent`,
        ),
      )
    }
    inverseParent = parentWorld.clone().invert()
  }

  const toLocal = (world: Vec3): THREE.Vector3 => {
    const point = new THREE.Vector3(world.x, world.y, world.z)
    return inverseParent === null ? point : point.applyMatrix4(inverseParent)
  }
  const localFrom = toLocal(command.from)
  const localTo = toLocal(command.to)
  const delta = localTo.clone().sub(localFrom)
  const length = delta.length()
  if (!Number.isFinite(length) || !(length > 0)) {
    fail(
      issue(
        'zero-extent',
        `${commandPath}.to`,
        index,
        'to',
        'connect-points endpoints must differ (zero length)',
      ),
    )
  }
  const direction = delta.clone().divideScalar(length)
  const rotation = normalizeQuaternion(
    shortestArcQuaternion({ x: 0, y: 1, z: 0 }, { x: direction.x, y: direction.y, z: direction.z }),
  )
  const midpoint = localFrom.clone().add(localTo).multiplyScalar(0.5)
  const transverse = command.size / parentScale

  let part: ReturnType<typeof createPrimitivePart>
  try {
    part = createPrimitivePart({
      id,
      name: command.name ?? primitiveDisplayName(command.primitive),
      kind: command.primitive,
      parentGroupId,
      baseColor: command.baseColor ? cloneRgba(command.baseColor) : undefined,
      segments: command.segments as 8 | 16 | 32 | undefined,
      transform: {
        position: { x: midpoint.x, y: midpoint.y, z: midpoint.z },
        rotation,
        scale: { x: transverse, y: length, z: transverse },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('segments')) {
      fail(
        issue(
          'invalid-segments',
          `${commandPath}.segments`,
          index,
          'segments',
          message,
        ),
      )
    }
    throw error
  }

  recordAffected(affected, 'part', part.id)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  return { ...working, parts: [...working.parts, part] }
}

/**
 * `distribute-details` (G08): scatter copies of one detail part across
 * selected faces. Faces are triangulated (fan) in world space and
 * sampled with probability proportional to world triangle area; each
 * attempt draws face, then barycentric coordinates from the scatter
 * mulberry32 stream, so equal seed+input reproduces identical anchors.
 * Anchors are placed exactly on the sampled triangles; optional
 * minSeparation resamples too-close anchors within the scatter attempt
 * budgets (100 per copy, 4096 per command) and exhaustion rejects
 * `distribute-placement-failed` leaving no copies. Copies follow
 * duplicate-part semantics under the source parent, preflighted
 * against the shared expansion budgets.
 */
function applyDistributeDetails(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'distribute-details' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = working.parts.find((candidate) => candidate.id === command.partId)
  if (part === undefined) {
    const wrongKind = working.groups.some((group) => group.id === command.partId)
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partId`,
        index,
        'partId',
        wrongKind
          ? `"${command.partId}" is a group, not a part`
          : `unknown part "${command.partId}"`,
      ),
    )
  }
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )
  const ancestorSeen = new Set<string>()
  let ancestorId = part.parentGroupId
  while (ancestorId !== null && !ancestorSeen.has(ancestorId)) {
    ancestorSeen.add(ancestorId)
    if (viewState.lockedPartIds.has(ancestorId)) {
      fail(
        issue(
          'part-locked',
          `${commandPath}.partId`,
          index,
          'partId',
          `ancestor group "${ancestorId}" is locked`,
        ),
      )
    }
    ancestorId =
      working.groups.find((group) => group.id === ancestorId)?.parentGroupId ??
      null
  }

  // Resolve surface faces (explicit ids XOR selector, at most 64).
  interface SurfaceFace {
    faceId: string
    partIndex: number
    faceIndex: number
  }
  let surfaceFaces: SurfaceFace[]
  let targetPath: string
  let targetField: string
  if (command.selector !== undefined) {
    targetPath = `${commandPath}.selector`
    targetField = 'selector'
    const matches = resolveFaceSelector(working, command.selector, commandPath, index)
    if (matches.length > MAX_PAINT_PATTERN_FACES) {
      fail(
        issue(
          'face-selector-too-large',
          targetPath,
          index,
          'selector',
          `selector matched ${matches.length} faces, exceeding the cap of ${MAX_PAINT_PATTERN_FACES}`,
        ),
      )
    }
    surfaceFaces = matches.map((match) => ({
      faceId: match.faceId,
      partIndex: match.partIndex,
      faceIndex: match.faceIndex,
    }))
  } else {
    targetPath = `${commandPath}.faceIds`
    targetField = 'faceIds'
    surfaceFaces = (command.faceIds ?? []).map((faceId, faceIndex) => {
      const located = locateFace(working, faceId)
      if (located === null) {
        fail(
          issue(
            'unknown-face',
            `${commandPath}.faceIds[${faceIndex}]`,
            index,
            'faceIds',
            `unknown face "${faceId}"`,
          ),
        )
      }
      return {
        faceId,
        partIndex: located.partIndex,
        faceIndex: working.parts[located.partIndex].mesh.faces.indexOf(located.face),
      }
    })
  }

  interface SurfaceTriangle {
    a: THREE.Vector3
    b: THREE.Vector3
    c: THREE.Vector3
    area: number
    normal: THREE.Vector3
  }
  const triangles: SurfaceTriangle[] = []
  const partWorldCache = new Map<number, THREE.Matrix4>()
  const worldOfPart = (partIndex: number): THREE.Matrix4 => {
    let cached = partWorldCache.get(partIndex)
    if (cached === undefined) {
      cached = createNodeWorldMatrix(working.parts[partIndex], working)
      partWorldCache.set(partIndex, cached)
    }
    return cached
  }
  for (const surface of surfaceFaces) {
    const owner = working.parts[surface.partIndex]
    requireUnlocked(
      partLockedBlock(working, owner.id, viewState),
      commandPath,
      index,
      targetField,
    )
    const face = owner.mesh.faces[surface.faceIndex]
    const world = worldOfPart(surface.partIndex)
    const worldVertex = (vertexId: string): THREE.Vector3 => {
      const vertex = owner.mesh.vertices.find((candidate) => candidate.id === vertexId)
      if (vertex === undefined) {
        fail(
          issue(
            'collapsed-geometry',
            targetPath,
            index,
            targetField,
            `face "${surface.faceId}" references missing vertex "${vertexId}"`,
          ),
        )
      }
      return new THREE.Vector3(
        vertex.position.x, vertex.position.y, vertex.position.z,
      ).applyMatrix4(world)
    }
    for (let corner = 1; corner + 1 < face.vertexIds.length; corner += 1) {
      const a = worldVertex(face.vertexIds[0])
      const b = worldVertex(face.vertexIds[corner])
      const c = worldVertex(face.vertexIds[corner + 1])
      const ab = b.clone().sub(a)
      const ac = c.clone().sub(a)
      const cross = new THREE.Vector3().crossVectors(ab, ac)
      const area = cross.length() / 2
      if (!Number.isFinite(area)) {
        fail(
          issue(
            'collapsed-geometry',
            targetPath,
            index,
            targetField,
            `face "${surface.faceId}" has a non-finite triangle area`,
          ),
        )
      }
      if (area <= 0) continue
      triangles.push({ a, b, c, area, normal: cross.normalize() })
    }
  }
  const totalArea = triangles.reduce((sum, triangle) => sum + triangle.area, 0)
  if (triangles.length === 0 || !(totalArea > 0) || !Number.isFinite(totalArea)) {
    fail(
      issue(
        'collapsed-geometry',
        targetPath,
        index,
        targetField,
        'selected faces have no measurable area to distribute over',
      ),
    )
  }
  const cumulative: number[] = []
  {
    let running = 0
    for (const triangle of triangles) {
      running += triangle.area
      cumulative.push(running)
    }
  }

  // Generated-id preflight for every copy.
  const takenNodeIds = new Set<string>([
    ...working.parts.map((candidate) => candidate.id),
    ...working.groups.map((group) => group.id),
  ])
  for (let step = 1; step <= command.count; step += 1) {
    const generatedId = `${command.idPrefix}-${step}`
    if (generatedId.length > MAX_STABLE_ID_LENGTH) {
      fail(
        issue(
          'invalid-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `generated id "${generatedId}" would exceed ${MAX_STABLE_ID_LENGTH} characters`,
        ),
      )
    }
    if (takenNodeIds.has(generatedId)) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `id "${generatedId}" is already used by another node`,
        ),
      )
    }
    takenNodeIds.add(generatedId)
  }

  // Parent frame for copy placement (copies live under the source parent).
  const parentGroup = part.parentGroupId === null
    ? null
    : working.groups.find((group) => group.id === part.parentGroupId) ?? null
  const parentWorld = parentGroup === null
    ? new THREE.Matrix4()
    : createNodeWorldMatrix(parentGroup, working)
  const inverseParent = parentWorld.clone().invert()
  const parentQuaternion = new THREE.Quaternion()
  {
    const ignoredPos = new THREE.Vector3()
    const ignoredScale = new THREE.Vector3()
    parentWorld.decompose(ignoredPos, parentQuaternion, ignoredScale)
  }

  // Sampling: scatter stream, 3 draws per attempt (+1 scale draw on accept).
  const nextUint32 = createScatterUint32Stream(command.seed)
  const nextUnit = (): number => nextUint32() / 4294967295
  const minSeparation = command.minSeparation ?? 0
  const placements = new Map<number, {
    position: Vec3
    rotation: Quaternion
    scale: Vec3
  }>()
  const anchors: THREE.Vector3[] = []
  let totalAttempts = 0
  for (let step = 1; step <= command.count; step += 1) {
    let placed = false
    for (let attempt = 0; attempt < MAX_SCATTER_ATTEMPTS_PER_COPY; attempt += 1) {
      totalAttempts += 1
      if (totalAttempts > MAX_SCATTER_ATTEMPTS_PER_COMMAND) {
        fail(
          issue(
            'distribute-placement-failed',
            `${commandPath}.count`,
            index,
            'count',
            `distribute-details exceeded ${MAX_SCATTER_ATTEMPTS_PER_COMMAND} total attempts before placing copy ${step}`,
          ),
        )
      }
      const pick = nextUnit() * totalArea
      let triangleIndex = cumulative.findIndex((boundary) => pick <= boundary)
      if (triangleIndex < 0) triangleIndex = triangles.length - 1
      const triangle = triangles[triangleIndex]
      const u1 = nextUnit()
      const u2 = nextUnit()
      const root = Math.sqrt(u1)
      const anchorWorld = triangle.a.clone()
        .addScaledVector(triangle.b.clone().sub(triangle.a), root * (1 - u2))
        .addScaledVector(triangle.c.clone().sub(triangle.a), root * u2)
      if (
        minSeparation > 0 &&
        anchors.some(
          (accepted) => accepted.distanceToSquared(anchorWorld) < minSeparation ** 2,
        )
      ) {
        continue
      }
      let scaleScalar = 1
      if (command.scaleRange !== undefined) {
        const unit = nextUnit()
        scaleScalar = Math.min(
          command.scaleRange.max,
          Math.max(
            command.scaleRange.min,
            command.scaleRange.min + unit * (command.scaleRange.max - command.scaleRange.min),
          ),
        )
      }
      const local = anchorWorld.clone().applyMatrix4(inverseParent)
      let rotation = { ...part.rotation }
      if (command.alignToNormal === true) {
        const worldRotation = shortestArcQuaternion(
          { x: 0, y: 1, z: 0 },
          { x: triangle.normal.x, y: triangle.normal.y, z: triangle.normal.z },
        )
        const worldQuat = new THREE.Quaternion(
          worldRotation.x, worldRotation.y, worldRotation.z, worldRotation.w,
        )
        const localQuat = parentQuaternion.clone().invert().multiply(worldQuat)
        rotation = normalizeQuaternion({
          x: localQuat.x, y: localQuat.y, z: localQuat.z, w: localQuat.w,
        })
      }
      placements.set(step, {
        position: { x: local.x, y: local.y, z: local.z },
        rotation,
        scale: {
          x: part.scale.x * scaleScalar,
          y: part.scale.y * scaleScalar,
          z: part.scale.z * scaleScalar,
        },
      })
      anchors.push(anchorWorld)
      placed = true
      break
    }
    if (!placed) {
      fail(
        issue(
          'distribute-placement-failed',
          `${commandPath}.count`,
          index,
          'count',
          `distribute-details could not place copy ${step} within ${MAX_SCATTER_ATTEMPTS_PER_COPY} attempts per copy (${totalAttempts} attempts used); the separation may be unsatisfiable over the selected faces`,
        ),
      )
    }
  }

  const budgetFail = (message: string): never =>
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.count`,
        index,
        'count',
        message,
      ),
    )
  const generatedFaces = command.count * part.mesh.faces.length
  const generatedVertices = command.count * part.mesh.vertices.length
  const generatedWork = command.count + generatedFaces + generatedVertices
  if (generatedFaces > MAX_EXPANSION_FACES_PER_COMMAND) {
    budgetFail(
      `distribute-details would generate ${generatedFaces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`,
    )
  }
  const cumulativeParts = affected.expansion.generatedParts + command.count
  if (cumulativeParts > MAX_GENERATED_PARTS_PER_BATCH) {
    budgetFail(
      `batch would generate ${cumulativeParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`,
    )
  }
  const cumulativeFaces = affected.expansion.generatedFaces + generatedFaces
  if (cumulativeFaces > MAX_GENERATED_FACES_PER_BATCH) {
    budgetFail(
      `batch would generate ${cumulativeFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
    )
  }
  const cumulativeWork =
    affected.expansion.generatedParts +
    affected.expansion.generatedFaces +
    affected.expansion.generatedVertices +
    generatedWork
  if (cumulativeWork > MAX_EXPANSION_WORK_PER_BATCH) {
    budgetFail(
      `batch would generate ${cumulativeWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
    )
  }

  const initialWorking = working
  for (let step = 1; step <= command.count; step += 1) {
    const generatedId = `${command.idPrefix}-${step}`
    let result: ReturnType<typeof duplicatePart>
    try {
      result = duplicatePart(working, part.id, {
        id: generatedId,
        name: `${part.name} ${step}`,
      })
    } catch (error) {
      if (error instanceof PaintAllocationError) {
        fail(
          issue(
            'paint-allocation-failed',
            `${commandPath}.idPrefix`,
            index,
            'idPrefix',
            `could not allocate a paint region for the copy "${generatedId}"`,
          ),
        )
      }
      const message = error instanceof Error ? error.message : ''
      if (message.includes('already exists')) {
        fail(
          issue(
            'duplicate-id',
            `${commandPath}.idPrefix`,
            index,
            'idPrefix',
            message,
          ),
        )
      }
      fail(
        issue(
          'copy-failed',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          message || 'failed to copy the detail part',
        ),
      )
    }
    const placement = placements.get(step)!
    working = {
      ...result.document,
      parts: result.document.parts.map((candidate) =>
        candidate.id === generatedId
          ? {
              ...candidate,
              position: placement.position,
              rotation: placement.rotation,
              scale: placement.scale,
            }
          : candidate,
      ),
    }
    const copy = result.document.parts.find(
      (candidate) => candidate.id === generatedId,
    )!
    recordAffected(affected, 'part', generatedId)
    for (const face of copy.mesh.faces) {
      recordAffected(affected, 'face', face.id)
    }
  }

  recordTextureChanges(initialWorking, working, affected)
  recordClipChanges(initialWorking, working, affected)
  return working
}

/**
 * `detail-preset` (rei.1): plan one seeded industrial preset over bounded
 * surface faces and publish the removable group assembly. Surface parts
 * are read-only; only the output group and fresh flat parts are added.
 * Locked scope parts (and locked ancestors) reject before planning, the
 * planner reports hidden/unsupported/tight faces as skipped, and the
 * expansion ledger preflights generated parts, faces and vertices before
 * any part is materialized.
 */
function applyDetailPreset(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'detail-preset' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const takenNodeIds = new Set<string>([
    ...working.parts.map((part) => part.id),
    ...working.groups.map((group) => group.id),
  ])
  if (takenNodeIds.has(command.groupId)) {
    fail(
      issue(
        'duplicate-id',
        `${commandPath}.groupId`,
        index,
        'groupId',
        `id "${command.groupId}" is already used by another node`,
      ),
    )
  }
  takenNodeIds.add(command.groupId)
  const parentGroupId = resolveParentGroupId(
    working,
    command.parentGroupId,
    commandPath,
    index,
  )
  {
    const ancestorSeen = new Set<string>()
    let ancestor: string | null = parentGroupId
    while (ancestor !== null && !ancestorSeen.has(ancestor)) {
      ancestorSeen.add(ancestor)
      if (viewState.lockedPartIds.has(ancestor)) {
        fail(
          issue(
            'part-locked',
            `${commandPath}.parentGroupId`,
            index,
            'parentGroupId',
            `ancestor group "${ancestor}" is locked`,
          ),
        )
      }
      ancestor =
        working.groups.find((group) => group.id === ancestor)?.parentGroupId ??
        null
    }
  }

  let faces: SeededDetailFaceRef[]
  let targetPath: string
  let targetField: 'faceIds' | 'selector'
  if (command.selector !== undefined) {
    targetPath = `${commandPath}.selector`
    targetField = 'selector'
    const matches = resolveFaceSelector(working, command.selector, commandPath, index)
    if (matches.length > MAX_PAINT_PATTERN_FACES) {
      fail(
        issue(
          'face-selector-too-large',
          targetPath,
          index,
          'selector',
          `selector matched ${matches.length} faces, exceeding the cap of ${MAX_PAINT_PATTERN_FACES}`,
        ),
      )
    }
    faces = matches.map((match) => ({
      faceId: match.faceId,
      partIndex: match.partIndex,
      faceIndex: match.faceIndex,
    }))
  } else {
    targetPath = `${commandPath}.faceIds`
    targetField = 'faceIds'
    faces = (command.faceIds ?? []).map((faceId, faceIndex) => {
      const located = locateFace(working, faceId)
      if (located === null) {
        fail(
          issue(
            'unknown-face',
            `${commandPath}.faceIds[${faceIndex}]`,
            index,
            'faceIds',
            `unknown face "${faceId}"`,
          ),
        )
      }
      return {
        faceId,
        partIndex: located.partIndex,
        faceIndex: working.parts[located.partIndex].mesh.faces.indexOf(located.face),
      }
    })
  }

  const checkedParts = new Set<number>()
  for (const face of faces) {
    if (checkedParts.has(face.partIndex)) continue
    checkedParts.add(face.partIndex)
    const owner = working.parts[face.partIndex]
    requireUnlocked(
      partLockedBlock(working, owner.id, viewState),
      commandPath,
      index,
      targetField,
    )
    const ancestorSeen = new Set<string>()
    let ancestorId = owner.parentGroupId
    while (ancestorId !== null && !ancestorSeen.has(ancestorId)) {
      ancestorSeen.add(ancestorId)
      if (viewState.lockedPartIds.has(ancestorId)) {
        fail(
          issue(
            'part-locked',
            targetPath,
            index,
            targetField,
            `ancestor group "${ancestorId}" is locked`,
          ),
        )
      }
      ancestorId =
        working.groups.find((group) => group.id === ancestorId)?.parentGroupId ??
        null
    }
  }

  const plan: SeededDetailPlan = planSeededDetail({
    document: working,
    faces,
    preset: command.preset,
    seed: command.seed,
    density: command.density,
    clearance: command.clearance ?? 0,
    maxCount: command.maxCount ?? 64,
    scale: command.scale ?? 1,
    keepOuts: command.keepOuts ?? [],
    hiddenPartIds: viewState.hiddenPartIds,
    parentGroupId,
    groupId: command.groupId,
    groupName: command.groupName ?? 'Industrial Details',
    idPrefix: command.idPrefix,
    baseColor: command.baseColor,
  })
  if (!plan.ok) {
    const planField =
      plan.code === 'no-detail-faces' && command.selector !== undefined
        ? 'selector'
        : plan.field
    fail(
      issue(
        plan.code,
        planField === 'density' ? `${commandPath}.density` : `${commandPath}.${planField}`,
        index,
        planField,
        plan.message,
      ),
    )
  }

  for (const partSpec of plan.parts) {
    if (partSpec.id.length > MAX_STABLE_ID_LENGTH) {
      fail(
        issue(
          'invalid-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `generated id "${partSpec.id}" would exceed ${MAX_STABLE_ID_LENGTH} characters`,
        ),
      )
    }
    if (takenNodeIds.has(partSpec.id)) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.idPrefix`,
          index,
          'idPrefix',
          `id "${partSpec.id}" is already used by another node`,
        ),
      )
    }
    takenNodeIds.add(partSpec.id)
  }

  const budgetFail = (message: string): never =>
    fail(
      issue(
        'expansion-budget-exceeded',
        `${commandPath}.density`,
        index,
        'density',
        message,
      ),
    )
  if (plan.totals.faces > MAX_EXPANSION_FACES_PER_COMMAND) {
    budgetFail(
      `detail-preset would generate ${plan.totals.faces} faces, exceeding the per-command cap of ${MAX_EXPANSION_FACES_PER_COMMAND}`,
    )
  }
  const cumulativeParts = affected.expansion.generatedParts + plan.totals.parts
  if (cumulativeParts > MAX_GENERATED_PARTS_PER_BATCH) {
    budgetFail(
      `batch would generate ${cumulativeParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`,
    )
  }
  const cumulativeFaces = affected.expansion.generatedFaces + plan.totals.faces
  if (cumulativeFaces > MAX_GENERATED_FACES_PER_BATCH) {
    budgetFail(
      `batch would generate ${cumulativeFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`,
    )
  }
  const cumulativeWork =
    affected.expansion.generatedParts +
    affected.expansion.generatedFaces +
    affected.expansion.generatedVertices +
    plan.totals.parts +
    plan.totals.faces +
    plan.totals.vertices
  if (cumulativeWork > MAX_EXPANSION_WORK_PER_BATCH) {
    budgetFail(
      `batch would generate ${cumulativeWork} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`,
    )
  }

  const group = createSeededDetailGroup(
    command.groupId,
    command.groupName ?? 'Industrial Details',
    parentGroupId,
  )
  const parts = materializeSeededDetailParts(plan, command.groupId)
  recordAffected(affected, 'group', group.id)
  for (const part of parts) {
    recordAffected(affected, 'part', part.id)
    for (const face of part.mesh.faces) {
      recordAffected(affected, 'face', face.id)
    }
  }
  return {
    ...working,
    groups: [...working.groups, group],
    parts: [...working.parts, ...parts],
  }
}

/**
 * Pull one face along its outward normal through the editor's
 * `pullFaceWithUvs` operation (explicit pull only, no auto-join). The cap
 * keeps its id, colour, texture, slot and UVs; each new side quad receives
 * an allocated paint region in the same candidate. Every target resolves
 * against the working document first (part, lock, face-on-part), and the
 * kernel is pure — it builds a replacement document — so any failure
 * discards the candidate and leaves the committed document untouched.
 * Side allocation is best-effort inside the kernel (`uvAllocated=false`
 * with the geometry-only document); for this command that outcome rejects
 * the whole batch with `paint-allocation-failed` instead of publishing
 * unmapped sides.
 */
function applyPullFace(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'pull-face' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  if (!part.mesh.faces.some((face) => face.id === command.faceId)) {
    fail(
      issue(
        'unknown-face',
        `${commandPath}.faceId`,
        index,
        'faceId',
        locateFace(working, command.faceId) !== null
          ? `face "${command.faceId}" is not on part "${part.id}"`
          : `unknown face "${command.faceId}" on part "${part.id}"`,
      ),
    )
  }

  if (!Number.isFinite(command.distance)) {
    fail(
      issue(
        'invalid-distance',
        `${commandPath}.distance`,
        index,
        'distance',
        'face pull distance must be a finite number',
      ),
    )
  }
  if (command.distance <= 0) {
    fail(
      issue(
        'invalid-distance',
        `${commandPath}.distance`,
        index,
        'distance',
        'face pull distance must be greater than zero',
      ),
    )
  }

  let result: ReturnType<typeof pullFaceWithUvs>
  try {
    result = pullFaceWithUvs(working, part.id, command.faceId, command.distance)
  } catch (error) {
    if (error instanceof PaintAllocationError) {
      fail(
        issue(
          'paint-allocation-failed',
          `${commandPath}.faceId`,
          index,
          'faceId',
          `could not allocate paint regions for the new side faces on part "${part.id}"`,
        ),
      )
    }
    const message = error instanceof Error ? error.message : ''
    if (message.includes('distance')) {
      fail(
        issue(
          'invalid-distance',
          `${commandPath}.distance`,
          index,
          'distance',
          message,
        ),
      )
    }
    if (
      message.includes('degenerate') ||
      message.includes('fewer than three corners') ||
      message.includes('unknown corner vertex')
    ) {
      fail(
        issue(
          'unsupported-geometry',
          `${commandPath}.faceId`,
          index,
          'faceId',
          message,
        ),
      )
    }
    fail(
      issue(
        'edit-failed',
        `${commandPath}.faceId`,
        index,
        'faceId',
        message || 'failed to pull the face',
      ),
    )
  }

  if (!result.uvAllocated) {
    fail(
      issue(
        'paint-allocation-failed',
        `${commandPath}.faceId`,
        index,
        'faceId',
        `could not allocate paint regions for the new side faces on part "${part.id}"`,
      ),
    )
  }

  recordAffected(affected, 'part', part.id)
  recordAffected(affected, 'face', result.capFaceId)
  for (const faceId of result.sideFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  for (const vertexId of result.capVertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  recordTextureChanges(working, result.document, affected)
  return result.document
}

/**
 * Inset one face at the fixed editor scale through the paint-preserving
 * `insetFaceWithPaint` document edit (the pure helper behind the Shape HUD
 * action, without its session transaction). The centre keeps the requested
 * face id, so `affected.faceIds` lists the centre first and the border ids
 * after it in loop order — callers can feed the centre straight into a
 * later `pull-face`. The kernel is pure and throws before building any
 * replacement on unsupported geometry, unsupported paint mappings and
 * atlas/allocation failures, so the candidate is simply discarded.
 */
function applyInsetFace(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'inset-face' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  if (!part.mesh.faces.some((face) => face.id === command.faceId)) {
    fail(
      issue(
        'unknown-face',
        `${commandPath}.faceId`,
        index,
        'faceId',
        locateFace(working, command.faceId) !== null
          ? `face "${command.faceId}" is not on part "${part.id}"`
          : `unknown face "${command.faceId}" on part "${part.id}"`,
      ),
    )
  }

  let result: ReturnType<typeof insetFaceWithPaint>
  try {
    result = insetFaceWithPaint(working, part.id, command.faceId)
  } catch (error) {
    if (error instanceof PaintAllocationError) {
      fail(
        issue(
          'paint-allocation-failed',
          `${commandPath}.faceId`,
          index,
          'faceId',
          `could not allocate paint regions for the inset faces on part "${part.id}"`,
        ),
      )
    }
    const message = error instanceof Error ? error.message : ''
    // Allocation failures surface as wrapped allocator messages (the kernel
    // catches PaintAllocationError into a plain Error) or the explicit
    // full-atlas guard. Check them before geometry phrases: a wrapped
    // allocator message can itself mention a degenerate projection.
    if (
      message.includes('atlas is full') ||
      message.includes('Cannot allocate') ||
      message.includes('Cannot map a degenerate') ||
      message.includes('received no paint slot') ||
      message.includes('paint allocation failed')
    ) {
      fail(
        issue(
          'paint-allocation-failed',
          `${commandPath}.faceId`,
          index,
          'faceId',
          `could not allocate paint regions for the inset faces on part "${part.id}"`,
        ),
      )
    }
    if (
      message.includes('unsupported legacy') ||
      message.includes('leave atlas slot') ||
      message.includes('does not belong to atlas page') ||
      message.includes('is missing') ||
      message.includes('degenerate') ||
      message.includes('nonplanar') ||
      message.includes('concave') ||
      message.includes('fewer than three corners') ||
      message.includes('unknown corner vertex') ||
      message.includes('collinear') ||
      message.includes('zero-length edge') ||
      message.includes('zero area') ||
      message.includes('repeated corner')
    ) {
      fail(
        issue(
          'unsupported-geometry',
          `${commandPath}.faceId`,
          index,
          'faceId',
          message,
        ),
      )
    }
    fail(
      issue(
        'edit-failed',
        `${commandPath}.faceId`,
        index,
        'faceId',
        message || 'failed to inset the face',
      ),
    )
  }

  recordAffected(affected, 'part', part.id)
  recordAffected(affected, 'face', result.centerFaceId)
  for (const faceId of result.borderFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  for (const vertexId of result.centerVertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  recordTextureChanges(working, result.document, affected)
  return result.document
}

/**
 * Set or clear the authored smooth-shading flag through the editor's
 * `setFaceSmoothShading` operation. Omission selects every face on the part;
 * sidedness and paint are preserved by that operation.
 */
function applySetFaceShading(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-face-shading' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireModelingPartEditable(working, part, viewState, commandPath, index)

  let faceIds: readonly string[]
  if (command.faceIds === undefined) {
    faceIds = part.mesh.faces.map((face) => face.id)
  } else {
    command.faceIds.forEach((faceId, faceIndex) => {
      if (!part.mesh.faces.some((face) => face.id === faceId)) {
        fail(
          issue(
            'unknown-face',
            `${commandPath}.faceIds[${faceIndex}]`,
            index,
            'faceIds',
            locateFace(working, faceId) !== null
              ? `face "${faceId}" is not on part "${part.id}"`
              : `unknown face "${faceId}" on part "${part.id}"`,
          ),
        )
      }
    })
    faceIds = command.faceIds
  }

  if (faceIds.length === 0) {
    fail(
      issue(
        'invalid-face-ids',
        `${commandPath}.faceIds`,
        index,
        'faceIds',
        `part "${part.id}" has no faces to shade`,
      ),
    )
  }

  const selected = new Set(faceIds)
  const changedFaceIds = part.mesh.faces
    .filter(
      (face) =>
        selected.has(face.id) &&
        (face.smoothShading === true) !== command.smoothShading,
    )
    .map((face) => face.id)
  if (changedFaceIds.length === 0) {
    return working
  }

  let next: ProjectDocument
  try {
    next = setFaceSmoothShading(working, part.id, faceIds, command.smoothShading)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('unknown face')) {
      fail(
        issue(
          'unknown-face',
          `${commandPath}.faceIds`,
          index,
          'faceIds',
          message,
        ),
      )
    }
    fail(
      issue(
        'edit-failed',
        commandPath,
        index,
        'type',
        message || 'failed to set face shading',
      ),
    )
  }

  recordAffected(affected, 'part', part.id)
  for (const faceId of changedFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return next
}

/**
 * Cut one convex quad through the editor's `cutFace` operation on the
 * candidate document. Retained and newly allocated face ids and the new
 * vertex ids come from the operation result, never from guessed spellings.
 */
function applyCutFace(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'cut-face' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireModelingPartEditable(working, part, viewState, commandPath, index)

  if (!part.mesh.faces.some((face) => face.id === command.faceId)) {
    fail(
      issue(
        'unknown-face',
        `${commandPath}.faceId`,
        index,
        'faceId',
        locateFace(working, command.faceId) !== null
          ? `face "${command.faceId}" is not on part "${part.id}"`
          : `unknown face "${command.faceId}" on part "${part.id}"`,
      ),
    )
  }

  let result: ReturnType<typeof cutFace>
  try {
    result = cutFace(working, part.id, command.faceId, command.direction, command.fraction)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (isUnsupportedPaintMapping(message)) {
      fail(
        issue(
          'unsupported-paint-mapping',
          `${commandPath}.faceId`,
          index,
          'faceId',
          message,
        ),
      )
    }
    fail(
      issue(
        'ineligible-cut',
        `${commandPath}.faceId`,
        index,
        'faceId',
        message || 'failed to cut the face',
      ),
    )
  }

  recordAffected(affected, 'part', part.id)
  recordAffected(affected, 'face', result.retainedFaceId)
  recordAffected(affected, 'face', result.newFaceId)
  for (const faceId of result.affectedFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  for (const vertexId of result.newVertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  return result.document
}

/**
 * Bevel one convex edge through the editor's `bevelEdge` operation. The
 * operation plans on the candidate document and allocates strip paint
 * atomically, so an allocation failure throws before anything publishes and
 * the whole batch stays unapplied.
 */
function applyBevelEdge(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'bevel-edge' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireModelingPartEditable(working, part, viewState, commandPath, index)
  requireModelingEdge(part, command.vertexIds, commandPath, index)

  let result: ReturnType<typeof bevelEdge>
  try {
    result = bevelEdge(working, part.id, command.vertexIds, command.width, command.segments)
  } catch (error) {
    if (error instanceof PaintAllocationError) {
      fail(
        issue(
          'paint-allocation-failed',
          `${commandPath}.vertexIds`,
          index,
          'vertexIds',
          `could not allocate a paint region for the bevel strip on part "${part.id}"`,
        ),
      )
    }
    const message = error instanceof Error ? error.message : ''
    if (isUnsupportedPaintMapping(message)) {
      fail(
        issue(
          'unsupported-paint-mapping',
          `${commandPath}.vertexIds`,
          index,
          'vertexIds',
          message,
        ),
      )
    }
    if (message.includes('two points on one edge')) {
      fail(
        issue(
          'unknown-edge',
          `${commandPath}.vertexIds`,
          index,
          'vertexIds',
          message,
        ),
      )
    }
    if (message.includes('width')) {
      fail(
        issue(
          'ineligible-bevel',
          `${commandPath}.width`,
          index,
          'width',
          message,
        ),
      )
    }
    fail(
      issue(
        'ineligible-bevel',
        `${commandPath}.vertexIds`,
        index,
        'vertexIds',
        message || 'failed to bevel the edge',
      ),
    )
  }

  recordAffected(affected, 'part', part.id)
  for (const faceId of result.incidentFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  for (const faceId of result.endFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  for (const faceId of result.stripFaceIds) {
    recordAffected(affected, 'face', faceId)
  }
  for (const vertexId of result.newVertexIds) {
    recordAffected(affected, 'vertex', vertexId)
  }
  recordTextureChanges(working, result.document, affected)
  return result.document
}

/**
 * Combined world-bounds centre of `parts`, matching the shared viewport
 * gizmo: the union of each part's world bounds (its local geometry box
 * carried by its world matrix), centred. Vertex-less parts contribute no
 * bounds; when no member has geometry the centre falls back to the mean of
 * the members' world pivot points so the delta stays well defined.
 */
function combinedWorldBoundsCenter(
  document: ProjectDocument,
  parts: readonly PartRecord[],
): Vec3 {
  const combined = new THREE.Box3()
  let found = false

  for (const part of parts) {
    if (part.mesh.vertices.length === 0) {
      continue
    }
    let minX = Infinity
    let minY = Infinity
    let minZ = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let maxZ = -Infinity
    for (const vertex of part.mesh.vertices) {
      minX = Math.min(minX, vertex.position.x)
      minY = Math.min(minY, vertex.position.y)
      minZ = Math.min(minZ, vertex.position.z)
      maxX = Math.max(maxX, vertex.position.x)
      maxY = Math.max(maxY, vertex.position.y)
      maxZ = Math.max(maxZ, vertex.position.z)
    }
    const world = createPartWorldMatrix(part, document)
    for (const x of [minX, maxX]) {
      for (const y of [minY, maxY]) {
        for (const z of [minZ, maxZ]) {
          combined.expandByPoint(new THREE.Vector3(x, y, z).applyMatrix4(world))
          found = true
        }
      }
    }
  }

  if (found) {
    const center = combined.getCenter(new THREE.Vector3())
    return { x: center.x, y: center.y, z: center.z }
  }

  let x = 0
  let y = 0
  let z = 0
  for (const part of parts) {
    const pivotWorld = new THREE.Vector3(
      part.pivot.x,
      part.pivot.y,
      part.pivot.z,
    ).applyMatrix4(createPartWorldMatrix(part, document))
    x += pivotWorld.x
    y += pivotWorld.y
    z += pivotWorld.z
  }
  const count = parts.length
  return { x: x / count, y: y / count, z: z / count }
}

function isIdentityRotation(value: Quaternion): boolean {
  return (
    value.x === 0 &&
    value.y === 0 &&
    value.z === 0 &&
    (value.w === 1 || value.w === -1)
  )
}

/** Fail a shared transform that no member (or no delta) can represent. */
function failTransformNotRepresentable(
  reason: string,
  commandPath: string,
  index: number,
  partIds: readonly string[],
): never {
  const match = /part "([^"]+)"/.exec(reason)
  const memberIndex = match === null ? -1 : partIds.indexOf(match[1])
  fail(
    issue(
      'transform-not-representable',
      memberIndex >= 0
        ? `${commandPath}.partIds[${memberIndex}]`
        : `${commandPath}.partIds`,
      index,
      'partIds',
      reason,
    ),
  )
}

/** Resolve one `partIds` member of a shared command against the candidate. */
function resolveSharedPart(
  working: ProjectDocument,
  partId: string,
  memberIndex: number,
  commandPath: string,
  index: number,
): PartRecord {
  const part = working.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    const wrongKind = working.groups.some((group) => group.id === partId)
    fail(
      issue(
        'unknown-part',
        `${commandPath}.partIds[${memberIndex}]`,
        index,
        'partIds',
        wrongKind
          ? `"${partId}" is a group, not a part`
          : `unknown part "${partId}"`,
      ),
    )
  }
  return part
}

/**
 * Apply one world-space delta to several explicit parts about their combined
 * world-bounds centre through the shared gizmo planners. A translation-only
 * delta keeps each part's rotation and signed scale; any other delta goes
 * through the general planner, which rejects shear or singular results for
 * any member as a whole. Locked or hidden members block the gesture exactly
 * as the viewport does; rest-transform moves keep clips and pivots intact.
 */
function applyTransformParts(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'transform-parts' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  return applyWorldDeltaToPartIds(
    working,
    command.partIds,
    {
      translation: command.translation,
      rotation: command.rotation,
      scale: command.scale,
    },
    index,
    viewState,
    affected,
    commandPath,
    'partIds',
    (memberIndex) => `${commandPath}.partIds[${memberIndex}]`,
  )
}

/** One world delta shared by `transform-parts` and `bulk-edit-parts`. */
interface WorldDelta {
  translation?: Vec3
  rotation?: Quaternion
  scale?: Vec3
}

/**
 * Shared world-delta core: preflight every member (locked/hidden) exactly
 * like the viewport multi-part gesture, then apply one delta about the
 * combined world-bounds centre.
 */
function applyWorldDeltaToPartIds(
  working: ProjectDocument,
  partIds: readonly string[],
  delta: WorldDelta,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
  errorPath: string,
  errorField: string,
  memberErrorPath: (memberIndex: number) => string,
): ProjectDocument {
  const parts = partIds.map((partId, memberIndex) => {
    const part = resolveSharedPart(
      working,
      partId,
      memberIndex,
      errorPath,
      index,
    )
    const lockBlock = partLockedBlock(working, part.id, viewState)
    if (lockBlock !== null) {
      fail(
        issue(
          'part-locked',
          memberErrorPath(memberIndex),
          index,
          errorField,
          lockBlock.message,
        ),
      )
    }
    if (isPartHidden(part.id, viewState)) {
      fail(
        issue(
          'part-hidden',
          memberErrorPath(memberIndex),
          index,
          errorField,
          `part "${part.id}" is hidden`,
        ),
      )
    }
    return part
  })

  const center = combinedWorldBoundsCenter(working, parts)
  const translation: Vec3 = delta.translation
    ? cloneVec3(delta.translation)
    : { x: 0, y: 0, z: 0 }
  const rotation = delta.rotation
    ? normalizeQuaternion(delta.rotation)
    : cloneQuaternion(IDENTITY_ROTATION)
  const scale: Vec3 = delta.scale ? cloneVec3(delta.scale) : cloneVec3(UNIT_SCALE)
  const translationOnly =
    isIdentityRotation(rotation) &&
    scale.x === 1 &&
    scale.y === 1 &&
    scale.z === 1

  let transforms: ReadonlyMap<string, { position: Vec3; rotation: Quaternion; scale: Vec3 }>
  if (translationOnly) {
    const capture = captureMultiPartMove(
      working,
      partIds,
      center,
      viewState,
    )
    if (!capture.ok) {
      failTransformNotRepresentable(capture.reason, errorPath, index, partIds)
    }
    const plan = planMultiPartMove(capture.baseline, translation)
    if (!plan.ok) {
      failTransformNotRepresentable(plan.reason, errorPath, index, partIds)
    }
    transforms = plan.transforms
  } else {
    const capture = captureMultiPartTransform(
      working,
      partIds,
      center,
      viewState,
    )
    if (!capture.ok) {
      failTransformNotRepresentable(capture.reason, errorPath, index, partIds)
    }
    // One world delta about the centre: T(c+t) * R * S * T(-c).
    const matrix = new THREE.Matrix4()
      .makeTranslation(center.x + translation.x, center.y + translation.y, center.z + translation.z)
      .multiply(
        new THREE.Matrix4().makeRotationFromQuaternion(
          new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w),
        ),
      )
      .multiply(new THREE.Matrix4().makeScale(scale.x, scale.y, scale.z))
      .multiply(new THREE.Matrix4().makeTranslation(-center.x, -center.y, -center.z))
    const plan = planMultiPartTransform(capture.baseline, matrix)
    if (!plan.ok) {
      failTransformNotRepresentable(plan.reason, errorPath, index, partIds)
    }
    transforms = plan.transforms
  }

  const changed = new Map<string, { position: Vec3; rotation: Quaternion; scale: Vec3 }>()
  partIds.forEach((partId) => {
    const part = parts.find((candidate) => candidate.id === partId)!
    const transform = transforms.get(partId)!
    if (
      !vec3Equal(transform.position, part.position) ||
      !quaternionEqual(transform.rotation, part.rotation) ||
      !vec3Equal(transform.scale, part.scale)
    ) {
      changed.set(partId, transform)
      recordAffected(affected, 'part', partId)
    }
  })

  if (changed.size === 0) {
    return working
  }
  return setNodeLocalTransforms(working, changed)
}

/** Map a bulk-scope resolution failure onto its indexed DSL issue. */
function bulkScopeFail(
  error: BulkEditScopeError,
  commandPath: string,
  index: number,
): never {
  if (error.code === 'unknown-part') {
    fail(
      issue(
        'unknown-part',
        `${commandPath}.scope.partIds[${error.memberIndex ?? 0}]`,
        index,
        'scope',
        error.message,
      ),
    )
  }
  if (error.code === 'unknown-group') {
    fail(
      issue(
        'unknown-group',
        `${commandPath}.scope.groupId`,
        index,
        'scope',
        error.message,
      ),
    )
  }
  fail(
    issue('part-scope-too-large', `${commandPath}.scope`, index, 'scope', error.message),
  )
}

/**
 * `bulk-edit-parts` (aff.4): resolve one filtered, bounded scope in document
 * order, preflight every matched part, then apply the requested property
 * patch transactionally. `name`/`baseColor` reuse `set-part` semantics,
 * `materialId` reuses the `assign-material` core on every face of each
 * matched part, and translation/rotation/scale reuse the `transform-parts`
 * world-delta core about the resolved set centre. Empty matches are no-ops.
 */
function applyBulkEditParts(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'bulk-edit-parts' }>,
  index: number,
  baseRevision: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`

  if (command.previewRevision > baseRevision) {
    fail(
      issue(
        'invalid-preview-revision',
        `${commandPath}.previewRevision`,
        index,
        'previewRevision',
        `previewRevision ${command.previewRevision} is ahead of baseRevision ${baseRevision}; run a bulk-edit-preview at the current revision first`,
      ),
    )
  }
  if (command.previewRevision < baseRevision) {
    fail(
      issue(
        'stale-preview',
        `${commandPath}.previewRevision`,
        index,
        'previewRevision',
        `previewRevision ${command.previewRevision} is stale; the bulk preview was taken at an older revision than baseRevision ${baseRevision} — re-run bulk-edit-preview`,
      ),
    )
  }

  if (command.materialId !== undefined) {
    requireMaterial(working, command.materialId, commandPath, index)
  }

  const resolved = resolveBulkEditPartIds(working, command.scope)
  if (!resolved.ok) {
    bulkScopeFail(resolved.error, commandPath, index)
  }
  if (resolved.partIds.length === 0) {
    return working
  }

  const moving =
    command.translation !== undefined ||
    command.rotation !== undefined ||
    command.scale !== undefined
  const partIndexById = new Map<string, number>()
  working.parts.forEach((part, partIndex) => {
    partIndexById.set(part.id, partIndex)
  })
  for (const partId of resolved.partIds) {
    const part = working.parts[partIndexById.get(partId)!]
    const lockBlock = partLockedBlock(working, part.id, viewState)
    if (lockBlock !== null) {
      fail(issue('part-locked', `${commandPath}.scope`, index, 'scope', lockBlock.message))
    }
    if (moving && isPartHidden(part.id, viewState)) {
      fail(
        issue(
          'part-hidden',
          `${commandPath}.scope`,
          index,
          'scope',
          `part "${part.id}" is hidden`,
        ),
      )
    }
  }

  const materialTargets: MaterialFaceTarget[] = []
  for (const partId of resolved.partIds) {
    const partIndex = partIndexById.get(partId)!
    working.parts[partIndex].mesh.faces.forEach((face, faceIndex) => {
      materialTargets.push({ partIndex, faceIndex, faceId: face.id })
    })
  }

  let next = working
  for (const partId of resolved.partIds) {
    if (command.name === undefined && command.baseColor === undefined) break
    next = setPartFields(
      next,
      partIndexById.get(partId)!,
      command.name,
      command.baseColor,
      affected,
    )
  }
  if (command.materialId !== undefined) {
    next = assignMaterialToFaceTargets(
      next,
      materialTargets,
      command.materialId,
      affected,
    )
  }
  if (moving) {
    next = applyWorldDeltaToPartIds(
      next,
      resolved.partIds,
      {
        translation: command.translation,
        rotation: command.rotation,
        scale: command.scale,
      },
      index,
      viewState,
      affected,
      `${commandPath}.scope`,
      'scope',
      () => `${commandPath}.scope`,
    )
  }
  return next
}

/** Map a shared sheet-op failure onto this command's indexed issue path. */
function sheetOpFail(error: SheetOpError, commandPath: string, index: number): never {
  const subject = error.subject
  const path =
    subject === 'faceIds' && error.faceIndex !== undefined
      ? `${commandPath}.faceIds[${error.faceIndex}]`
      : subject === 'rect' && error.subjectIndex !== undefined
        ? `${commandPath}.regions[${error.subjectIndex}]`
        : `${commandPath}.${subject}`
  return fail(
    issue(error.code as EditDslIssueCode, path, index, subject, error.message),
  )
}

/**
 * Numerically transform the UV loops of faces already mapped onto one
 * sheet via the shared pure op in `sheetOps.ts` (GUI and MCP run the
 * same code; the lock gate stays here).
 */
function applyTransformUv(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'transform-uv' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  let result: ReturnType<typeof transformUvDocument>
  try {
    result = transformUvDocument(working, command)
  } catch (error) {
    if (error instanceof SheetOpError) {
      sheetOpFail(error, commandPath, index)
    }
    throw error
  }

  recordAffected(affected, 'part', part.id)
  for (const faceId of command.faceIds) {
    recordAffected(affected, 'face', faceId)
  }
  return result.document
}

/**
 * Replace one texture's named paint layout (regions + lock flag) via
 * the shared pure op in `sheetOps.ts`. The layout guard in
 * `finishPlannedBatch` exempts textures targeted here only for the
 * op-enforced pure-unlock case (digest must still match).
 */
function applySetSheetLayout(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-sheet-layout' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  let result: ReturnType<typeof setSheetLayoutDocument>
  try {
    result = setSheetLayoutDocument(working, command)
  } catch (error) {
    if (error instanceof SheetOpError) {
      sheetOpFail(error, commandPath, index)
    }
    throw error
  }

  const before = working.textures.find(
    (candidate) => candidate.id === command.textureId,
  )
  const after = result.document.textures.find(
    (candidate) => candidate.id === command.textureId,
  )
  if (JSON.stringify(before?.layout) !== JSON.stringify(after?.layout)) {
    recordAffected(affected, 'texture', command.textureId)
  }
  return result.document
}

/**
 * Create a fresh arbitrary-UV paint sheet and map one solid face onto
 * it via the shared pure op in `sheetOps.ts` (GUI and MCP run the same
 * code; the lock gate stays here).
 */
function applyCreatePaintSheet(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'create-paint-sheet' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  let result: ReturnType<typeof createPaintSheetDocument>
  try {
    result = createPaintSheetDocument(working, command)
  } catch (error) {
    if (error instanceof SheetOpError) {
      sheetOpFail(error, commandPath, index)
    }
    throw error
  }

  recordAffected(affected, 'part', result.partId)
  recordAffected(affected, 'face', result.faceId)
  recordAffected(affected, 'texture', result.textureId)
  return result.document
}

/**
 * Allocate a variable-resolution region (P07): a fresh sheet at the
 * exact width × height with one solid face stretched over the whole
 * rect, via the shared pure op in `sheetOps.ts` (lock gate stays here).
 */
function applyAllocateFaceRegion(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'allocate-face-region' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  let result: ReturnType<typeof allocateFaceRegionDocument>
  try {
    result = allocateFaceRegionDocument(working, command)
  } catch (error) {
    if (error instanceof SheetOpError) {
      sheetOpFail(error, commandPath, index)
    }
    throw error
  }

  recordAffected(affected, 'part', result.partId)
  recordAffected(affected, 'face', result.faceId)
  recordAffected(affected, 'texture', result.textureId)
  return result.document
}

/**
 * Project a face selection into one continuous UV rectangle on a sheet
 * via the shared pure op in `sheetOps.ts` (GUI and MCP run the same
 * code; the lock gate stays here, and a linked texture's live link
 * ends through the coordinator's observe protocol after commit).
 */
function applyProjectUv(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'project-uv' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  let result: ReturnType<typeof projectUvDocument>
  try {
    result = projectUvDocument(working, command)
  } catch (error) {
    if (error instanceof SheetOpError) {
      sheetOpFail(error, commandPath, index)
    }
    throw error
  }

  recordAffected(affected, 'part', part.id)
  for (const faceId of command.faceIds) {
    recordAffected(affected, 'face', faceId)
  }
  if (result.newlyMappedTexture) {
    recordAffected(affected, 'texture', command.textureId)
  }
  return result.document
}

/**
 * Set exact part-local lengths on the requested axes by adjusting only
 * the local scale. A length on an axis is defined as the local mesh
 * extent on that axis times the absolute local scale on that axis,
 * measured before any ancestor transform, so parent scale/rotation never
 * distort the definition. The required factor reuses the resize-part
 * bounds (MIN_RESIZE_FACTOR..MAX_RESIZE_FACTOR); position, rotation,
 * pivot and mesh are untouched, scale sign is preserved, and unspecified
 * axes keep their scale.
 */
function applySetDimensions(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-dimensions' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const part = resolveModelingPart(working, command.partId, commandPath, index)
  requireUnlocked(
    partLockedBlock(working, part.id, viewState),
    commandPath,
    index,
    'partId',
  )

  const nextScale = { ...part.scale }
  for (const axis of ['x', 'y', 'z'] as const) {
    const target = command.dimensions[axis]
    if (target === undefined) {
      continue
    }
    const axisPath = `${commandPath}.dimensions.${axis}`
    if (!Number.isFinite(target) || target <= 0) {
      fail(
        issue(
          'invalid-dimensions',
          axisPath,
          index,
          'dimensions',
          `expected dimensions.${axis} to be a finite positive number`,
        ),
      )
    }

    let extent = 0
    if (part.mesh.vertices.length > 0) {
      let min = Infinity
      let max = -Infinity
      for (const vertex of part.mesh.vertices) {
        const value = vertex.position[axis]
        if (value < min) min = value
        if (value > max) max = value
      }
      extent = max - min
    }
    if (part.mesh.vertices.length === 0 || extent === 0) {
      fail(
        issue(
          'zero-extent',
          axisPath,
          index,
          'dimensions',
          part.mesh.vertices.length === 0
            ? `part "${part.id}" has no vertices to measure on axis "${axis}"`
            : `part "${part.id}" has zero local extent on axis "${axis}"`,
        ),
      )
    }

    const currentLength = extent * Math.abs(part.scale[axis])
    if (currentLength === 0) {
      fail(
        issue(
          'invalid-factor',
          axisPath,
          index,
          'dimensions',
          `part "${part.id}" axis "${axis}" has a zero current length (zero scale)`,
        ),
      )
    }
    if (!Number.isFinite(currentLength)) {
      fail(
        issue(
          'invalid-factor',
          axisPath,
          index,
          'dimensions',
          `part "${part.id}" axis "${axis}" has a non-finite current length`,
        ),
      )
    }

    const factor = target / currentLength
    if (!Number.isFinite(factor)) {
      fail(
        issue(
          'invalid-factor',
          axisPath,
          index,
          'dimensions',
          `setting part "${part.id}" axis "${axis}" to ${target} would produce a non-finite scale factor`,
        ),
      )
    }
    if (factor < MIN_RESIZE_FACTOR || factor > MAX_RESIZE_FACTOR) {
      fail(
        issue(
          'invalid-factor',
          axisPath,
          index,
          'dimensions',
          `setting part "${part.id}" axis "${axis}" to ${target} requires factor ${factor} outside the ${MIN_RESIZE_FACTOR}-${MAX_RESIZE_FACTOR} resize range`,
        ),
      )
    }

    const value = part.scale[axis] * factor
    if (!Number.isFinite(value) || value === 0) {
      fail(
        issue(
          'invalid-factor',
          axisPath,
          index,
          'dimensions',
          `setting part "${part.id}" axis "${axis}" to ${target} would produce a non-finite or zero scale`,
        ),
      )
    }
    nextScale[axis] = value
  }

  if (vec3Equal(nextScale, part.scale)) {
    return working
  }

  recordAffected(affected, 'part', part.id)
  const nextPart: PartRecord = { ...part, scale: nextScale }
  return {
    ...working,
    parts: working.parts.map((candidate) =>
      candidate.id === part.id ? nextPart : candidate,
    ),
  }
}

/**
 * Align listed parts' world-bounds centres on one axis to an explicit
 * anchor through the editor's `alignPartsToAnchor` operation. The kernel
 * anchors on the last selected part, so the anchor is ordered last here.
 * Editor restrictions mirror the align action and `transform-parts`: every
 * listed part (anchor included) must exist and be unlocked and visible,
 * while keyed parts align at rest with clips preserved. A non-anchor part
 * under a singular parent transform cannot represent the world delta and
 * rejects with `singular-parent` (the anchor never moves, so its parent is
 * not checked). The kernel is pure and returns the same document for
 * already-aligned or vertex-less-anchor selections, which stays a no-op.
 */
function applyAlignParts(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'align-parts' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const parts = command.partIds.map((partId, memberIndex) => {
    const part = resolveSharedPart(
      working,
      partId,
      memberIndex,
      commandPath,
      index,
    )
    const lockBlock = partLockedBlock(working, part.id, viewState)
    if (lockBlock !== null) {
      fail(
        issue(
          'part-locked',
          `${commandPath}.partIds[${memberIndex}]`,
          index,
          'partIds',
          lockBlock.message,
        ),
      )
    }
    if (isPartHidden(part.id, viewState)) {
      fail(
        issue(
          'part-hidden',
          `${commandPath}.partIds[${memberIndex}]`,
          index,
          'partIds',
          `part "${part.id}" is hidden`,
        ),
      )
    }
    return part
  })

  if (!command.partIds.includes(command.anchorId)) {
    fail(
      issue(
        'invalid-part-ids',
        `${commandPath}.anchorId`,
        index,
        'anchorId',
        `anchor "${command.anchorId}" is not one of partIds`,
      ),
    )
  }

  parts.forEach((part, memberIndex) => {
    if (part.id === command.anchorId) {
      return
    }
    const determinant = createParentWorldMatrix(part, working).determinant()
    if (!Number.isFinite(determinant) || determinant === 0) {
      fail(
        issue(
          'singular-parent',
          `${commandPath}.partIds[${memberIndex}]`,
          index,
          'partIds',
          `part "${part.id}" has a singular parent transform`,
        ),
      )
    }
  })

  const ordered = [
    ...command.partIds.filter((partId) => partId !== command.anchorId),
    command.anchorId,
  ]
  let next: ProjectDocument
  try {
    next = alignPartsToAnchor(working, ordered, command.axis)
  } catch (error) {
    fail(
      issue(
        'edit-failed',
        `${commandPath}.partIds`,
        index,
        'partIds',
        error instanceof Error ? error.message : 'failed to align the parts',
      ),
    )
  }

  if (next === working) {
    return working
  }

  command.partIds.forEach((partId) => {
    if (partId === command.anchorId) {
      return
    }
    const before = parts.find((part) => part.id === partId)!
    const after = next.parts.find((part) => part.id === partId)!
    if (!vec3Equal(before.position, after.position)) {
      recordAffected(affected, 'part', partId)
    }
  })
  return next
}

/**
 * Group sibling parts under a new caller-supplied identity group through the
 * editor's `groupSiblings` operation. Children keep their local transforms,
 * world placement, pivots and animation tracks; only the parent link
 * changes. The new group and the previous parent (when its links change)
 * are reported alongside the regrouped parts.
 */
function applyGroupParts(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'group-parts' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const usedIds = new Set<string>([
    ...working.groups.map((group) => group.id),
    ...working.parts.map((part) => part.id),
  ])
  if (usedIds.has(command.groupId)) {
    fail(
      issue(
        'duplicate-id',
        `${commandPath}.groupId`,
        index,
        'groupId',
        `id "${command.groupId}" is already used by another node`,
      ),
    )
  }

  const parts = command.partIds.map((partId, memberIndex) => {
    const part = resolveSharedPart(
      working,
      partId,
      memberIndex,
      commandPath,
      index,
    )
    const block = partLockedBlock(working, part.id, viewState)
    if (block !== null) {
      fail(
        issue(
          'part-locked',
          `${commandPath}.partIds[${memberIndex}]`,
          index,
          'partIds',
          block.message,
        ),
      )
    }
    return part
  })

  const parentGroupId = parts[0].parentGroupId
  for (let memberIndex = 1; memberIndex < parts.length; memberIndex += 1) {
    if (parts[memberIndex].parentGroupId !== parentGroupId) {
      fail(
        issue(
          'not-siblings',
          `${commandPath}.partIds[${memberIndex}]`,
          index,
          'partIds',
          `part "${parts[memberIndex].id}" does not share a parent with part "${parts[0].id}"`,
        ),
      )
    }
  }

  let next: ProjectDocument
  try {
    next = groupSiblings(working, command.partIds, {
      id: command.groupId,
      name: command.name,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('already exists')) {
      fail(
        issue(
          'duplicate-id',
          `${commandPath}.groupId`,
          index,
          'groupId',
          message,
        ),
      )
    }
    if (message.includes('not siblings')) {
      fail(
        issue(
          'not-siblings',
          `${commandPath}.partIds`,
          index,
          'partIds',
          message,
        ),
      )
    }
    if (message.includes('unknown node')) {
      fail(
        issue(
          'unknown-part',
          `${commandPath}.partIds`,
          index,
          'partIds',
          message,
        ),
      )
    }
    fail(
      issue(
        'edit-failed',
        commandPath,
        index,
        'type',
        message || 'failed to group the parts',
      ),
    )
  }

  recordAffected(affected, 'group', command.groupId)
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  for (const partId of command.partIds) {
    recordAffected(affected, 'part', partId)
  }
  return next
}

/** One planned Weld, kept for the pre-commit editability recheck. */
interface WeldGateRecord {
  /** Candidate document the Weld was planned against (immutable input). */
  working: ProjectDocument
  command: Extract<EditCommand, { type: 'weld-parts' }>
  index: number
}

/** Execution binding threaded through asynchronous planning. */
interface WeldExecutionBinding {
  signal?: AbortSignal
  deadlineAt?: number
  now: () => number
  timeoutMs?: number
}

/**
 * Plan one `weld-parts` command against the candidate document: granular
 * destination/sibling/lock/visibility/keyed checks first, then the shared
 * cancellable Weld candidate preparation (worker union, exterior rebuild,
 * paint transfer/bake). The destination keeps its record except for the
 * fused mesh; consumed inputs are removed. Failures throw an indexed
 * `EditPlanError`, discarding the whole batch candidate.
 */
async function applyWeldParts(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'weld-parts' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
  execution: WeldExecutionBinding,
  weldOptions: LiveEditorWeldOptions | undefined,
  gateRecords: WeldGateRecord[],
): Promise<ProjectDocument> {
  const commandPath = `commands[${index}]`

  if (!command.partIds.includes(command.destinationId)) {
    fail(
      issue(
        'invalid-destination',
        `${commandPath}.destinationId`,
        index,
        'destinationId',
        `destination "${command.destinationId}" must be one of partIds`,
      ),
    )
  }

  const parts = command.partIds.map((partId, memberIndex) => {
    const part = resolveSharedPart(
      working,
      partId,
      memberIndex,
      commandPath,
      index,
    )
    const lockBlock = partLockedBlock(working, part.id, viewState)
    if (lockBlock !== null) {
      fail(
        issue(
          'part-locked',
          `${commandPath}.partIds[${memberIndex}]`,
          index,
          'partIds',
          lockBlock.message,
        ),
      )
    }
    if (isPartHidden(part.id, viewState)) {
      fail(
        issue(
          'part-hidden',
          `${commandPath}.partIds[${memberIndex}]`,
          index,
          'partIds',
          `part "${part.id}" is hidden`,
        ),
      )
    }
    return part
  })

  const parentGroupId = parts[0].parentGroupId
  for (let memberIndex = 1; memberIndex < parts.length; memberIndex += 1) {
    if (parts[memberIndex].parentGroupId !== parentGroupId) {
      fail(
        issue(
          'not-siblings',
          `${commandPath}.partIds[${memberIndex}]`,
          index,
          'partIds',
          `part "${parts[memberIndex].id}" does not share a parent with part "${parts[0].id}"`,
        ),
      )
    }
  }

  const keyedPartIds = directlyKeyedPartIds(working)
  for (let memberIndex = 0; memberIndex < parts.length; memberIndex += 1) {
    if (keyedPartIds.has(parts[memberIndex].id)) {
      fail(
        issue(
          'keyed-target',
          `${commandPath}.partIds[${memberIndex}]`,
          index,
          'partIds',
          `part "${parts[memberIndex].id}" has animation keys and cannot be welded`,
        ),
      )
    }
  }

  const cancelledIssue = (): EditDslIssue =>
    issue(
      'weld-cancelled',
      commandPath,
      index,
      'type',
      'Weld was cancelled before it committed; nothing was applied',
    )
  const timeoutIssue = (): EditDslIssue =>
    issue(
      'weld-timeout',
      commandPath,
      index,
      'type',
      'Weld exceeded the request deadline; nothing was applied',
    )

  if (execution.signal?.aborted) {
    fail(cancelledIssue())
  }
  const deadlineRemaining =
    execution.deadlineAt === undefined
      ? undefined
      : execution.deadlineAt - execution.now()
  if (deadlineRemaining !== undefined && deadlineRemaining <= 0) {
    fail(timeoutIssue())
  }
  const bounds = [deadlineRemaining, execution.timeoutMs].filter(
    (value): value is number =>
      value !== undefined && Number.isFinite(value) && value > 0,
  )
  const remainingMs = bounds.length > 0 ? Math.min(...bounds) : undefined
  if (
    (deadlineRemaining !== undefined && deadlineRemaining <= 0) ||
    (execution.timeoutMs !== undefined &&
      !(execution.timeoutMs > 0) &&
      Number.isFinite(execution.timeoutMs))
  ) {
    fail(timeoutIssue())
  }

  // Recorded before the await so the commit gate can recheck lock and
  // visibility against exactly the candidate this Weld was planned on.
  gateRecords.push({
    working,
    command: { ...command, partIds: [...command.partIds] },
    index,
  })

  const controller = new AbortController()
  let timedOut = false
  const onExternalAbort = (): void => controller.abort()
  execution.signal?.addEventListener('abort', onExternalAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | null = null
  if (remainingMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, remainingMs)
  }

  let prepared: Awaited<ReturnType<typeof prepareWeldPartsCandidate>>
  try {
    prepared = await prepareWeldPartsCandidate({
      document: working,
      partIds: command.partIds,
      destinationId: command.destinationId,
      signal: controller.signal,
      timeoutMs: remainingMs,
      runUnion: weldOptions?.runUnion,
      workerFactory: weldOptions?.workerFactory,
      bakeOptions: weldOptions?.bakeOptions,
    })
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
    execution.signal?.removeEventListener('abort', onExternalAbort)
  }

  const pastDeadline =
    execution.deadlineAt !== undefined && execution.now() > execution.deadlineAt
  if (timedOut || pastDeadline) {
    fail(timeoutIssue())
  }
  if (!prepared.ok) {
    if (prepared.kind === 'cancelled') {
      fail(cancelledIssue())
    }
    if (
      prepared.stage === 'union' &&
      prepared.unionKind === 'worker-error' &&
      /timed out/u.test(prepared.message)
    ) {
      fail(timeoutIssue())
    }
    if (prepared.stage === 'bake') {
      fail(
        issue(
          'paint-allocation-failed',
          `${commandPath}.destinationId`,
          index,
          'destinationId',
          prepared.message,
        ),
      )
    }
    if (
      prepared.stage === 'union' &&
      (prepared.unionKind === 'worker-error' ||
        prepared.unionKind === 'kernel-error' ||
        prepared.unionKind === undefined)
    ) {
      fail(
        issue(
          'weld-failed',
          commandPath,
          index,
          'type',
          prepared.message,
        ),
      )
    }
    fail(
      issue(
        'ineligible-weld',
        `${commandPath}.partIds`,
        index,
        'partIds',
        prepared.message,
      ),
    )
  }

  for (const partId of command.partIds) {
    recordAffected(affected, 'part', partId)
  }
  if (parentGroupId !== null) {
    recordAffected(affected, 'group', parentGroupId)
  }
  const destination = prepared.document.parts.find(
    (part) => part.id === command.destinationId,
  )!
  for (const face of destination.mesh.faces) {
    recordAffected(affected, 'face', face.id)
  }
  for (const vertex of destination.mesh.vertices) {
    recordAffected(affected, 'vertex', vertex.id)
  }
  recordTextureChanges(working, prepared.document, affected)
  return prepared.document
}

/**
 * Pre-commit editability recheck for one recorded Weld against a freshly
 * read view state. Returns the indexed issue that now blocks the batch, or
 * null when every input is still visible and unlocked.
 */
function weldGateIssue(
  record: WeldGateRecord,
  freshViewState: PartViewState,
): EditDslIssue | null {
  const commandPath = `commands[${record.index}]`
  for (let memberIndex = 0; memberIndex < record.command.partIds.length; memberIndex += 1) {
    const partId = record.command.partIds[memberIndex]
    const lockBlock = partLockedBlock(record.working, partId, freshViewState)
    if (lockBlock !== null) {
      return issue(
        'part-locked',
        `${commandPath}.partIds[${memberIndex}]`,
        record.index,
        'partIds',
        lockBlock.message,
      )
    }
    if (isPartHidden(partId, freshViewState)) {
      return issue(
        'part-hidden',
        `${commandPath}.partIds[${memberIndex}]`,
        record.index,
        'partIds',
        `part "${partId}" is hidden`,
      )
    }
  }
  return null
}

/**
 * Resolve a `simplify-parts` scope against the working document with
 * planner issue codes (the preview's {@link resolveScopedParts} throws
 * inspection errors instead). Mirrors the scoped-query semantics and cap.
 */
function resolveSimplifyScope(
  document: ProjectDocument,
  command: Extract<EditCommand, { type: 'simplify-parts' }>,
  commandPath: string,
  index: number,
): PartRecord[] {
  let scoped: PartRecord[]
  let scopeField = 'type'
  if (command.partId !== undefined) {
    scopeField = 'partId'
    const part = document.parts.find((candidate) => candidate.id === command.partId)
    if (part === undefined) {
      fail(
        issue(
          'unknown-part',
          `${commandPath}.partId`,
          index,
          'partId',
          `unknown part "${command.partId}"`,
        ),
      )
    }
    scoped = [part]
  } else if (command.groupId !== undefined) {
    scopeField = 'groupId'
    const group = document.groups.find((candidate) => candidate.id === command.groupId)
    if (group === undefined) {
      fail(
        issue(
          'unknown-group',
          `${commandPath}.groupId`,
          index,
          'groupId',
          `unknown group "${command.groupId}"`,
        ),
      )
    }
    if (command.includeDescendants === true) {
      const groupIds = descendantGroupIds(document, command.groupId)
      scoped = document.parts.filter(
        (part) => part.parentGroupId !== null && groupIds.has(part.parentGroupId),
      )
    } else {
      scoped = document.parts.filter((part) => part.parentGroupId === command.groupId)
    }
  } else {
    scoped = [...document.parts]
  }
  if (scoped.length > MAX_SIMPLIFY_PREVIEW_PARTS) {
    fail(
      issue(
        'simplify-scope-too-large',
        `${commandPath}.${scopeField}`,
        index,
        scopeField,
        `simplify-parts scope has ${scoped.length} parts, exceeding the cap of ${MAX_SIMPLIFY_PREVIEW_PARTS}`,
      ),
    )
  }
  return scoped
}

/**
 * Plan one `simplify-parts` command: pin `previewRevision` to the batch
 * revision, re-derive the preview classification deterministically in the
 * working document, and splice the simplified part copies (plus any texture
 * records the merge allocated or repainted) back in. STRICT: the first
 * skipped scoped part rejects the whole batch untouched, naming the part
 * and its skip reason; unchanged parts are left alone, so an
 * all-unchanged or empty scope returns the working document unwritten (a
 * planner no-op). Simplification never deletes a part.
 */
function applySimplifyParts(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'simplify-parts' }>,
  index: number,
  baseRevision: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`

  if (command.previewRevision > baseRevision) {
    fail(
      issue(
        'invalid-preview-revision',
        `${commandPath}.previewRevision`,
        index,
        'previewRevision',
        `previewRevision ${command.previewRevision} is ahead of baseRevision ${baseRevision}; run a simplify-preview at the current revision first`,
      ),
    )
  }
  if (command.previewRevision < baseRevision) {
    fail(
      issue(
        'stale-preview',
        `${commandPath}.previewRevision`,
        index,
        'previewRevision',
        `previewRevision ${command.previewRevision} is stale; the preview was taken at an older revision than baseRevision ${baseRevision} — re-run simplify-preview`,
      ),
    )
  }

  const scoped = resolveSimplifyScope(working, command, commandPath, index)
  const scopeField = command.partId !== undefined
    ? 'partId'
    : command.groupId !== undefined
      ? 'groupId'
      : 'type'

  let next = working
  for (const scopedPart of scoped) {
    const currentPart = next.parts.find((candidate) => candidate.id === scopedPart.id)!
    const classification = classifySimplifyPart(next, currentPart, viewState)
    if (classification.row.status === 'skipped') {
      fail(
        issue(
          'simplify-part-skipped',
          `${commandPath}.${scopeField}`,
          index,
          scopeField,
          `part "${currentPart.id}" (${currentPart.name}) is skipped: ${classification.row.skipReason}; narrow the simplify-parts scope or fix the part, then re-preview`,
        ),
      )
    }
    if (classification.row.status !== 'simplifiable') {
      continue
    }
    const simplifiedPart = classification.simplifiedPart!
    next = {
      ...next,
      textures: classification.simplifiedTextures!,
      parts: next.parts.map((part) => (part.id === simplifiedPart.id ? simplifiedPart : part)),
    }
    recordAffected(affected, 'part', simplifiedPart.id)
    for (const face of simplifiedPart.mesh.faces) {
      recordAffected(affected, 'face', face.id)
    }
    for (const vertex of simplifiedPart.mesh.vertices) {
      recordAffected(affected, 'vertex', vertex.id)
    }
    if (simplifiedPart.parentGroupId !== null) {
      recordAffected(affected, 'group', simplifiedPart.parentGroupId)
    }
  }

  if (next !== working) {
    recordTextureChanges(working, next, affected)
  }
  return next
}

/**
 * Resolve a `pack-parts` scope against the working document with planner
 * issue codes. Mirrors the scoped-query semantics and cap of
 * `simplify-parts`.
 */
function resolvePackScope(
  document: ProjectDocument,
  command: Extract<EditCommand, { type: 'pack-parts' }>,
  commandPath: string,
  index: number,
): PartRecord[] {
  let scoped: PartRecord[]
  let scopeField = 'type'
  if (command.partId !== undefined) {
    scopeField = 'partId'
    const part = document.parts.find((candidate) => candidate.id === command.partId)
    if (part === undefined) {
      fail(
        issue(
          'unknown-part',
          `${commandPath}.partId`,
          index,
          'partId',
          `unknown part "${command.partId}"`,
        ),
      )
    }
    scoped = [part]
  } else if (command.groupId !== undefined) {
    scopeField = 'groupId'
    const group = document.groups.find((candidate) => candidate.id === command.groupId)
    if (group === undefined) {
      fail(
        issue(
          'unknown-group',
          `${commandPath}.groupId`,
          index,
          'groupId',
          `unknown group "${command.groupId}"`,
        ),
      )
    }
    if (command.includeDescendants === true) {
      const groupIds = descendantGroupIds(document, command.groupId)
      scoped = document.parts.filter(
        (part) => part.parentGroupId !== null && groupIds.has(part.parentGroupId),
      )
    } else {
      scoped = document.parts.filter((part) => part.parentGroupId === command.groupId)
    }
  } else {
    scoped = [...document.parts]
  }
  if (scoped.length > MAX_PACK_PREVIEW_PARTS) {
    fail(
      issue(
        'pack-scope-too-large',
        `${commandPath}.${scopeField}`,
        index,
        scopeField,
        `pack-parts scope has ${scoped.length} parts, exceeding the cap of ${MAX_PACK_PREVIEW_PARTS}`,
      ),
    )
  }
  return scoped
}

/**
 * Plan one `pack-parts` command: pin `previewRevision` to the batch revision,
 * re-derive the pack classification in the working document and replace the
 * scoped faces' texture/slot/UV records with one new editable sheet. STRICT:
 * any hidden, locked, linked-instance or locked-layout scoped part rejects the
 * whole batch untouched. Geometry is never merged; one undo step reverts it.
 */
function applyPackParts(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'pack-parts' }>,
  index: number,
  baseRevision: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`

  if (command.previewRevision > baseRevision) {
    fail(
      issue(
        'invalid-preview-revision',
        `${commandPath}.previewRevision`,
        index,
        'previewRevision',
        `previewRevision ${command.previewRevision} is ahead of baseRevision ${baseRevision}; run a pack-preview at the current revision first`,
      ),
    )
  }
  if (command.previewRevision < baseRevision) {
    fail(
      issue(
        'stale-preview',
        `${commandPath}.previewRevision`,
        index,
        'previewRevision',
        `previewRevision ${command.previewRevision} is stale; the preview was taken at an older revision than baseRevision ${baseRevision} — re-run pack-preview`,
      ),
    )
  }

  const scoped = resolvePackScope(working, command, commandPath, index)
  const scopeField = command.partId !== undefined
    ? 'partId'
    : command.groupId !== undefined
      ? 'groupId'
      : 'type'

  const result = commitPackScope(working, {
    parts: scoped,
    viewState,
    options: {
      ...(command.solidIslandSize === undefined
        ? {}
        : { solidIslandSize: command.solidIslandSize }),
      ...(command.gutter === undefined ? {} : { gutter: command.gutter }),
    },
  })

  if (result.status === 'blocked') {
    fail(
      issue(
        'pack-part-skipped',
        `${commandPath}.${scopeField}`,
        index,
        scopeField,
        result.message,
      ),
    )
  }
  if (result.status === 'failed') {
    const failure = result.failure
    if (failure.code === 'overflow') {
      fail(
        issue(
          'pack-overflow',
          `${commandPath}.solidIslandSize`,
          index,
          'solidIslandSize',
          `${failure.message} Required ${failure.required.width} x ${failure.required.height} px.`,
        ),
      )
    }
    if (failure.code === 'unsupported-uv') {
      fail(
        issue(
          'pack-unsupported-uv',
          `${commandPath}.${scopeField}`,
          index,
          scopeField,
          failure.message,
        ),
      )
    }
    fail(
      issue(
        'pack-no-scope',
        `${commandPath}.${scopeField}`,
        index,
        scopeField,
        failure.message,
      ),
    )
  }

  for (const part of scoped) {
    if (part.mesh.faces.length === 0) {
      continue
    }
    recordAffected(affected, 'part', part.id)
    for (const face of part.mesh.faces) {
      recordAffected(affected, 'face', face.id)
    }
  }
  recordTextureChanges(working, result.document, affected)
  return result.document
}

/**
 * Resolve a `set-primitive-segments` scope against the working
 * document with planner issue codes. Mirrors the scoped-query
 * semantics and cap of `simplify-parts`.
 */
function resolvePrimitiveSegmentsScope(
  document: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-primitive-segments' }>,
  commandPath: string,
  index: number,
): PartRecord[] {
  let scoped: PartRecord[]
  let scopeField = 'type'
  if (command.partId !== undefined) {
    scopeField = 'partId'
    const part = document.parts.find((candidate) => candidate.id === command.partId)
    if (part === undefined) {
      fail(
        issue(
          'unknown-part',
          `${commandPath}.partId`,
          index,
          'partId',
          `unknown part "${command.partId}"`,
        ),
      )
    }
    scoped = [part]
  } else if (command.groupId !== undefined) {
    scopeField = 'groupId'
    const group = document.groups.find((candidate) => candidate.id === command.groupId)
    if (group === undefined) {
      fail(
        issue(
          'unknown-group',
          `${commandPath}.groupId`,
          index,
          'groupId',
          `unknown group "${command.groupId}"`,
        ),
      )
    }
    if (command.includeDescendants === true) {
      const groupIds = descendantGroupIds(document, command.groupId)
      scoped = document.parts.filter(
        (part) => part.parentGroupId !== null && groupIds.has(part.parentGroupId),
      )
    } else {
      scoped = document.parts.filter((part) => part.parentGroupId === command.groupId)
    }
  } else {
    scoped = [...document.parts]
  }
  if (scoped.length > MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS) {
    fail(
      issue(
        'primitive-segments-scope-too-large',
        `${commandPath}.${scopeField}`,
        index,
        scopeField,
        `set-primitive-segments scope has ${scoped.length} parts, exceeding the cap of ${MAX_PRIMITIVE_SEGMENTS_PREVIEW_PARTS}`,
      ),
    )
  }
  return scoped
}

/**
 * Plan one `set-primitive-segments` command: pin `previewRevision`,
 * re-derive recognition classification in the working document, and
 * splice rebuilt part copies in (part record preserved verbatim
 * apart from `mesh`). STRICT: the first skipped scoped part rejects
 * the whole batch untouched. Unchanged parts are left alone; an
 * all-unchanged or empty scope returns the working document
 * unwritten (a planner no-op).
 */
function applySetPrimitiveSegments(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-primitive-segments' }>,
  index: number,
  baseRevision: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`

  if (command.previewRevision > baseRevision) {
    fail(
      issue(
        'invalid-preview-revision',
        `${commandPath}.previewRevision`,
        index,
        'previewRevision',
        `previewRevision ${command.previewRevision} is ahead of baseRevision ${baseRevision}; run a primitive-segments-preview at the current revision first`,
      ),
    )
  }
  if (command.previewRevision < baseRevision) {
    fail(
      issue(
        'stale-preview',
        `${commandPath}.previewRevision`,
        index,
        'previewRevision',
        `previewRevision ${command.previewRevision} is stale; the preview was taken at an older revision than baseRevision ${baseRevision} — re-run primitive-segments-preview`,
      ),
    )
  }

  const scoped = resolvePrimitiveSegmentsScope(working, command, commandPath, index)
  const scopeField = command.partId !== undefined
    ? 'partId'
    : command.groupId !== undefined
      ? 'groupId'
      : 'type'

  let next = working
  for (const scopedPart of scoped) {
    const currentPart = next.parts.find((candidate) => candidate.id === scopedPart.id)!
    const classification = classifyPrimitiveSegmentsPart(
      currentPart,
      command.segments,
      viewState,
    )
    if (classification.row.status === 'skipped') {
      fail(
        issue(
          'primitive-segments-part-skipped',
          `${commandPath}.${scopeField}`,
          index,
          scopeField,
          `part "${currentPart.id}" (${currentPart.name}) is skipped: ${classification.row.skipReason}; narrow the set-primitive-segments scope or fix the part, then re-preview`,
        ),
      )
    }
    if (classification.row.status !== 'eligible') {
      continue
    }
    const rebuiltPart = classification.rebuiltPart!
    next = {
      ...next,
      parts: next.parts.map((part) => (part.id === rebuiltPart.id ? rebuiltPart : part)),
    }
    recordAffected(affected, 'part', rebuiltPart.id)
    for (const face of rebuiltPart.mesh.faces) {
      recordAffected(affected, 'face', face.id)
    }
    for (const vertex of rebuiltPart.mesh.vertices) {
      recordAffected(affected, 'vertex', vertex.id)
    }
    if (rebuiltPart.parentGroupId !== null) {
      recordAffected(affected, 'group', rebuiltPart.parentGroupId)
    }
  }
  return next
}

/** Plan one synchronous command against the candidate document. */
/**
 * Linked-instance edit guard (I04): descendants of a live link reject
 * direct geometry/paint/animation edits with a make-unique hint;
 * explicit root placement, material overrides (assign/detach-material,
 * not listed here) and detachment stay allowed. Deleting a mapped
 * source node is likewise protected while any link references it.
 * Returns nothing — rejects via `fail` on the first offending target.
 */
function linkedInstanceGuard(
  working: ProjectDocument,
  command: EditCommand,
  index: number,
): void {
  const links = working.instanceLinks
  if (links === undefined || links.length === 0) return
  const commandPath = `commands[${index}]`
  const roots = new Set(links.map((link) => link.copyRootId))
  const descendantRoot = new Map<string, string>()
  const sourceRoot = new Map<string, string>()
  for (const link of links) {
    for (const [sourceId, copyId] of Object.entries(link.nodeIds)) {
      if (!sourceRoot.has(sourceId)) sourceRoot.set(sourceId, link.copyRootId)
      if (copyId !== link.copyRootId) descendantRoot.set(copyId, link.copyRootId)
    }
  }
  // I09: mapped copy faces with a stored paint override are authored
  // per-instance; their paint operations are allowed while every other
  // linked descendant edit stays guarded.
  const overriddenCopyFaceIds = new Set<string>()
  for (const link of links) {
    const overriddenSourceFaceIds = new Set(
      Object.values(link.paintOverrides ?? {}).flat(),
    )
    for (const [sourceFaceId, copyFaceId] of Object.entries(link.faceIds)) {
      if (overriddenSourceFaceIds.has(sourceFaceId)) overriddenCopyFaceIds.add(copyFaceId)
    }
  }
  const reject = (nodeId: string, field: string, rootId: string): never =>
    fail(
      issue(
        'linked-instance',
        `${commandPath}.${field}`,
        index,
        field,
        `"${nodeId}" belongs to linked instance "${rootId}"; detach it with make-unique before editing`,
      ),
    )
  const checkNode = (nodeId: string | undefined, field: string, allowRoot: boolean): void => {
    if (nodeId === undefined) return
    const rootId = descendantRoot.get(nodeId)
    if (rootId !== undefined) reject(nodeId, field, rootId)
    if (!allowRoot && roots.has(nodeId)) reject(nodeId, field, nodeId)
  }
  const checkNodes = (nodeIds: readonly string[], field: string, allowRoot: boolean): void => {
    for (const nodeId of nodeIds) checkNode(nodeId, field, allowRoot)
  }
  const checkFace = (faceId: string | undefined, field: string): void => {
    if (faceId === undefined) return
    if (overriddenCopyFaceIds.has(faceId)) return
    const located = locateFace(working, faceId)
    if (located !== null) checkNode(working.parts[located.partIndex].id, field, false)
  }
  const checkFaceTarget = (target: { faceId?: string; faceRef?: FaceRef }, field: string): void => {
    const resolved = resolveFaceTarget(working, target, commandPath, index)
    checkFace(resolved.faceId, field)
  }
  const checkSelector = (selector: FaceSelector): void => {
    const matches = resolveFaceSelector(working, selector, commandPath, index)
    for (const match of matches) {
      const faceId = working.parts[match.partIndex].mesh.faces[match.faceIndex]?.id
      if (faceId !== undefined && overriddenCopyFaceIds.has(faceId)) continue
      checkNode(working.parts[match.partIndex].id, 'selector', false)
    }
  }
  const checkParent = (parentGroupId: string | null | undefined): void => {
    if (parentGroupId !== undefined && parentGroupId !== null) {
      checkNode(parentGroupId, 'parentGroupId', false)
    }
  }

  switch (command.type) {
    case 'make-unique':
    case 'assign-material':
    case 'detach-material':
    case 'set-instance-paint-override':
    case 'clear-instance-paint-override':
      return
    // Root placement family: the copy root itself is allowed.
    case 'transform-group':
    case 'set-group-pivot':
    case 'rotate-group':
      checkNode(command.groupId, 'groupId', true)
      return
    case 'set-world-transform':
    case 'rotate-node':
    case 'align-axis':
    case 'look-at':
    case 'offset-along-axis':
    case 'fit-between':
    case 'attach-to-node':
    case 'place-on-face':
    case 'rotate-around-point':
      checkNode(command.nodeId, 'nodeId', true)
      return
    case 'distribute-along-axis':
      checkNodes(command.nodeIds, 'nodeIds', true)
      return
    case 'reparent-node': {
      checkNode(command.nodeId, 'nodeId', true)
      checkParent(command.parentGroupId)
      return
    }
    case 'set-key':
    case 'move-key':
    case 'delete-key':
      checkNode(command.nodeId, 'nodeId', true)
      return
    case 'delete-part': {
      const rootId = descendantRoot.get(command.partId)
      if (rootId !== undefined) reject(command.partId, 'partId', rootId)
      const source = sourceRoot.get(command.partId)
      if (source !== undefined) {
        fail(
          issue(
            'linked-instance',
            `${commandPath}.partId`,
            index,
            'partId',
            `"${command.partId}" is the source of linked instance "${source}"; detach it with make-unique before deleting`,
          ),
        )
      }
      return
    }
    case 'delete-group': {
      const rootId = descendantRoot.get(command.groupId)
      if (rootId !== undefined) reject(command.groupId, 'groupId', rootId)
      const source = sourceRoot.get(command.groupId)
      if (source !== undefined) {
        fail(
          issue(
            'linked-instance',
            `${commandPath}.groupId`,
            index,
            'groupId',
            `"${command.groupId}" is the source of linked instance "${source}"; detach it with make-unique before deleting`,
          ),
        )
      }
      if (roots.has(command.groupId)) {
        reject(command.groupId, 'groupId', command.groupId)
      }
      return
    }
    case 'transform-part':
    case 'set-part':
    case 'set-pivot':
    case 'resize-part':
    case 'move-vertices':
    case 'randomize-vertices':
    case 'taper-part':
    case 'bend-part':
    case 'twist-part':
    case 'shear-part':
    case 'smooth-part':
    case 'displace-part':
    case 'subdivide-part':
    case 'shell-part':
    case 'conform-part':
    case 'bridge-loops':
    case 'duplicate-part':
    case 'set-edge-length':
    case 'set-face-shading':
    case 'set-dimensions':
    case 'linear-array':
    case 'radial-array':
    case 'scatter-parts':
      checkNode(command.partId, 'partId', false)
      return
    case 'simplify-parts': {
      // Scope-resolved (repair): group+includeDescendants and scopeless
      // scopes fold in linked copies even when the named group is an
      // unlinked ancestor — check every scoped part, copy-root members
      // included (no root exemption for re-tessellation families).
      const scoped = resolveSimplifyScope(working, command, commandPath, index)
      const scopeField = command.partId !== undefined
        ? 'partId'
        : command.groupId !== undefined
          ? 'groupId'
          : 'type'
      for (const scopedPart of scoped) {
        checkNode(scopedPart.id, scopeField, false)
      }
      return
    }
    case 'pack-parts': {
      // Repacking rewrites UVs and texture ownership; linked copy nodes and
      // roots must be detached first. Source parts are guarded by the pack
      // classifier (`linked-instance` skip), so this guards the copy side.
      const scoped = resolvePackScope(working, command, commandPath, index)
      const scopeField = command.partId !== undefined
        ? 'partId'
        : command.groupId !== undefined
          ? 'groupId'
          : 'type'
      for (const scopedPart of scoped) {
        checkNode(scopedPart.id, scopeField, false)
      }
      return
    }
    case 'set-primitive-segments': {
      const scoped = resolvePrimitiveSegmentsScope(working, command, commandPath, index)
      const scopeField = command.partId !== undefined
        ? 'partId'
        : command.groupId !== undefined
          ? 'groupId'
          : 'type'
      for (const scopedPart of scoped) {
        checkNode(scopedPart.id, scopeField, false)
      }
      return
    }
    case 'align-parts':
    case 'group-parts':
    case 'weld-parts':
      checkNodes(command.partIds, 'partIds', false)
      return
    case 'duplicate-group':
    case 'mirror-group':
    case 'instance-group':
    case 'radial-group-array':
      checkNode(command.groupId, 'groupId', false)
      return
    case 'capture-shared-rig':
      checkNode(command.rootGroupId, 'rootGroupId', false)
      return
    case 'fill-face':
    case 'draw-face-shape':
    case 'draw-face-shapes':
    case 'make-face-paintable':
      checkFaceTarget(command, 'faceId')
      return
    case 'draw-height-shape':
      checkFaceTarget(command, 'faceId')
      return
    case 'generate-height-from-paint':
    case 'set-relief-strength':
    case 'set-relief-enabled':
    case 'remove-relief': {
      const texture = working.textures.find(
        (candidate) => candidate.id === command.textureId,
      )
      if (texture !== undefined) {
        for (const referenced of referencedPartsForTexturePage(working, texture.id)) {
          checkNode(referenced.partId, 'textureId', false)
        }
      }
      return
    }
    case 'pull-face':
    case 'inset-face':
    case 'cut-face':
      checkNode(command.partId, 'partId', false)
      checkFace(command.faceId, 'faceId')
      return
    case 'update-annular-recipe':
      checkNode(command.partId, 'partId', false)
      return
    case 'update-radial-assembly':
      checkNode(command.sourceGroupId, 'sourceGroupId', false)
      return
    case 'bake-recipe':
      if (typeof command.partId === 'string') {
        checkNode(command.partId, 'partId', false)
      }
      if (typeof command.sourceGroupId === 'string') {
        checkNode(command.sourceGroupId, 'sourceGroupId', false)
      }
      return
    case 'bevel-edge':
      checkNode(command.partId, 'partId', false)
      return
    case 'recolor-faces':
    case 'paint-gradient':
    case 'paint-stripes':
      checkSelector(command.selector)
      return
    case 'paint-pattern':
    case 'industrial-panels':
      if (command.selector !== undefined) {
        checkSelector(command.selector)
      } else {
        checkFaceTarget(command, 'faceId')
      }
      return
    case 'create-paint-sheet':
    case 'allocate-face-region':
    case 'project-uv':
    case 'transform-uv':
      checkNode(command.partId, 'partId', false)
      return
    case 'snap-sockets':
      checkNode(command.movingRootId, 'movingRootId', true)
      checkNode(command.movingSocketId, 'movingSocketId', true)
      checkNode(command.targetSocketId, 'targetSocketId', true)
      return
    case 'add-part':
    case 'create-group':
    case 'create-socket':
    case 'connect-points':
    case 'create-arc':
    case 'create-shape':
    case 'create-surface':
    case 'lathe-profile':
    case 'sweep-profile':
    case 'loft-profile':
    case 'add-mesh':
    case 'extrude-profile':
      checkParent(command.parentGroupId)
      return
    case 'transform-parts':
      checkNodes(command.partIds, 'partIds', false)
      return
    case 'bulk-edit-parts': {
      const resolved = resolveBulkEditPartIds(working, command.scope)
      if (!resolved.ok) bulkScopeFail(resolved.error, commandPath, index)
      const materialOnly =
        command.materialId !== undefined &&
        command.name === undefined &&
        command.baseColor === undefined &&
        command.translation === undefined &&
        command.rotation === undefined &&
        command.scale === undefined
      for (const partId of resolved.partIds) {
        const rootId = descendantRoot.get(partId)
        if (rootId !== undefined && !materialOnly) reject(partId, 'scope', rootId)
        if (!materialOnly && roots.has(partId)) reject(partId, 'scope', partId)
      }
      return
    }
    case 'animate-rotation':
      checkNode(command.nodeId, 'nodeId', true)
      return
    case 'animate-orbit':
    case 'animate-oscillate':
    case 'animate-pulse':
      checkNodes(command.nodeIds, 'nodeIds', true)
      return
    case 'distribute-details':
      checkNode(command.partId, 'partId', false)
      if (command.selector !== undefined) {
        checkSelector(command.selector)
      } else {
        for (const faceId of command.faceIds ?? []) checkFace(faceId, 'faceIds')
      }
      return
    case 'detail-preset':
      checkParent(command.parentGroupId)
      if (command.selector !== undefined) {
        checkSelector(command.selector)
      } else {
        for (const faceId of command.faceIds ?? []) checkFace(faceId, 'faceIds')
      }
      return
    case 'wrap-around':
      checkNode(command.detailPartId, 'detailPartId', false)
      checkNode(command.cylinderPartId, 'cylinderPartId', false)
      return
    case 'set-sheet-layout': {
      const texture = working.textures.find((candidate) => candidate.id === command.textureId)
      if (texture !== undefined) checkNode(texture.ownerPartId, 'textureId', false)
      return
    }
    case 'set-metadata':
      checkNode(command.nodeId, 'nodeId', false)
      return
    case 'set-asset-profile':
      checkNode(command.rootGroupId, 'rootGroupId', false)
      return
    case 'panelize-quad':
      checkNode(command.partId, 'partId', false)
      checkFace(command.faceId, 'faceId')
      return
    case 'update-clip':
    case 'delete-clip':
    case 'close-loop': {
      const clip = working.clips.find((candidate) => candidate.id === command.clipId)
      if (clip !== undefined) {
        for (const track of clip.tracks) {
          checkNode(track.nodeId, 'clipId', true)
        }
      }
      return
    }
    default:
      return
  }
}

/**
 * Resolve one per-copy paint override target (I09): a mapped destination
 * face of the selected link, keyed back to its source part and face
 * identity. Returns null when the face is not a mapped copy face of that
 * link (unknown, foreign or stale correspondence).
 */
function mappedInstanceFace(
  document: ProjectDocument,
  link: InstanceLinkRecord,
  destFaceId: string,
): {
  sourcePartId: string
  sourceFaceId: string
  destPartId: string
} | null {
  const located = locateFace(document, destFaceId)
  if (located === null) return null
  const destPartId = document.parts[located.partIndex].id
  const partEntry = Object.entries(link.nodeIds).find(
    ([sourceId, copyId]) =>
      copyId === destPartId && document.parts.some((part) => part.id === sourceId),
  )
  if (partEntry === undefined) return null
  const sourceFaceId = Object.entries(link.faceIds).find(
    ([, copyFaceId]) => copyFaceId === destFaceId,
  )?.[0]
  if (sourceFaceId === undefined) return null
  const sourcePart = document.parts.find((part) => part.id === partEntry[0])
  if (sourcePart === undefined) return null
  if (!sourcePart.mesh.faces.some((face) => face.id === sourceFaceId)) return null
  return { sourcePartId: sourcePart.id, sourceFaceId, destPartId }
}

/** Sort + dedupe one override face list (stable storage form). */
function normalizedOverrideFaceIds(faceIds: readonly string[]): string[] {
  return [...new Set(faceIds)].sort()
}

/** Rebuild one link with the given paint overrides; empty maps are omitted. */
function linkWithPaintOverrides(
  link: InstanceLinkRecord,
  paintOverrides: Record<string, string[]>,
): InstanceLinkRecord {
  const entries = Object.entries(paintOverrides)
    .map(([partId, faceIds]) => [partId, normalizedOverrideFaceIds(faceIds)] as const)
    .filter(([, faceIds]) => faceIds.length > 0)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  if (entries.length === 0) {
    const { paintOverrides: _removed, ...rest } = link
    void _removed
    return rest
  }
  return { ...link, paintOverrides: Object.fromEntries(entries) }
}

/**
 * `set-instance-paint-override` (I09): protect mapped copy faces from
 * source paint propagation, storing source part/face identity in the link.
 */
function applySetInstancePaintOverride(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-instance-paint-override' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const links = working.instanceLinks ?? []
  const linkIndex = links.findIndex(
    (link) =>
      link.copyRootId === command.copyRootId ||
      Object.values(link.nodeIds).includes(command.copyRootId) ||
      Object.values(link.faceIds).includes(command.copyRootId),
  )
  if (linkIndex < 0) {
    fail(
      issue(
        'unknown-instance',
        `${commandPath}.copyRootId`,
        index,
        'copyRootId',
        `no linked instance contains "${command.copyRootId}"`,
      ),
    )
  }
  const link = links[linkIndex]
  const nextOverrides: Record<string, string[]> = {}
  for (const [partId, faceIds] of Object.entries(link.paintOverrides ?? {})) {
    nextOverrides[partId] = [...faceIds]
  }
  command.faceIds.forEach((faceId, faceIndex) => {
    const path = `${commandPath}.faceIds[${faceIndex}]`
    const located = locateFace(working, faceId)
    if (located === null) {
      fail(issue('unknown-face', path, index, 'faceIds', `unknown face "${faceId}"`))
    }
    const face = located!.face
    const identity = mappedInstanceFace(working, link, faceId)
    if (identity === null) {
      fail(
        issue(
          'foreign-face',
          path,
          index,
          'faceIds',
          `face "${faceId}" is not a mapped copy face of linked instance "${link.copyRootId}"`,
        ),
      )
    }
    if (face.textureId === null || face.slot === null) {
      fail(
        issue(
          'unmapped-face',
          path,
          index,
          'faceIds',
          `face "${faceId}" is not mapped; per-copy paint requires an existing face region`,
        ),
      )
    }
    const list = nextOverrides[identity!.sourcePartId] ?? []
    list.push(identity!.sourceFaceId)
    nextOverrides[identity!.sourcePartId] = list
    recordAffected(affected, 'face', faceId)
    recordAffected(affected, 'part', identity!.destPartId)
  })
  const nextLink = linkWithPaintOverrides(link, nextOverrides)
  if (JSON.stringify(nextLink.paintOverrides ?? {}) === JSON.stringify(link.paintOverrides ?? {})) {
    return working
  }
  recordAffected(affected, 'group', link.copyRootId)
  return {
    ...working,
    instanceLinks: links.map((candidate, candidateIndex) =>
      candidateIndex === linkIndex ? nextLink : candidate,
    ),
  }
}

/**
 * `clear-instance-paint-override` (I09): release paint protection without
 * touching texels; omitted faceIds clears every override on the link.
 */
function applyClearInstancePaintOverride(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'clear-instance-paint-override' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const links = working.instanceLinks ?? []
  const linkIndex = links.findIndex(
    (link) =>
      link.copyRootId === command.copyRootId ||
      Object.values(link.nodeIds).includes(command.copyRootId) ||
      Object.values(link.faceIds).includes(command.copyRootId),
  )
  if (linkIndex < 0) {
    fail(
      issue(
        'unknown-instance',
        `${commandPath}.copyRootId`,
        index,
        'copyRootId',
        `no linked instance contains "${command.copyRootId}"`,
      ),
    )
  }
  const link = links[linkIndex]
  const nextOverrides: Record<string, string[]> = {}
  for (const [partId, faceIds] of Object.entries(link.paintOverrides ?? {})) {
    nextOverrides[partId] = [...faceIds]
  }
  if (command.faceIds === undefined) {
    for (const partId of Object.keys(nextOverrides)) delete nextOverrides[partId]
    for (const destFaceId of Object.values(link.faceIds)) {
      recordAffected(affected, 'face', destFaceId)
    }
  } else {
    command.faceIds.forEach((faceId, faceIndex) => {
      const path = `${commandPath}.faceIds[${faceIndex}]`
      const identity = mappedInstanceFace(working, link, faceId)
      const list = identity === null ? undefined : nextOverrides[identity.sourcePartId]
      if (identity === null || list === undefined || !list.includes(identity.sourceFaceId)) {
        fail(
          issue(
            'unknown-face',
            path,
            index,
            'faceIds',
            `face "${faceId}" has no paint override on linked instance "${link.copyRootId}"`,
          ),
        )
      }
      nextOverrides[identity!.sourcePartId] = list!.filter(
        (candidate) => candidate !== identity!.sourceFaceId,
      )
      recordAffected(affected, 'face', faceId)
      recordAffected(affected, 'part', identity!.destPartId)
    })
  }
  const nextLink = linkWithPaintOverrides(link, nextOverrides)
  if (JSON.stringify(nextLink.paintOverrides ?? {}) === JSON.stringify(link.paintOverrides ?? {})) {
    return working
  }
  recordAffected(affected, 'group', link.copyRootId)
  return {
    ...working,
    instanceLinks: links.map((candidate, candidateIndex) =>
      candidateIndex === linkIndex ? nextLink : candidate,
    ),
  }
}

/**
 * `make-unique` (I04): clear only the selected link record. Meshes,
 * transforms, textures and every other link stay exactly in place;
 * one undo step restores the link. The target may be the copy root or
 * any mapped copy node/face id of the instance.
 */
function applyMakeUnique(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'make-unique' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const links = working.instanceLinks ?? []
  const linkIndex = links.findIndex(
    (link) =>
      link.copyRootId === command.copyRootId ||
      Object.values(link.nodeIds).includes(command.copyRootId) ||
      Object.values(link.faceIds).includes(command.copyRootId),
  )
  if (linkIndex < 0) {
    fail(
      issue(
        'unknown-instance',
        `${commandPath}.copyRootId`,
        index,
        'copyRootId',
        `no linked instance contains "${command.copyRootId}"`,
      ),
    )
  }
  const removed = links[linkIndex]
  recordAffected(affected, 'group', removed.copyRootId)
  return {
    ...working,
    instanceLinks: links.filter((_, candidateIndex) => candidateIndex !== linkIndex),
  }
}

/**
 * `refresh-instances` (I05): propagate source-local transforms and
 * vertex positions into linked copies at unchanged topology. Every
 * selected link preflights topology (node set, kinds, per-part vertex
 * counts, face set and per-face loop correspondence by vertex index)
 * before anything is written; any mismatch rejects
 * `topology-mismatch` preserving the whole document. Copy roots keep
 * their placements and stable destination ids; signatures advance to
 * the recomputed source signature.
 */
function applyRefreshInstances(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'refresh-instances' }>,
  index: number,
  viewState: PartViewState,
  affected: MutableAffected,
  sourceSignatureCache?: SourceSignatureCache,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const links = working.instanceLinks ?? []
  let selected = links
  if (command.copyRootId !== undefined) {
    const found = links.find(
      (link) =>
        link.copyRootId === command.copyRootId ||
        Object.values(link.nodeIds).includes(command.copyRootId!) ||
        Object.values(link.faceIds).includes(command.copyRootId!),
    )
    if (found === undefined) {
      fail(
        issue(
          'unknown-instance',
          `${commandPath}.copyRootId`,
          index,
          'copyRootId',
          `no linked instance contains "${command.copyRootId}"`,
        ),
      )
    }
    selected = [found]
  }
  if (selected.length === 0) {
    return working
  }
  const signatureCache =
    sourceSignatureCache ?? createSourceSignatureCache('refresh')

  const mismatch = (link: InstanceLinkRecord, detail: string): never =>
    fail(
      issue(
        'topology-mismatch',
        `${commandPath}.copyRootId`,
        index,
        'copyRootId',
        `linked instance "${link.copyRootId}" cannot refresh: ${detail}`,
      ),
    )

  // Preflight every selected link before writing anything.
  interface RefreshPlan {
    link: InstanceLinkRecord
    signature: string
    groupUpdates: Array<{ destId: string; source: GroupRecord; destParentId: string | null }>
    partUpdates: Array<{ destId: string; source: PartRecord; destParentId: string | null }>
    paintJobs: Array<{
      destTextureId: string
      destRect: { x: number; y: number; width: number; height: number }
      sourceTexture: ProjectDocument['textures'][number]
      sourceRect: { x: number; y: number; width: number; height: number }
      sourcePartId: string
      sourceFaceId: string
    }>
    addedGroups: Array<{ destId: string; source: GroupRecord }>
    addedParts: Array<{ destId: string; source: PartRecord }>
    removedDestPartIds: string[]
    removedDestGroupIds: string[]
  }
  const plans: RefreshPlan[] = []
  for (const link of selected) {
    const sourceRoot = working.groups.find((group) => group.id === link.sourceGroupId)
    if (sourceRoot === undefined) {
      mismatch(link, `source group "${link.sourceGroupId}" is missing`)
    }
    const subtree = collectGroupSubtree(working, sourceRoot!.id)
    const sourceNodeIds = new Set<string>([
      ...subtree.groups.map((group) => group.id),
      ...subtree.parts.map((part) => part.id),
    ])
    const linkNodeIds = Object.keys(link.nodeIds)
    // I08 reconcile partition: survivors keep stable destination ids;
    // added leaves get deterministic `${prefix}-${sourceId}` dest ids
    // (prefix derived from the copy root id); removed leaves' dest
    // nodes are deleted at apply time.
    const suffix = `-${link.sourceGroupId}`
    const prefix = link.copyRootId.endsWith(suffix)
      ? link.copyRootId.slice(0, -suffix.length)
      : null
    const removedSourceIds = linkNodeIds.filter((nodeId) => !sourceNodeIds.has(nodeId))
    const addedDestIdBySourceId = new Map<string, string>()
    for (const nodeId of sourceNodeIds) {
      if (nodeId in link.nodeIds) continue
      if (prefix === null || prefix.length === 0) {
        mismatch(link, 'cannot derive destination id prefix for added leaves')
      }
      const destId = `${prefix}-${nodeId}`
      if (destId.length > MAX_STABLE_ID_LENGTH) {
        mismatch(link, `generated id "${destId}" exceeds the stable-id length`)
      }
      const collides = working.groups.some((group) => group.id === destId) ||
        working.parts.some((part) => part.id === destId)
      if (collides && !removedSourceIds.includes(nodeId)) {
        mismatch(link, `generated id "${destId}" for added leaf "${nodeId}" already exists`)
      }
      addedDestIdBySourceId.set(nodeId, destId)
    }
    const mappedParentOf = (sourceParentId: string | null): string | null => {
      if (sourceParentId === null) return null
      return link.nodeIds[sourceParentId] ?? addedDestIdBySourceId.get(sourceParentId) ?? null
    }
    // I09 paint overrides: every stored source part+face identity must still
    // resolve to a live source face, a mapped destination face and a
    // representable rect. Orphans reject explicitly instead of silently
    // dropping authored paint.
    const overrideKeys = new Set<string>()
    const conflict = (detail: string): never =>
      fail(
        issue(
          'paint-override-conflict',
          `${commandPath}.copyRootId`,
          index,
          'copyRootId',
          `linked instance "${link.copyRootId}" paint override cannot refresh: ${detail}`,
        ),
      )
    for (const [sourcePartId, overrideFaceIds] of Object.entries(link.paintOverrides ?? {})) {
      const sourcePart = subtree.parts.find((part) => part.id === sourcePartId)
      if (sourcePart === undefined) {
        conflict(`source part "${sourcePartId}" is missing`)
      }
      if (link.nodeIds[sourcePartId] === undefined) {
        conflict(`source part "${sourcePartId}" has no destination mapping`)
      }
      for (const sourceFaceId of overrideFaceIds) {
        const sourceFace = sourcePart!.mesh.faces.find((face) => face.id === sourceFaceId)
        if (sourceFace === undefined) {
          conflict(`source face "${sourceFaceId}" is missing`)
        }
        if (sourceFace!.textureId === null || sourceFace!.slot === null) {
          conflict(`source face "${sourceFaceId}" is no longer mapped`)
        }
        const destFaceId = link.faceIds[sourceFaceId]
        if (destFaceId === undefined) {
          conflict(`source face "${sourceFaceId}" has no destination face`)
        }
        const destFace = locateFace(working, destFaceId!)?.face
        if (destFace === undefined || destFace.textureId === null || destFace.slot === null) {
          conflict(`copy face "${destFaceId}" is missing or unmapped`)
        }
        overrideKeys.add(`${sourcePartId}\u0000${sourceFaceId}`)
      }
    }
    const groupUpdates: RefreshPlan['groupUpdates'] = []
    const partUpdates: RefreshPlan['partUpdates'] = []
    const paintJobs: RefreshPlan['paintJobs'] = []
    const addedGroups: RefreshPlan['addedGroups'] = []
    const addedParts: RefreshPlan['addedParts'] = []
    for (const source of subtree.groups) {
      const destId = link.nodeIds[source.id]
      if (destId === undefined) {
        addedGroups.push({ destId: addedDestIdBySourceId.get(source.id)!, source })
        continue
      }
      const dest = working.groups.find((group) => group.id === destId)
      if (dest === undefined) {
        mismatch(link, `copy group "${destId}" is missing`)
      }
      if (source.id !== link.sourceGroupId) {
        groupUpdates.push({ destId, source, destParentId: mappedParentOf(source.parentGroupId) })
      }
    }
    const sourceFaceIds = new Set<string>()
    for (const source of subtree.parts) {
      const destId = link.nodeIds[source.id]
      if (destId === undefined) {
        addedParts.push({ destId: addedDestIdBySourceId.get(source.id)!, source })
        continue
      }
      const dest = working.parts.find((part) => part.id === destId)
      if (dest === undefined) {
        mismatch(link, `copy part "${destId}" is missing`)
      }
      if (dest!.mesh.vertices.length !== source.mesh.vertices.length) {
        mismatch(link, `part "${source.id}" vertex count changed`)
      }
      if (viewState.lockedPartIds.has(dest!.id)) {
        fail(
          issue(
            'part-locked',
            `${commandPath}.copyRootId`,
            index,
            'copyRootId',
            `copy part "${dest!.id}" is locked`,
          ),
        )
      }
      const destVertexIndexBySourceIndex = dest!.mesh.vertices.map(
        (vertex) => vertex.id,
      )
      for (const sourceFace of source.mesh.faces) {
        sourceFaceIds.add(sourceFace.id)
        const destFaceId = link.faceIds[sourceFace.id]
        const destFace = dest!.mesh.faces.find((face) => face.id === destFaceId)
        if (destFace === undefined) {
          mismatch(link, `copy face "${destFaceId}" is missing`)
        }
        if (destFace!.vertexIds.length !== sourceFace.vertexIds.length) {
          mismatch(link, `face "${sourceFace.id}" vertex count changed`)
        }
        sourceFace.vertexIds.forEach((vertexId, corner) => {
          const sourceIndex = source.mesh.vertices.findIndex(
            (vertex) => vertex.id === vertexId,
          )
          if (
            sourceIndex < 0 ||
            destFace!.vertexIds[corner] !== destVertexIndexBySourceIndex[sourceIndex]
          ) {
            mismatch(link, `face "${sourceFace.id}" loop correspondence changed`)
          }
        })
        // Paint representability (I06): mapping kind must match per pair;
        // mapped pairs need resolvable slots on both sides, and any
        // source named-material binding must resolve.
        const sourceMapped = sourceFace.textureId !== null && sourceFace.slot !== null
        const destMapped = destFace!.textureId !== null && destFace!.slot !== null
        if (sourceMapped !== destMapped) {
          mismatch(link, `face "${sourceFace.id}" mapping changed representability`)
        }
        if (
          sourceFace.materialId != null &&
          !(working.materials ?? []).some((material) => material.id === sourceFace.materialId)
        ) {
          mismatch(link, `face "${sourceFace.id}" material binding "${sourceFace.materialId}" is missing`)
        }
        if (sourceMapped) {
          const sourceTexture = working.textures.find((t) => t.id === sourceFace.textureId)
          const destTexture = working.textures.find((t) => t.id === destFace!.textureId)
          if (sourceTexture === undefined || destTexture === undefined) {
            mismatch(link, `face "${sourceFace.id}" texture is missing`)
          }
          // Rects derive from facePaintBounds (works for atlas slots and
          // variable-resolution imported sheets); sizes must match.
          const sourceRect = facePaintBounds(sourceTexture!, sourceFace as MappedFace)
          const destRect = facePaintBounds(destTexture!, destFace! as MappedFace)
          if (
            sourceRect === null ||
            destRect === null ||
            sourceRect.width !== destRect.width ||
            sourceRect.height !== destRect.height
          ) {
            if (overrideKeys.has(`${source.id}\u0000${sourceFace.id}`)) {
              conflict(
                `face "${sourceFace.id}" paint rects are not representable after the UV change`,
              )
            }
            mismatch(link, `face "${sourceFace.id}" paint rects are unrepresentable (size mismatch)`)
          }
          if (!overrideKeys.has(`${source.id}\u0000${sourceFace.id}`)) {
            paintJobs.push({
              destTextureId: destTexture!.id,
              destRect: { ...destRect! },
              sourceTexture: sourceTexture!,
              sourceRect: { ...sourceRect! },
              sourcePartId: source.id,
              sourceFaceId: sourceFace.id,
            })
          }
        }
      }
      // Per-survivor face-set equality, both directions (repair): the
      // dest part's face set must be exactly the mapped counterparts of
      // the source part's faces — a removed source face (dest extra) or
      // an added source face (no correspondence) rejects instead of
      // silently retaining divergent geometry and advancing signature.
      const expectedDestFaceIds = new Set(
        source.mesh.faces.map((face) => link.faceIds[face.id]),
      )
      if (
        dest!.mesh.faces.length !== expectedDestFaceIds.size ||
        dest!.mesh.faces.some((face) => !expectedDestFaceIds.has(face.id))
      ) {
        mismatch(link, `part "${source.id}" face set differs from the stored correspondence`)
      }
      partUpdates.push({ destId, source, destParentId: mappedParentOf(source.parentGroupId) })
    }
    // Surviving faces must all still have correspondences (added parts'
    // faces are fresh mappings created at apply time, not preflighted here).
    if ([...sourceFaceIds].some((faceId) => !(faceId in link.faceIds))) {
      mismatch(link, 'source face set differs from the stored correspondence')
    }
    const removedDestPartIds = removedSourceIds
      .map((sourceId) => link.nodeIds[sourceId])
      .filter((destId) => working.parts.some((part) => part.id === destId))
    const removedDestGroupIds = removedSourceIds
      .map((sourceId) => link.nodeIds[sourceId])
      .filter((destId) => working.groups.some((group) => group.id === destId))
    const signature = cachedInstanceSourceSignature(
      working,
      link.sourceGroupId,
      signatureCache,
    )
    if (signature === null) {
      mismatch(link, `source group "${link.sourceGroupId}" is missing`)
    }
    plans.push({
      link, signature: signature!, groupUpdates, partUpdates, paintJobs,
      addedGroups, addedParts, removedDestPartIds, removedDestGroupIds,
    })
  }

  let current = working
  const refreshedLinks = new Map<string, InstanceLinkRecord>()
  for (const plan of plans) {
    const groupById = new Map(current.groups.map((group) => [group.id, group] as const))
    for (const update of plan.groupUpdates) {
      const dest = groupById.get(update.destId)!
      const next = {
        ...dest,
        parentGroupId: update.destParentId,
        position: { ...update.source.position },
        rotation: { ...update.source.rotation },
        scale: { ...update.source.scale },
        pivot: { ...update.source.pivot },
      }
      current = {
        ...current,
        groups: current.groups.map((group) => (group.id === update.destId ? next : group)),
      }
      recordAffected(affected, 'group', update.destId)
    }
    const sourceFaceByDestId = new Map(
      Object.entries(plan.link.faceIds).map(([sourceId, destId]) => [destId, sourceId] as const),
    )
    for (const update of plan.partUpdates) {
      const dest = current.parts.find((part) => part.id === update.destId)!
      const vertices = dest.mesh.vertices.map((vertex, vertexIndex) => ({
        ...vertex,
        position: { ...update.source.mesh.vertices[vertexIndex].position },
      }))
      // I06 appearance: unmapped pairs take source baseColor + material
      // binding; mapped pairs keep destination UV placement/texture and
      // take only the material binding (slot pixels via paintJobs).
      const faces = dest.mesh.faces.map((face) => {
        const sourceFaceId = sourceFaceByDestId.get(face.id)
        if (sourceFaceId === undefined) return face
        const sourceFace = update.source.mesh.faces.find((f) => f.id === sourceFaceId)
        if (sourceFace === undefined) return face
        const resolvedMaterialId = sourceFace.materialId == null
          ? null
          : (plan.link.materialOverrides?.[sourceFace.materialId] ?? sourceFace.materialId)
        if (sourceFace.textureId !== null) {
          return { ...face, materialId: resolvedMaterialId }
        }
        return {
          ...face,
          baseColor: [...sourceFace.baseColor] as Rgba,
          materialId: resolvedMaterialId,
        }
      })
      const next = {
        ...dest,
        parentGroupId: update.destParentId,
        position: { ...update.source.position },
        rotation: { ...update.source.rotation },
        scale: { ...update.source.scale },
        pivot: { ...update.source.pivot },
        mesh: { ...dest.mesh, vertices, faces },
      }
      current = {
        ...current,
        parts: current.parts.map((part) => (part.id === update.destId ? next : part)),
      }
      recordAffected(affected, 'part', update.destId)
      for (const face of dest.mesh.faces) {
        recordAffected(affected, 'face', face.id)
      }
    }
    // I08 reconcile: create added leaves (groups first — subtree order
    // is parent-first), then remove deleted leaves' destinations.
    const addedNodeIds: Record<string, string> = {}
    const addedFaceIds: Record<string, string> = {}
    for (const added of plan.addedGroups) {
      const mappedParent = added.source.parentGroupId === null
        ? null
        : (plan.link.nodeIds[added.source.parentGroupId] ??
          plan.addedGroups.find((g) => g.source.id === added.source.parentGroupId)?.destId ??
          null)
      current = {
        ...current,
        groups: [
          ...current.groups,
          {
            ...added.source,
            id: added.destId,
            name: `${added.source.name} copy`,
            parentGroupId: mappedParent,
            position: { ...added.source.position },
            rotation: { ...added.source.rotation },
            scale: { ...added.source.scale },
            pivot: { ...added.source.pivot },
            ...(added.source.extras === undefined
              ? {}
              : { extras: cloneJsonRecord(added.source.extras) }),
          },
        ],
      }
      addedNodeIds[added.source.id] = added.destId
      recordAffected(affected, 'group', added.destId)
    }
    for (const added of plan.addedParts) {
      let result: ReturnType<typeof duplicatePart>
      try {
        result = duplicatePart(current, added.source.id, {
          id: added.destId,
          name: `${added.source.name} copy`,
        })
      } catch (error) {
        if (error instanceof PaintAllocationError) {
          fail(
            issue(
              'paint-allocation-failed',
              `${commandPath}.copyRootId`,
              index,
              'copyRootId',
              `could not allocate a paint region for reconciled copy "${added.destId}"`,
            ),
          )
        }
        const message = error instanceof Error ? error.message : ''
        if (message.includes('already exists') || message.includes('duplicate')) {
          mismatch(plan.link, `generated id "${added.destId}" already exists`)
        }
        throw error
      }
      const mappedParent = added.source.parentGroupId === null
        ? null
        : (plan.link.nodeIds[added.source.parentGroupId] ??
          addedNodeIds[added.source.parentGroupId] ??
          null)
      current = {
        ...result.document,
        parts: result.document.parts.map((part) =>
          part.id === added.destId ? { ...part, parentGroupId: mappedParent } : part,
        ),
      }
      addedNodeIds[added.source.id] = added.destId
      for (const [srcFaceId, destFaceId] of result.faceIdBySourceId) {
        addedFaceIds[srcFaceId] = destFaceId
      }
      recordAffected(affected, 'part', added.destId)
      const copy = result.document.parts.find((part) => part.id === added.destId)!
      for (const face of copy.mesh.faces) {
        recordAffected(affected, 'face', face.id)
      }
    }
    const removedPartIdSet = new Set(plan.removedDestPartIds)
    const removedFaceIds = new Set<string>()
    for (const part of current.parts) {
      if (!removedPartIdSet.has(part.id)) continue
      for (const face of part.mesh.faces) removedFaceIds.add(face.id)
    }
    if (removedPartIdSet.size > 0) {
      current = {
        ...current,
        parts: current.parts.filter((part) => !removedPartIdSet.has(part.id)),
      }
      for (const removedId of removedPartIdSet) {
        recordAffected(affected, 'part', removedId)
      }
    }
    if (plan.removedDestGroupIds.length > 0) {
      const removedGroupIdSet = new Set(plan.removedDestGroupIds)
      current = {
        ...current,
        groups: current.groups.filter((group) => !removedGroupIdSet.has(group.id)),
      }
      for (const removedId of removedGroupIdSet) {
        recordAffected(affected, 'group', removedId)
      }
    }
    // Rebuild correspondence: survivors keep stable dest ids, removed
    // entries drop, added entries join with fresh dest mappings.
    const survivingNodeIds: Record<string, string> = {}
    for (const [sourceId, destId] of Object.entries(plan.link.nodeIds)) {
      survivingNodeIds[sourceId] = destId
    }
    for (const removedSourceId of Object.keys(survivingNodeIds)) {
      const stillPresent =
        current.groups.some((group) => group.id === survivingNodeIds[removedSourceId]) ||
        current.parts.some((part) => part.id === survivingNodeIds[removedSourceId])
      const sourceStillPresent =
        working.groups.some((group) => group.id === removedSourceId) ||
        working.parts.some((part) => part.id === removedSourceId)
      if (!sourceStillPresent || !stillPresent) {
        delete survivingNodeIds[removedSourceId]
      }
    }
    const survivingFaceIds: Record<string, string> = {}
    for (const [sourceFaceId, destFaceId] of Object.entries(plan.link.faceIds)) {
      if (!removedFaceIds.has(destFaceId)) {
        survivingFaceIds[sourceFaceId] = destFaceId
      }
    }
    refreshedLinks.set(
      plan.link.copyRootId,
      linkWithPaintOverrides(
        {
          sourceGroupId: plan.link.sourceGroupId,
          copyRootId: plan.link.copyRootId,
          signature: plan.signature,
          nodeIds: { ...survivingNodeIds, ...addedNodeIds },
          faceIds: { ...survivingFaceIds, ...addedFaceIds },
          ...(plan.link.materialOverrides === undefined
            ? {}
            : { materialOverrides: { ...plan.link.materialOverrides } }),
        },
        plan.link.paintOverrides ?? {},
      ),
    )
  }

  // I06 paint: copy mapped slot pixels source→destination into cloned
  // texture records (adjacent slots and detached copies untouched).
  const textureClones = new Map<string, Uint8Array>()
  for (const plan of plans) {
    for (const job of plan.paintJobs) {
      let pixels = textureClones.get(job.destTextureId)
      if (pixels === undefined) {
        const destTexture = current.textures.find((t) => t.id === job.destTextureId)!
        pixels = Uint8Array.from(destTexture.pixels)
        textureClones.set(job.destTextureId, pixels)
      }
      const destTexture = current.textures.find((t) => t.id === job.destTextureId)!
      for (let row = 0; row < job.sourceRect.height; row += 1) {
        const sourceOffset =
          ((job.sourceRect.y + row) * job.sourceTexture.width + job.sourceRect.x) * 4
        const destOffset =
          ((job.destRect.y + row) * destTexture.width + job.destRect.x) * 4
        pixels.set(
          job.sourceTexture.pixels.subarray(
            sourceOffset, sourceOffset + job.sourceRect.width * 4,
          ),
          destOffset,
        )
      }
    }
  }
  if (textureClones.size > 0) {
    current = {
      ...current,
      textures: current.textures.map((texture) => {
        const pixels = textureClones.get(texture.id)
        return pixels === undefined ? texture : { ...texture, pixels }
      }),
    }
  }

  // I08 cleanup: textures owned solely by removed destination parts
  // (and no longer referenced by any surviving face) are dropped so no
  // stale texture owner remains.
  {
    const removedDestPartIds = new Set(plans.flatMap((plan) => plan.removedDestPartIds))
    if (removedDestPartIds.size > 0) {
      const referencedTextureIds = new Set<string>()
      for (const part of current.parts) {
        for (const face of part.mesh.faces) {
          if (face.textureId !== null) referencedTextureIds.add(face.textureId)
        }
      }
      current = {
        ...current,
        textures: current.textures.filter(
          (texture) =>
            !(removedDestPartIds.has(texture.ownerPartId) &&
              !referencedTextureIds.has(texture.id)),
        ),
      }
    }
  }

  const refreshed = {
    ...current,
    instanceLinks: (current.instanceLinks ?? []).map(
      (link) => refreshedLinks.get(link.copyRootId) ?? link,
    ),
  }
  recordTextureChanges(working, refreshed, affected)
  return refreshed
}

/**
 * `set-instance-material-override` (I07): set or clear one per-instance
 * named-material override on a linked copy, resolving it immediately
 * against current source bindings. Persisted by source material id in
 * the link record and re-applied last on refresh.
 */
function applySetInstanceMaterialOverride(
  working: ProjectDocument,
  command: Extract<EditCommand, { type: 'set-instance-material-override' }>,
  index: number,
  affected: MutableAffected,
): ProjectDocument {
  const commandPath = `commands[${index}]`
  const links = working.instanceLinks ?? []
  const linkIndex = links.findIndex(
    (link) =>
      link.copyRootId === command.copyRootId ||
      Object.values(link.nodeIds).includes(command.copyRootId) ||
      Object.values(link.faceIds).includes(command.copyRootId),
  )
  if (linkIndex < 0) {
    fail(
      issue(
        'unknown-instance',
        `${commandPath}.copyRootId`,
        index,
        'copyRootId',
        `no linked instance contains "${command.copyRootId}"`,
      ),
    )
  }
  const link = links[linkIndex]
  const materials = working.materials ?? []
  if (command.replacementMaterialId !== null) {
    if (!materials.some((material) => material.id === command.sourceMaterialId)) {
      fail(
        issue(
          'unknown-material',
          `${commandPath}.sourceMaterialId`,
          index,
          'sourceMaterialId',
          `unknown material "${command.sourceMaterialId}"`,
        ),
      )
    }
    if (!materials.some((material) => material.id === command.replacementMaterialId)) {
      fail(
        issue(
          'unknown-material',
          `${commandPath}.replacementMaterialId`,
          index,
          'replacementMaterialId',
          `unknown material "${command.replacementMaterialId}"`,
        ),
      )
    }
  }

  const nextOverrides: Record<string, string> = { ...(link.materialOverrides ?? {}) }
  if (command.replacementMaterialId === null) {
    delete nextOverrides[command.sourceMaterialId]
  } else {
    nextOverrides[command.sourceMaterialId] = command.replacementMaterialId
  }
  const resolveBinding = (sourceMaterialId: string | null | undefined) =>
    sourceMaterialId == null
      ? null
      : (nextOverrides[sourceMaterialId] ?? sourceMaterialId)

  let current = working
  for (const [sourceFaceId, destFaceId] of Object.entries(link.faceIds)) {
    const sourceLocated = locateFace(working, sourceFaceId)
    const destLocated = locateFace(current, destFaceId)
    if (sourceLocated === null || destLocated === null) continue
    const sourceFace = sourceLocated.face
    const destPartId = current.parts[destLocated.partIndex].id
    const resolved = resolveBinding(sourceFace.materialId)
    current = {
      ...current,
      parts: current.parts.map((part) =>
        part.id === destPartId
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) =>
                  face.id === destFaceId ? { ...face, materialId: resolved } : face,
                ),
              },
            }
          : part,
      ),
    }
    recordAffected(affected, 'face', destFaceId)
  }
  recordAffected(affected, 'group', link.copyRootId)

  const nextLink: InstanceLinkRecord =
    Object.keys(nextOverrides).length === 0
      ? {
          sourceGroupId: link.sourceGroupId,
          copyRootId: link.copyRootId,
          signature: link.signature,
          nodeIds: link.nodeIds,
          faceIds: link.faceIds,
        }
      : { ...link, materialOverrides: nextOverrides }
  return {
    ...current,
    instanceLinks: links.map((candidate, candidateIndex) =>
      candidateIndex === linkIndex ? nextLink : candidate,
    ),
  }
}

/**
 * Same-undo propagation (I07): after a completed edit, refresh linked
 * copies whose source was current before the edit and changed by it.
 * Unchanged sources and pre-stale links are skipped; the refresh core
 * runs directly on plain documents (never via session.apply), so no
 * recursive commits occur. Failures (e.g. topology mismatch) throw
 * EditPlanError and abort the publish, preserving the pre-edit doc.
 */
function propagateLinkedCopies(
  before: ProjectDocument,
  after: ProjectDocument,
  viewState: PartViewState,
): ProjectDocument {
  const links = before.instanceLinks
  if (links === undefined || links.length === 0) return after
  OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.propagationCalls += 1
  if (
    before.parts === after.parts &&
    before.groups === after.groups &&
    before.textures === after.textures &&
    before.instanceLinks === after.instanceLinks
  ) {
    OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.propagationSkippedUnchanged += 1
    return after
  }
  const signatureCache = createSourceSignatureCache('propagation')
  let result = after
  for (const link of links) {
    const beforeSignature = cachedInstanceSourceSignature(
      before,
      link.sourceGroupId,
      signatureCache,
    )
    if (beforeSignature === null || beforeSignature !== link.signature) continue
    const afterSignature = cachedInstanceSourceSignature(
      result,
      link.sourceGroupId,
      signatureCache,
    )
    if (afterSignature === null || afterSignature === beforeSignature) continue
    try {
      result = applyRefreshInstances(
        result,
        { type: 'refresh-instances', copyRootId: link.copyRootId },
        -1,
        viewState,
        newMutableAffected(),
        signatureCache,
      )
      OPEN_LIVE_EDITOR_PERFORMANCE_COUNTERS.propagationRefreshes += 1
    } catch (error) {
      if (error instanceof EditPlanError) {
        throw new EditPlanError({
          ...error.issue,
          path: '$',
          commandIndex: null,
        })
      }
      throw error
    }
  }
  return result
}

function applyPlannedCommand(
  working: ProjectDocument,
  command: EditCommand,
  index: number,
  baseRevision: number,
  viewState: PartViewState,
  affected: MutableAffected,
): ProjectDocument {
  linkedInstanceGuard(working, command, index)
  switch (command.type) {
    case 'add-part':
      return applyAddPart(working, command, index, baseRevision, affected)
    case 'transform-part':
      return applyTransformPart(working, command, index, viewState, affected)
    case 'create-group':
      return applyCreateGroup(working, command, index, affected)
    case 'create-socket':
      return applyCreateSocket(working, command, index, viewState, affected)
    case 'snap-sockets':
      return applySnapSockets(working, command, index, baseRevision, viewState, affected)
    case 'reparent-node':
      return applyReparentNode(working, command, index, viewState, affected)
    case 'transform-group':
      return applyTransformGroup(working, command, index, viewState, affected)
    case 'set-world-transform':
      return applySetWorldTransform(working, command, index, viewState, affected)
    case 'rotate-group':
      return applyRotateGroup(working, command, index, viewState, affected)
    case 'rotate-node':
      return applyRotateNode(working, command, index, viewState, affected)
    case 'align-axis':
      return applyAlignAxis(working, command, index, viewState, affected)
    case 'look-at':
      return applyLookAt(working, command, index, viewState, affected)
    case 'offset-along-axis':
      return applyOffsetAlongAxis(working, command, index, viewState, affected)
    case 'fit-between':
      return applyFitBetween(working, command, index, viewState, affected)
    case 'attach-to-node':
      return applyAttachToNode(working, command, index, viewState, affected)
    case 'place-on-face':
      return applyPlaceOnFace(working, command, index, viewState, affected)
    case 'distribute-along-axis':
      return applyDistributeAlongAxis(working, command, index, viewState, affected)
    case 'rotate-around-point':
      return applyRotateAroundPoint(working, command, index, viewState, affected)
    case 'resize-part':
      return applyResizePart(working, command, index, viewState, affected)
    case 'set-part':
      return applySetPart(working, command, index, viewState, affected)
    case 'bulk-edit-parts':
      return applyBulkEditParts(
        working,
        command,
        index,
        baseRevision,
        viewState,
        affected,
      )
    case 'set-pivot':
      return applySetPivot(working, command, index, viewState, affected)
    case 'delete-part':
      return applyDeletePart(working, command, index, viewState, affected)
    case 'delete-group':
      return applyDeleteGroup(
        working,
        command,
        index,
        baseRevision,
        viewState,
        affected,
      )
    case 'duplicate-part':
      return applyDuplicatePart(working, command, index, affected)
    case 'fill-face':
      return applyFillFace(working, command, index, viewState, affected)
    case 'create-clip':
      return applyCreateClip(working, command, index, affected)
    case 'update-clip':
      return applyUpdateClip(working, command, index, affected)
    case 'delete-clip':
      return applyDeleteClip(working, command, index, affected)
    case 'set-key':
      return applySetKey(working, command, index, affected)
    case 'move-key':
      return applyMoveKey(working, command, index, affected)
    case 'delete-key':
      return applyDeleteKey(working, command, index, affected)
    case 'make-face-paintable':
      return applyMakeFacePaintable(working, command, index, viewState, affected)
    case 'draw-face-shape':
      return applyDrawFaceShape(working, command, index, viewState, affected)
    case 'draw-face-shapes':
      return applyDrawFaceShapes(working, command, index, viewState, affected)
    case 'generate-height-from-paint':
      return applyGenerateHeightFromPaint(
        working,
        command,
        index,
        viewState,
        affected,
      )
    case 'draw-height-shape':
      return applyDrawHeightShape(working, command, index, viewState, affected)
    case 'set-relief-strength':
      return applySetReliefStrength(working, command, index, viewState, affected)
    case 'set-relief-enabled':
      return applySetReliefEnabled(working, command, index, viewState, affected)
    case 'remove-relief':
      return applyRemoveRelief(working, command, index, viewState, affected)
    case 'paint-pattern':
      return applyPaintPattern(working, command, index, viewState, affected)
    case 'industrial-panels':
      return applyIndustrialPanels(working, command, index, viewState, affected)
    case 'set-group-pivot':
      return applySetGroupPivot(working, command, index, viewState, affected)
    case 'capture-shared-rig':
      return applyCaptureSharedRig(working, command, index)
    case 'clear-shared-rig':
      return applyClearSharedRig(working)
    case 'close-loop':
      return applyCloseLoop(working, command, index, affected)
    case 'animate-rotation':
      return applyAnimateRotation(working, command, index, affected)
    case 'animate-orbit':
      return applyAnimateOrbit(working, command, index, affected)
    case 'animate-oscillate':
      return applyAnimateOscillate(working, command, index, affected)
    case 'animate-pulse':
      return applyAnimatePulse(working, command, index, affected)
    case 'set-edge-length':
      return applySetEdgeLength(working, command, index, viewState, affected)
    case 'set-face-shading':
      return applySetFaceShading(working, command, index, viewState, affected)
    case 'cut-face':
      return applyCutFace(working, command, index, viewState, affected)
    case 'bevel-edge':
      return applyBevelEdge(working, command, index, viewState, affected)
    case 'transform-parts':
      return applyTransformParts(working, command, index, viewState, affected)
    case 'group-parts':
      return applyGroupParts(working, command, index, viewState, affected)
    case 'weld-parts':
      return fail(
        issue(
          'weld-async-required',
          `commands[${index}].type`,
          index,
          'type',
          'weld-parts requires the asynchronous desktop execution path',
        ),
      )
    case 'linear-array':
      return applyLinearArray(working, command, index, viewState, affected)
    case 'radial-array':
      return applyRadialArray(working, command, index, viewState, affected)
    case 'radial-group-array':
      return applyRadialGroupArray(working, command, index, viewState, affected)
    case 'mirror-group':
      return applyMirrorGroup(working, command, index, viewState, affected)
    case 'duplicate-group':
      return applyDuplicateGroup(working, command, index, viewState, affected)
    case 'instance-group':
      return applyInstanceGroup(working, command, index, viewState, affected)
    case 'make-unique':
      return applyMakeUnique(working, command, index, affected)
    case 'refresh-instances':
      return applyRefreshInstances(working, command, index, viewState, affected)
    case 'set-instance-material-override':
      return applySetInstanceMaterialOverride(working, command, index, affected)
    case 'set-instance-paint-override':
      return applySetInstancePaintOverride(working, command, index, affected)
    case 'clear-instance-paint-override':
      return applyClearInstancePaintOverride(working, command, index, affected)
    case 'scatter-parts':
      return applyScatterParts(working, command, index, viewState, affected)
    case 'create-arc':
      return applyCreateArc(working, command, index, baseRevision, affected)
    case 'create-shape':
      return applyCreateShape(working, command, index, baseRevision, affected)
    case 'update-annular-recipe':
      return applyUpdateAnnularRecipe(working, command, index, viewState, affected)
    case 'bake-recipe':
      return applyBakeRecipe(working, command, index, viewState, affected)
    case 'update-radial-assembly':
      return applyUpdateRadialAssembly(
        working,
        command,
        index,
        viewState,
        affected,
      )
    case 'create-surface':
      return applyCreateSurface(working, command, index, baseRevision, affected)
    case 'lathe-profile':
      return applyCreateLathe(working, command, index, baseRevision, affected)
    case 'sweep-profile':
      return applyCreateSweep(working, command, index, baseRevision, affected)
    case 'extrude-profile':
      return applyExtrudeProfile(working, command, index, baseRevision, affected)
    case 'wrap-around':
      return applyWrapAround(working, command, index, viewState, affected)
    case 'panelize-quad':
      return applyPanelizeQuad(working, command, index, viewState, affected)
    case 'loft-profile':
      return applyCreateLoft(working, command, index, baseRevision, affected)
    case 'add-mesh':
      return applyAddMesh(working, command, index, baseRevision, affected)
    case 'set-metadata':
      return applySetMetadata(working, command, index, viewState, affected)
    case 'set-asset-profile':
      return applySetAssetProfile(working, command, index, viewState, affected)
    case 'recolor-faces':
      return applyRecolorFaces(working, command, index, viewState, affected)
    case 'paint-gradient':
      return applyPaintGradient(working, command, index, viewState, affected)
    case 'paint-stripes':
      return applyPaintStripes(working, command, index, viewState, affected)
    case 'create-material':
      return applyCreateMaterial(working, command, index, affected)
    case 'save-camera':
      return applySaveCamera(working, command, index, affected)
    case 'set-presentation':
      return applySetPresentation(working, command, index)
    case 'update-material':
      return applyUpdateMaterial(working, command, index, viewState, affected)
    case 'delete-material':
      return applyDeleteMaterial(working, command, index, affected)
    case 'assign-material':
      return applyAssignMaterial(working, command, index, viewState, affected)
    case 'detach-material':
      return applyDetachMaterial(working, command, index, viewState, affected)
    case 'simplify-parts':
      return applySimplifyParts(working, command, index, baseRevision, viewState, affected)
    case 'pack-parts':
      return applyPackParts(working, command, index, baseRevision, viewState, affected)
    case 'set-primitive-segments':
      return applySetPrimitiveSegments(working, command, index, baseRevision, viewState, affected)
    case 'move-vertices':
      return applyMoveVertices(working, command, index, viewState, affected)
    case 'randomize-vertices':
      return applyRandomizeVertices(working, command, index, viewState, affected)
    case 'taper-part':
      return applyTaperPart(working, command, index, viewState, affected)
    case 'bend-part':
      return applyBendPart(working, command, index, viewState, affected)
    case 'twist-part':
      return applyTwistPart(working, command, index, viewState, affected)
    case 'shear-part':
      return applyShearPart(working, command, index, viewState, affected)
    case 'smooth-part':
      return applySmoothPart(working, command, index, viewState, affected)
    case 'displace-part':
      return applyDisplacePart(working, command, index, viewState, affected)
    case 'subdivide-part':
      return applySubdividePart(working, command, index, viewState, affected)
    case 'shell-part':
      return applyShellPart(working, command, index, viewState, affected)
    case 'conform-part':
      return applyConformPart(working, command, index, viewState, affected)
    case 'bridge-loops':
      return applyBridgeLoops(working, command, index, viewState, affected)
    case 'connect-points':
      return applyConnectPoints(working, command, index, baseRevision, viewState, affected)
    case 'distribute-details':
      return applyDistributeDetails(working, command, index, viewState, affected)
    case 'detail-preset':
      return applyDetailPreset(working, command, index, viewState, affected)
    case 'pull-face':
      return applyPullFace(working, command, index, viewState, affected)
    case 'inset-face':
      return applyInsetFace(working, command, index, viewState, affected)
    case 'align-parts':
      return applyAlignParts(working, command, index, viewState, affected)
    case 'set-dimensions':
      return applySetDimensions(working, command, index, viewState, affected)
    case 'create-paint-sheet':
      return applyCreatePaintSheet(working, command, index, viewState, affected)
    case 'allocate-face-region':
      return applyAllocateFaceRegion(working, command, index, viewState, affected)
    case 'project-uv':
      return applyProjectUv(working, command, index, viewState, affected)
    case 'transform-uv':
      return applyTransformUv(working, command, index, viewState, affected)
    case 'set-sheet-layout':
      return applySetSheetLayout(working, command, index, affected)
  }
}

/**
 * Add one planned command's gross generated totals (new part, face and
 * vertex ids) to the batch expansion ledger and recheck the shared
 * batch caps. Expansion commands preflight before creating anything;
 * this post-command accounting is the backstop that makes ordinary
 * commands (add-part, duplicate-part, modeling and Weld output) count
 * toward the same batch budget. A breach throws and the whole planned
 * candidate is discarded, so nothing is published.
 */
function accountGeneratedExpansion(
  before: ProjectDocument,
  after: ProjectDocument,
  command: EditCommand,
  index: number,
  affected: MutableAffected,
): void {
  if (before === after) {
    return
  }
  const beforePartIds = new Set(before.parts.map((part) => part.id))
  const beforeFaceIds = new Set<string>()
  const beforeVertexIds = new Set<string>()
  for (const part of before.parts) {
    for (const face of part.mesh.faces) {
      beforeFaceIds.add(face.id)
    }
    for (const vertex of part.mesh.vertices) {
      beforeVertexIds.add(vertex.id)
    }
  }
  let generatedParts = 0
  let generatedFaces = 0
  let generatedVertices = 0
  for (const part of after.parts) {
    if (!beforePartIds.has(part.id)) {
      generatedParts += 1
    }
    for (const face of part.mesh.faces) {
      if (!beforeFaceIds.has(face.id)) {
        generatedFaces += 1
      }
    }
    for (const vertex of part.mesh.vertices) {
      if (!beforeVertexIds.has(vertex.id)) {
        generatedVertices += 1
      }
    }
  }
  affected.expansion.generatedParts += generatedParts
  affected.expansion.generatedFaces += generatedFaces
  affected.expansion.generatedVertices += generatedVertices

  const totals = affected.expansion
  const work =
    totals.generatedParts + totals.generatedFaces + totals.generatedVertices
  const exceeded =
    totals.generatedParts > MAX_GENERATED_PARTS_PER_BATCH
      ? `batch generated ${totals.generatedParts} parts, exceeding the cap of ${MAX_GENERATED_PARTS_PER_BATCH}`
      : totals.generatedFaces > MAX_GENERATED_FACES_PER_BATCH
        ? `batch generated ${totals.generatedFaces} faces, exceeding the cap of ${MAX_GENERATED_FACES_PER_BATCH}`
        : work > MAX_EXPANSION_WORK_PER_BATCH
          ? `batch generated ${work} work units (parts+faces+vertices), exceeding the cap of ${MAX_EXPANSION_WORK_PER_BATCH}`
          : null
  if (exceeded !== null) {
    const field =
      command.type === 'linear-array' ||
      command.type === 'radial-array' ||
      command.type === 'radial-group-array' ||
      command.type === 'scatter-parts'
        ? 'count'
        : command.type === 'create-arc'
          ? 'arcSegments'
          : command.type === 'create-surface'
            ? 'uSegments'
            : command.type === 'create-shape'
            ? command.shape === 'rounded-box'
              ? 'cornerSteps'
              : command.shape === 'corner-wedge'
                ? 'cornerHeights'
                : 'segments'
          : command.type === 'lathe-profile'
            ? 'segments'
            : command.type === 'sweep-profile'
              ? 'path'
              : command.type === 'extrude-profile'
                ? 'offset'
                : command.type === 'wrap-around'
                  ? 'idPrefix'
              : command.type === 'loft-profile'
                ? 'stations'
                : command.type === 'subdivide-part'
                  ? 'segments'
                : command.type === 'shell-part'
                  ? 'thickness'
                : command.type === 'bridge-loops'
                  ? 'loopA'
                : command.type === 'add-mesh'
                  ? 'faces'
                : command.type === 'detail-preset'
                  ? 'density'
          : command.type === 'mirror-group' || command.type === 'duplicate-group'
            ? 'groupId'
            : 'type'
    fail(
      issue(
        'expansion-budget-exceeded',
        `commands[${index}].${field}`,
        index,
        field,
        exceeded,
      ),
    )
  }
}

function newMutableAffected(): MutableAffected {
  return {
    partIds: new Set<string>(),
    faceIds: new Set<string>(),
    groupIds: new Set<string>(),
    clipIds: new Set<string>(),
    textureIds: new Set<string>(),
    materialIds: new Set<string>(),
    cameraIds: new Set<string>(),
    vertexIds: new Set<string>(),
    sharedRigChanged: false,
    expansion: { generatedParts: 0, generatedFaces: 0, generatedVertices: 0 },
    modifierWork: 0,
  }
}

function finishPlannedBatch(
  document: ProjectDocument,
  working: ProjectDocument,
  affected: MutableAffected,
  authorizedUnlockTextureIds: ReadonlySet<string> = new Set(),
  layoutCommandIndex = 0,
  layoutCommandPath = `commands[${layoutCommandIndex}]`,
): PlannedBatch {
  // Locked paint-layout guard (shared with the GUI session guard): any
  // geometry/UV/dimension/topology change to a texture locked in the
  // original document rejects the whole batch. Textures targeted by a
  // set-sheet-layout command in this batch are exempt only through the
  // op-enforced pure-unlock rule (regions equal, lock cleared, digest
  // unchanged) — bundling an unlock with edits to the same texture
  // still trips the digest check.
  const violations = findLayoutViolations(
    document,
    working,
    authorizedUnlockTextureIds,
  )
  if (violations.length > 0) {
    const first = violations[0]
    fail(
      issue(
        'layout-locked',
        `${layoutCommandPath}.textureId`,
        layoutCommandIndex,
        'textureId',
        first.reason,
      ),
    )
  }
  // The declaration flag is a net before/after comparison: a capture
  // undone by a later clear in the same batch, or a live edit that only
  // makes the stored declaration stale, leaves it identical.
  affected.sharedRigChanged = sharedRigChangedBetween(document, working)
  return {
    document: working,
    affected: {
      partIds: [...affected.partIds],
      faceIds: [...affected.faceIds],
      groupIds: [...affected.groupIds],
      clipIds: [...affected.clipIds],
      textureIds: [...affected.textureIds],
      materialIds: [...affected.materialIds],
      cameraIds: [...affected.cameraIds],
      vertexIds: [...affected.vertexIds],
      sharedRigChanged: affected.sharedRigChanged,
    },
    expansion: { ...affected.expansion },
    modifierWork: affected.modifierWork,
  }
}

/**
 * Re-label a planner failure with the command's envelope path. Legacy batches
 * keep `commands[i]`; transaction chunks keep `chunks[c].commands[j]` while
 * `commandIndex` stays the global index used for generated ids.
 */
function addressEditPlanError(
  error: unknown,
  entry: AddressedEditBatchCommand,
): never {
  if (error instanceof EditPlanError) {
    const legacyPrefix = `commands[${entry.index}]`
    if (entry.path !== legacyPrefix) {
      const suffix = error.issue.path.startsWith(legacyPrefix)
        ? error.issue.path.slice(legacyPrefix.length)
        : null
      if (suffix !== null) {
        throw new EditPlanError({
          ...error.issue,
          path: `${entry.path}${suffix}`,
          commandIndex: entry.index,
        })
      }
    }
  }
  throw error
}

/**
 * Plan an addressed command list on one detached working document. Addresses
 * come from a legacy batch or a transaction chunk list, so generated ids use
 * the global index while issue paths keep their envelope location.
 */
function planAddressedBatch(
  document: ProjectDocument,
  addressed: readonly AddressedEditBatchCommand[],
  baseRevision: number,
  viewState: PartViewState,
): PlannedBatch {
  const affected = newMutableAffected()
  let working = document
  for (const entry of addressed) {
    const before = working
    try {
      working = applyPlannedCommand(
        working,
        entry.command,
        entry.index,
        baseRevision,
        viewState,
        affected,
      )
      accountGeneratedExpansion(
        before,
        working,
        entry.command,
        entry.index,
        affected,
      )
    } catch (error) {
      throw addressEditPlanError(error, entry)
    }
  }
  const layout = addressed.find(
    (entry) => entry.command.type === 'set-sheet-layout',
  )
  const authorizedUnlockTextureIds = new Set(
    addressed.flatMap((entry) =>
      entry.command.type === 'set-sheet-layout'
        ? [entry.command.textureId]
        : [],
    ),
  )
  return finishPlannedBatch(
    document,
    working,
    affected,
    authorizedUnlockTextureIds,
    layout?.index ?? 0,
    layout?.path ?? addressed[0]?.path ?? `commands[0]`,
  )
}

/** Plan the entire resulting document without touching the session. */
function planBatch(
  document: ProjectDocument,
  commands: readonly EditCommand[],
  baseRevision: number,
  viewState: PartViewState,
): PlannedBatch {
  return planAddressedBatch(
    document,
    addressEditBatchCommands(commands),
    baseRevision,
    viewState,
  )
}

/**
 * Asynchronous planning: synchronous commands plan exactly as in
 * {@link planBatch}; a Weld command awaits the shared cancellable candidate
 * preparation against the current candidate and planning continues in order,
 * so later commands may reference the welded destination id.
 */
async function planBatchAsync(
  document: ProjectDocument,
  commands: readonly EditCommand[],
  baseRevision: number,
  viewState: PartViewState,
  execution: WeldExecutionBinding,
  weldOptions: LiveEditorWeldOptions | undefined,
  gateRecords: WeldGateRecord[],
): Promise<PlannedBatch> {
  const affected = newMutableAffected()
  let working = document
  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index]
    const before = working
    if (command.type === 'weld-parts') {
      working = await applyWeldParts(
        working,
        command,
        index,
        viewState,
        affected,
        execution,
        weldOptions,
        gateRecords,
      )
    } else {
      working = applyPlannedCommand(
        working,
        command,
        index,
        baseRevision,
        viewState,
        affected,
      )
    }
    accountGeneratedExpansion(before, working, command, index, affected)
  }
  return finishPlannedBatch(
    document,
    working,
    affected,
    new Set(
      commands
        .filter((command) => command.type === 'set-sheet-layout')
        .map((command) => command.textureId),
    ),
    Math.max(
      0,
      commands.findIndex((command) => command.type === 'set-sheet-layout'),
    ),
  )
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

/** Synchronous SHA-256 hex digest (preview digests must verify in the sync execute path). */
export function sha256HexDigest(message: string): string {
  const bytes = new TextEncoder().encode(message)
  const bitLength = bytes.length * 8
  const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000))
  view.setUint32(paddedLength - 4, bitLength >>> 0)
  const rotr = (value: number, shift: number) =>
    (value >>> shift) | (value << (32 - shift))
  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]
  const w = new Array<number>(64).fill(0)
  for (let chunk = 0; chunk < paddedLength; chunk += 64) {
    for (let index = 0; index < 16; index += 1) {
      w[index] = view.getUint32(chunk + index * 4)
    }
    for (let index = 16; index < 64; index += 1) {
      const s0 = rotr(w[index - 15], 7) ^ rotr(w[index - 15], 18) ^ (w[index - 15] >>> 3)
      const s1 = rotr(w[index - 2], 17) ^ rotr(w[index - 2], 19) ^ (w[index - 2] >>> 10)
      w[index] = (w[index - 16] + s0 + w[index - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = hash
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + SHA256_K[index] + w[index]) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    hash[0] = (hash[0] + a) >>> 0
    hash[1] = (hash[1] + b) >>> 0
    hash[2] = (hash[2] + c) >>> 0
    hash[3] = (hash[3] + d) >>> 0
    hash[4] = (hash[4] + e) >>> 0
    hash[5] = (hash[5] + f) >>> 0
    hash[6] = (hash[6] + g) >>> 0
    hash[7] = (hash[7] + h) >>> 0
  }
  return hash.map((value) => value.toString(16).padStart(8, '0')).join('')
}

/** Sorted-key JSON serialization for preview digests (V08 normalization). */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * Preview digest (V08): SHA-256 over generation, base revision and the
 * ordered validated commands (label/result verbosity excluded), per the
 * design's canonical sorted-key serialization.
 */
function previewDigestFor(
  generation: number,
  revision: number,
  commands: readonly unknown[],
): string {
  return sha256HexDigest(canonicalJson({ generation, revision, commands }))
}

type PreviewOutcome =
  | { readonly ok: true; readonly document: ProjectDocument; readonly digest: string }
  | { readonly ok: false; readonly failure: SceneRenderFailure }

/**
 * Previewable command types (V06 transforms, extended by V07, G05, D01,
 * S01):
 * pure synchronous add, paint and key operations only, plus `add-mesh`
 * (G05), the profile creators `create-arc`, `lathe-profile`,
 * `extrude-profile`, `sweep-profile` and `loft-profile` (D01),
 * `create-shape` (audited at D03) and `create-surface` (S01). The
 * canonical planner is copy-on-write for these families
 * (paint slices texture pixels, clip/key writes clone clips, adds append
 * fresh parts, and `add-mesh` appends one freshly built part — its
 * material/texture references resolve on the working document and no
 * texture or material is allocated). D01 audit: each profile creator
 * only counts its geometry (expansion preflight before creation) and
 * builds one fresh solid part through the pure synchronous primitive
 * builders — no textures, materials, clips, session state or external
 * calls — resolving its parent and caller-chosen partId on the working
 * document, so planning on the committed
 * document can never leak pixels, keys or ids into the session — a later
 * failing command discards the whole working copy. S01 audit:
 * `create-surface` likewise only counts worst-case geometry, pre-samples
 * it purely for cell validation, and builds one fresh part on the working
 * copy. S02/S03 audit: the parametric and outline `loft-profile` variants likewise only
 * counts worst-case geometry (worst-case cell splits), pre-samples it
 * purely for dimension/cell validation, and builds one fresh part on the
 * working copy; the legacy explicit loft path is unchanged. M01 audit:
 * `taper-part` (both forms) plans through the same copy-on-write
 * position pass — the legacy branch maps fresh vertex objects, the
 * profile branch plans via the pure `planProfileTaper` helper — with
 * lock, collapse and finite checks, so a preview can never leak
 * positions into the session. S05 audit: `twist-part` likewise plans
 * through the pure copy-on-write `planTwist` pass (shared M01 falloff
 * and bounds helpers) with lock, collapse and finite checks, so a
 * preview can never leak positions into the session. M03 audit:
 * `shear-part` likewise plans through the pure copy-on-write
 * `planShear` pass (shared M01 falloff and bounds helpers) with lock,
 * collapse and finite checks, so a preview can never leak positions
 * into the session. M04 audit: `smooth-part` likewise plans through
 * the pure copy-on-write `planSmooth` pass — indexed adjacency,
 * boundary pins, cumulative modifier-work preflight, collapse and
 * finite checks all run on the working copy, so a preview can never
 * leak relaxed positions into the session. M05 audit:
 * `displace-part` likewise plans through the pure copy-on-write
 * `planDisplace` pass — averaged original-geometry normals, seeded
 * draws in stored order, ambiguity and collapse gates all run on
 * the working copy, so a preview can never leak displaced positions
 * into the session. M02 audit:
 * `subdivide-part` likewise plans through the pure `planSubdivision`
 * pass — eligibility, full replacement recount and ledger preflight
 * run on the working copy, inserted vertices/strips are built only
 * there — so a preview can never leak topology into the session. M06 audit:
 * `shell-part` likewise plans through the pure `planShell` pass —
 * eligibility over indexed boundary cycles, full replacement recount,
 * ledger preflight, closed-incidence and positive-volume rechecks all
 * run on the working copy, inner surface and rim bridges are built
 * only there — so a preview can never leak topology into the session. M07 audit:
 * `conform-part` likewise plans through the pure staged `planConform`
 * pass — relative world transforms, cumulative work preflight and
 * no-hit staging all run on the working copy, only moved source
 * vertex objects are rebuilt there, and the target part record is
 * never touched — so a preview can never leak conformed positions
 * into the session. M08 audit:
 * `bridge-loops` likewise plans through the pure `planBridgeLoops`
 * pass — loop eligibility, replacement recount and ledger preflight
 * run on the working copy, solid bridge strips are built only there —
 * so a preview can never leak topology into the session. S06 audit:
 * `bend-part` likewise plans through the existing copy-on-write
 * `applyBendPart` pass — lock check, current radius / strictly-positive
 * inner-radius and zero-span checks, finite and Newell collapse checks
 * all run on the working copy, only moved vertex objects are rebuilt
 * there, and topology, UVs, paint and materials are untouched — so a
 * preview can never leak bent positions into the session, and the
 * segmented arc previewed is exactly the arc apply commits. S07 audit: the
 * paired `native-hull-conduit` batch (parametric `loft-profile` hull,
 * spline `sweep-profile` conduit, then `twist-part` on the conduit by its
 * stable id within the same batch) needs no new preview registration —
 * all three command types above are already audited copy-on-write paths,
 * so the whole compact batch previews through the canonical planner and
 * its digest commits exactly the forms that were drawn. D09 audit: the
 * published `gallery-*` modeling examples (one `create-shape` per variant
 * plus the `create-arc` torus) likewise need no new preview registration —
 * `create-shape` and `create-arc` are already audited copy-on-write paths
 * above (arithmetic count preflight before allocation, builders run only
 * on the working copy), so each gallery batch — and the concatenated
 * eleven-command gallery — previews through the canonical planner and its
 * digest commits exactly the forms that were drawn. The preview digest
 * semantics are unchanged: SHA-256 over generation, base revision and
 * the ordered commands, verified on apply only when supplied.
 * Everything else (deletes, other geometry generation, materials,
 * settings, external/worker operations such as weld-parts) rejects by
 * index.
 */
const PREVIEW_COMMAND_TYPES: ReadonlySet<string> = new Set([
  'transform-part',
  'transform-group',
  'add-part',
  'create-group',
  'add-mesh',
  'create-arc',
  'create-shape',
  'create-surface',
  'lathe-profile',
  'extrude-profile',
  'sweep-profile',
  'loft-profile',
  'taper-part',
  'bend-part',
  'twist-part',
  'shear-part',
  'smooth-part',
  'displace-part',
  'subdivide-part',
  'shell-part',
  'conform-part',
  'bridge-loops',
  'fill-face',
  'draw-face-shape',
  'draw-face-shapes',
  'draw-height-shape',
  'generate-height-from-paint',
  'set-relief-strength',
  'set-relief-enabled',
  'remove-relief',
  'paint-pattern',
  'industrial-panels',
  'connect-points',
  'detail-preset',
  'make-face-paintable',
  'allocate-face-region',
  'recolor-faces',
  'paint-gradient',
  'paint-stripes',
  'create-clip',
  'update-clip',
  'set-key',
  'move-key',
  'delete-key',
  'animate-rotation',
  'animate-orbit',
  'animate-oscillate',
  'animate-pulse',
])

/**
 * Evaluate a render preview batch (V06, extended by V07 and G05) on a discarded
 * working copy: a normal edit envelope pinned to the render revision,
 * restricted to `PREVIEW_COMMAND_TYPES`, planned through the canonical
 * `planBatch` path without touching the session. Unsupported commands
 * reject by index; planner failures report their issue path.
 */
function previewRenderDocument(
  document: ProjectDocument,
  revision: number,
  previewBatch: unknown,
  viewState: PartViewState,
  isEditing: boolean,
  generation: number,
): PreviewOutcome {
  const fail = (code: SceneRenderFailure['code'], message: string): PreviewOutcome => ({
    ok: false,
    failure: { ok: false, code, message },
  })
  const schemaIssues = validateEditBatch(previewBatch)
  if (schemaIssues.length > 0) {
    return fail(
      'invalid-arguments',
      `${schemaIssues[0].path}: ${schemaIssues[0].message}`,
    )
  }
  const batch = previewBatch as EditBatchRequest
  if (batch.baseRevision !== revision) {
    return fail(
      'stale-revision',
      'previewBatch.baseRevision is stale; inspect the scene and retry with the current revision.',
    )
  }
  if (isEditing) {
    return fail(
      'invalid-arguments',
      'previewBatch cannot run while the editor is busy with an active transaction.',
    )
  }
  for (let index = 0; index < batch.commands.length; index += 1) {
    const type = batch.commands[index].type
    if (!PREVIEW_COMMAND_TYPES.has(type)) {
      return fail(
        'invalid-arguments',
        `commands[${index}].type: unsupported preview command "${type}" (previewBatch supports transform, add, add-mesh, create-arc, create-shape, create-surface, lathe-profile, extrude-profile, sweep-profile, loft-profile, taper-part, bend-part, twist-part, shear-part, smooth-part, displace-part, subdivide-part, shell-part, conform-part, bridge-loops, connect-points, detail-preset, paint and key commands only)`,
      )
    }
  }
  try {
    const planned = planBatch(document, batch.commands, batch.baseRevision, viewState)
    return {
      ok: true,
      document: planned.document,
      digest: previewDigestFor(generation, batch.baseRevision, batch.commands),
    }
  } catch (error) {
    if (error instanceof EditPlanError) {
      return fail(
        'invalid-arguments',
        `${error.issue.path}: ${error.issue.message}`,
      )
    }
    return fail(
      'invalid-arguments',
      error instanceof Error ? error.message : 'previewBatch failed to plan.',
    )
  }
}

/** Whether this batch uses any command family added by the epic. */
function usesNewCommand(commands: readonly EditCommand[]): boolean {
  return commands.some((command) => NEW_COMMAND_TYPES.has(command.type))
}

/**
 * Create a live editor API bound to one session.
 *
 * `inspect` reports the current revision and selection. `execute` rejects a
 * stale revision or a busy session before planning, and commits a valid batch
 * exactly once through `session.apply`, so it forms one undo step.
 */
/** Monotonic per-process API instance counter for journal generation tokens. */
let nextLiveEditorApiInstanceId = 0

export function createLiveEditorApi(
  options: LiveEditorApiOptions,
): LiveEditorApi {
  const { session, getSelection, getPartViewState } = options

  // I07 propagation: batch commits (session.apply inside execute) and
  // UI commits share this publish-boundary hook.
  session.setBeforePublishHook?.((current, next) =>
    propagateLinkedCopies(
      current,
      next,
      getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
    ),
  )

  // Camera saved by frameNodes for restoreView (desktop-local view action).
  let savedCameraState: ViewportCameraState | null = null

  // One MCP save in flight per API instance. A concurrent saveProject
  // reports `busy` immediately instead of queueing behind the write.
  let saveInFlight = false

  // Shared normal-bake registry (8ya.2): lazily created once per API
  // instance so the desktop Bake panel and MCP bake_surface_normals
  // drive the same jobs/candidates/commit path. The registry subscribes
  // to the session to invalidate candidates on edit/replacement.
  let bakeRegistry: NormalBakeJobRegistry | null = null
  const getBakeRegistry = (): NormalBakeJobRegistry => {
    if (bakeRegistry === null) {
      bakeRegistry = new NormalBakeJobRegistry({
        session,
        getProjectGeneration: options.getProjectGeneration,
        getViewState: () => getPartViewState?.(),
        runBake: options.bake?.runBake,
        workerFactory: options.bake?.workerFactory,
        timeoutMs: options.bake?.timeoutMs,
        limits: options.bake?.limits,
      })
    }
    return bakeRegistry
  }

  // One MCP picker request at a time, shared by open_project,
  // import_model and insert_component: pending while the host picker
  // is up, then terminal until that outcome is delivered to a poll
  // exactly once. A poll by requestId via any tool delivers the slot's
  // outcome.
  type PickerKind = 'open' | 'import' | 'component' | 'normal-map'
  type PickerRequestState = {
    kind: PickerKind
    requestId: string
    pinGeneration: string
    pinDocument: ProjectDocument
    status: 'pending' | 'terminal'
    terminal?:
      | OpenProjectResult
      | ImportModelResult
      | InsertComponentResult
      | AssignNormalMapResult
  }
  let pickerState: PickerRequestState | null = null
  let pickerCounter = 0
  let importCounter = 0
  let insertCounter = 0

  // One oversized-export delivery at a time. The native save picker can stay
  // open past the scene request deadline, so the start call returns `pending`
  // and the outcome is retained until a `{baseRevision, requestId}` poll
  // consumes it exactly once (a duplicate poll is invalid-arguments).
  type ExportDeliveryState = {
    requestId: string
    pinGeneration: string
    revision: number
    filename: string
    mediaType: typeof SCENE_EXPORT_MEDIA_TYPE
    byteLength: number
    status: 'pending' | 'terminal'
    terminal?: SceneExportDeliveryResult
  }
  let exportDeliveryState: ExportDeliveryState | null = null
  let exportDeliveryCounter = 0

  /** Active native picker owner across the shared file-open slot and export. */
  const activePickerOwner = ():
    | {
        kind: 'open' | 'import' | 'component' | 'normal-map' | 'export'
        requestId: string
      }
    | null => {
    if (pickerState !== null) {
      return { kind: pickerState.kind, requestId: pickerState.requestId }
    }
    if (exportDeliveryState !== null) {
      return { kind: 'export', requestId: exportDeliveryState.requestId }
    }
    return null
  }

  // Bounded import warnings: at most 8 entries of at most 200 chars,
  // with the exact total reported alongside.
  const MAX_IMPORT_WARNINGS = 8
  const MAX_WARNING_CHARS = 200

  /** Strip any directory portion from path-like tokens in importer text. */
  const sanitizeImportText = (text: string): string =>
    text
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(
        /(?:[A-Za-z]:)?(?:[^\s:'"\\/\]]*[/\\])+([^\s:'"\\/\]]+)/g,
        '$1',
      )
      .trim()

  const importBasename = (name: string): string => {
    const trimmed = name.trim().split(/[\\/]/).filter((part) => part.length > 0)
    return trimmed.length > 0 ? trimmed[trimmed.length - 1] : name.trim()
  }

  const boundImportWarnings = (
    warnings: readonly { message: string }[],
  ): { warnings: string[]; totalWarnings: number } => ({
    warnings: warnings
      .slice(0, MAX_IMPORT_WARNINGS)
      .map((warning) => sanitizeImportText(warning.message).slice(0, MAX_WARNING_CHARS)),
    totalWarnings: warnings.length,
  })

  // --- Changes journal -----------------------------------------------------
  // Bounded per-instance journal of committed document steps, fed by the
  // session subscription rather than by execute/executeAsync alone, so UI
  // edits, Undo, Redo and project replacement all land in the same chain as
  // agent batches. The listener fires for previews too, but only committed
  // steps advance `session.revision`, so recording is deduped on
  // (generation inputs, revision, document id): a preview or a no-op batch
  // (no revision bump, no emission) records nothing. Identity is keyed on
  // the generation token — API instance, session generation, host project
  // generation, replacement count and document id — never on revision
  // alone, so a replaced project or a fresh session reusing a revision
  // number cannot alias a cached delta. A discontinuity clears the journal
  // and moves the horizon to the new revision; recording never throws into
  // a commit (failures invalidate the journal instead).
  const instanceId = (nextLiveEditorApiInstanceId += 1)
  const sessionGenerationOf = (): number => {
    const generation = (session as { generation?: unknown }).generation
    return typeof generation === 'number' &&
      Number.isSafeInteger(generation) &&
      generation >= 0
      ? generation
      : 0
  }
  const hostGenerationOf = (): number | undefined => {
    try {
      return options.getProjectGeneration?.()
    } catch {
      return undefined
    }
  }
  const generationTokenFor = (
    documentId: string,
    sessionGeneration: number,
    hostGeneration: number | undefined,
    replacementCount: number,
  ): string =>
    `${documentId}#${instanceId}.${sessionGeneration}.${hostGeneration ?? 'session'}.${replacementCount}`

  interface ChangeJournalState {
    entries: ChangeJournalEntry[]
    bytes: number
    /** Earliest reachable sinceRevision; older deltas resync. */
    horizonRevision: number
    lastRevision: number
    lastDocument: ProjectDocument
    lastSessionGeneration: number
    lastHostGeneration: number | undefined
    replacementCount: number
  }

  const journal: ChangeJournalState = {
    entries: [],
    bytes: 0,
    horizonRevision: session.revision,
    lastRevision: session.revision,
    lastDocument: session.committedDocument,
    lastSessionGeneration: sessionGenerationOf(),
    lastHostGeneration: hostGenerationOf(),
    replacementCount: 0,
  }

  const resetJournalAt = (revision: number, document: ProjectDocument): void => {
    journal.entries = []
    journal.bytes = 0
    journal.horizonRevision = revision
    journal.lastRevision = revision
    journal.lastDocument = document
    journal.lastSessionGeneration = sessionGenerationOf()
    journal.lastHostGeneration = hostGenerationOf()
  }

  const recordCommittedChange = (): void => {
    try {
      const revision = session.revision
      const document = session.committedDocument
      const sessionGeneration = sessionGenerationOf()
      const hostGeneration = hostGenerationOf()
      if (
        revision === journal.lastRevision &&
        sessionGeneration === journal.lastSessionGeneration &&
        hostGeneration === journal.lastHostGeneration &&
        document.id === journal.lastDocument.id
      ) {
        return
      }
      const discontinuity =
        sessionGeneration !== journal.lastSessionGeneration ||
        hostGeneration !== journal.lastHostGeneration ||
        document.id !== journal.lastDocument.id ||
        revision < journal.lastRevision
      if (discontinuity) {
        journal.replacementCount += 1
        resetJournalAt(revision, document)
        return
      }
      const entry = buildChangeEntry(
        journal.lastDocument,
        document,
        journal.lastRevision,
        revision,
      )
      if (entry.bytes > MAX_CHANGE_ENTRY_BYTES) {
        // Scope invalidation: this step cannot be expressed within bounds,
        // so all retained history is dropped rather than truncated.
        resetJournalAt(revision, document)
        return
      }
      journal.entries.push(entry)
      journal.bytes += entry.bytes
      while (
        journal.entries.length > MAX_CHANGE_JOURNAL_ENTRIES ||
        journal.bytes > MAX_CHANGE_JOURNAL_BYTES
      ) {
        journal.bytes -= journal.entries.shift()!.bytes
      }
      journal.horizonRevision =
        journal.entries[0]?.fromRevision ?? revision
      journal.lastRevision = revision
      journal.lastDocument = document
      journal.lastSessionGeneration = sessionGeneration
      journal.lastHostGeneration = hostGeneration
    } catch {
      try {
        journal.replacementCount += 1
        resetJournalAt(session.revision, session.committedDocument)
      } catch {
        // Secondary failure: leave the journal marked reset below.
        journal.entries = []
        journal.bytes = 0
      }
    }
  }

  if (typeof session.subscribe === 'function') {
    session.subscribe(() => {
      recordCommittedChange()
    })
  }

  /** Parse exactly `{baseRevision}` (safe non-negative integer), else null. */
  const parsePinnedBaseRevision = (value: unknown): number | null => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return null
    }
    const keys = Object.keys(value)
    if (keys.length !== 1 || keys[0] !== 'baseRevision') {
      return null
    }
    const baseRevision = (value as { baseRevision: unknown }).baseRevision
    return typeof baseRevision === 'number' &&
      Number.isSafeInteger(baseRevision) &&
      baseRevision >= 0
      ? baseRevision
      : null
  }

  const currentGenerationToken = (document: ProjectDocument): string =>
    generationTokenFor(
      document.id,
      sessionGenerationOf(),
      hostGenerationOf(),
      journal.replacementCount,
    )

  const checkpointCapacityState = (): CheckpointCapacity => ({
    used: session.checkpointCount,
    max: session.checkpointCapacity,
  })

  const parseCheckpointRecordRequest = (
    value: unknown,
    keys: readonly string[],
  ): Record<string, unknown> | null => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return null
    }
    const record = value as Record<string, unknown>
    const actual = Object.keys(record).sort()
    const expected = [...keys].sort()
    if (actual.length !== expected.length) {
      return null
    }
    for (let index = 0; index < expected.length; index += 1) {
      if (actual[index] !== expected[index]) {
        return null
      }
    }
    return record
  }

  const checkpointFailure = (
    code: CheckpointFailureCode,
    message: string,
  ): CheckpointOperationResult => ({
    ok: false,
    code,
    message,
    revision: session.revision,
    generation: currentGenerationToken(session.committedDocument),
    capacity: checkpointCapacityState(),
  })

  const checkpointSuccess = (
    checkpoint: SessionCheckpoint,
    applied?: boolean,
  ): CheckpointOperationResult => ({
    ok: true,
    revision: session.revision,
    generation: currentGenerationToken(session.committedDocument),
    checkpoint,
    capacity: checkpointCapacityState(),
    ...(applied === undefined ? {} : { applied }),
  })

  const checkpointErrorResult = (
    error: unknown,
  ): CheckpointOperationResult => {
    if (error instanceof SessionCheckpointError) {
      switch (error.code) {
        case 'invalid-name':
        case 'duplicate-name':
        case 'capacity':
        case 'busy':
        case 'stale-revision':
        case 'stale-checkpoint':
        case 'unknown-checkpoint':
          return checkpointFailure(error.code, error.message)
      }
    }
    return checkpointFailure(
      'restore-failed',
      'The checkpoint edit was rejected and nothing was restored.',
    )
  }

  const readSaveBaseline = (): SaveBaselineState | null => {
    try {
      return options.getSaveBaseline?.() ?? null
    } catch {
      return null
    }
  }

  const bytesToBase64 = (bytes: Uint8Array): string => {
    let binary = ''
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
    }
    return btoa(binary)
  }

  const zeroChangesTotals = (): ChangesInspectionTotals => ({
    createdPartCount: 0,
    modifiedPartCount: 0,
    removedPartCount: 0,
    createdGroupCount: 0,
    modifiedGroupCount: 0,
    removedGroupCount: 0,
    createdClipCount: 0,
    modifiedClipCount: 0,
    removedClipCount: 0,
    createdFaceCount: 0,
    modifiedFaceCount: 0,
    removedFaceCount: 0,
    createdTextureCount: 0,
    modifiedTextureCount: 0,
    removedTextureCount: 0,
    paintChangeCount: 0,
    keyChangeCount: 0,
  })

  const emptyChangeLists = (): Record<ChangeIdListKey, string[]> => ({
    createdPartIds: [],
    modifiedPartIds: [],
    removedPartIds: [],
    createdGroupIds: [],
    modifiedGroupIds: [],
    removedGroupIds: [],
    createdClipIds: [],
    modifiedClipIds: [],
    removedClipIds: [],
    createdFaceIds: [],
    modifiedFaceIds: [],
    removedFaceIds: [],
    createdTextureIds: [],
    modifiedTextureIds: [],
    removedTextureIds: [],
  })

  /**
   * Changes page pinned to the captured committed revision. Resync causes
   * are results (see {@link ChangesInspectionResult}); a stale cursor whose
   * window is still retained throws `stale-revision`, and an out-of-range
   * offset throws `invalid-arguments`, matching the other paged queries.
   * Read-only: never mutates the journal or the session.
   */
  const inspectChanges = (
    query: Extract<ChangesInspectionQuery, { kind: 'changes' }>,
    revision: number,
    document: ProjectDocument,
  ): ChangesInspectionResult => {
    const generation = generationTokenFor(
      document.id,
      sessionGenerationOf(),
      hostGenerationOf(),
      journal.replacementCount,
    )
    const resync = (reason: ChangesResyncReason): ChangesInspectionResult => ({
      kind: 'changes',
      revision,
      generation,
      sinceRevision: query.sinceRevision,
      resyncRequired: true,
      reason,
      ...emptyChangeLists(),
      paintChanges: [],
      keyChanges: [],
      sharedRigChanged: false,
      totals: zeroChangesTotals(),
      nextCursor: null,
    })

    if (query.generation !== undefined && query.generation !== generation) {
      return resync('project-replaced')
    }
    if (query.sinceRevision > revision) {
      return resync('unknown-revision')
    }
    if (query.sinceRevision < journal.horizonRevision) {
      // Eviction takes precedence over a stale page cursor: the window the
      // cursor was paging is gone, so the only honest answer is resync.
      return resync('evicted-history')
    }
    if (query.cursor !== undefined && query.cursor.revision !== revision) {
      failInspection(
        'stale-revision',
        'inspection cursor belongs to another revision',
      )
    }

    const windowEntries =
      query.sinceRevision === revision
        ? []
        : journal.entries.filter(
            (entry) => entry.fromRevision >= query.sinceRevision,
          )
    if (query.sinceRevision < revision) {
      let expected = query.sinceRevision
      let chained = windowEntries.length > 0
      for (const entry of windowEntries) {
        if (entry.fromRevision !== expected) {
          chained = false
          break
        }
        expected = entry.toRevision
      }
      if (!chained || expected !== revision) {
        return resync('evicted-history')
      }
    }

    const aggregated = aggregateChanges(windowEntries)
    const fullLists: Record<ChangeIdListKey, string[]> = {
      createdPartIds: idsByState(aggregated.partStates, 'created'),
      modifiedPartIds: idsByState(aggregated.partStates, 'modified'),
      removedPartIds: idsByState(aggregated.partStates, 'removed'),
      createdGroupIds: idsByState(aggregated.groupStates, 'created'),
      modifiedGroupIds: idsByState(aggregated.groupStates, 'modified'),
      removedGroupIds: idsByState(aggregated.groupStates, 'removed'),
      createdClipIds: idsByState(aggregated.clipStates, 'created'),
      modifiedClipIds: idsByState(aggregated.clipStates, 'modified'),
      removedClipIds: idsByState(aggregated.clipStates, 'removed'),
      createdFaceIds: idsByState(aggregated.faceStates, 'created'),
      modifiedFaceIds: idsByState(aggregated.faceStates, 'modified'),
      removedFaceIds: idsByState(aggregated.faceStates, 'removed'),
      createdTextureIds: idsByState(aggregated.textureStates, 'created'),
      modifiedTextureIds: idsByState(aggregated.textureStates, 'modified'),
      removedTextureIds: idsByState(aggregated.textureStates, 'removed'),
    }
    const totals: ChangesInspectionTotals = {
      createdPartCount: fullLists.createdPartIds.length,
      modifiedPartCount: fullLists.modifiedPartIds.length,
      removedPartCount: fullLists.removedPartIds.length,
      createdGroupCount: fullLists.createdGroupIds.length,
      modifiedGroupCount: fullLists.modifiedGroupIds.length,
      removedGroupCount: fullLists.removedGroupIds.length,
      createdClipCount: fullLists.createdClipIds.length,
      modifiedClipCount: fullLists.modifiedClipIds.length,
      removedClipCount: fullLists.removedClipIds.length,
      createdFaceCount: fullLists.createdFaceIds.length,
      modifiedFaceCount: fullLists.modifiedFaceIds.length,
      removedFaceCount: fullLists.removedFaceIds.length,
      createdTextureCount: fullLists.createdTextureIds.length,
      modifiedTextureCount: fullLists.modifiedTextureIds.length,
      removedTextureCount: fullLists.removedTextureIds.length,
      paintChangeCount: aggregated.paintChanges.length,
      keyChangeCount: aggregated.keyChanges.length,
    }

    type ChangeRow =
      | { list: ChangeIdListKey; id: string; cost: number }
      | { list: 'paintChanges'; row: SceneInspectionPaintChange; cost: number }
      | { list: 'keyChanges'; row: SceneInspectionKeyChange; cost: number }
    const rows: ChangeRow[] = []
    for (const list of CHANGE_ID_LIST_KEYS) {
      for (const id of fullLists[list]) {
        rows.push({ list, id, cost: utf8ByteLength(JSON.stringify(id)) + 1 })
      }
    }
    for (const row of aggregated.paintChanges) {
      rows.push({
        list: 'paintChanges',
        row,
        cost: utf8ByteLength(JSON.stringify(row)),
      })
    }
    for (const row of aggregated.keyChanges) {
      rows.push({
        list: 'keyChanges',
        row,
        cost: utf8ByteLength(JSON.stringify(row)),
      })
    }

    const offset = query.cursor?.offset ?? 0
    if (query.cursor !== undefined && offset >= rows.length) {
      failInspection(
        'invalid-arguments',
        'cursor offset is outside the current result set',
      )
    }

    const pageLists = emptyChangeLists()
    const pagePaintChanges: SceneInspectionPaintChange[] = []
    const pageKeyChanges: SceneInspectionKeyChange[] = []
    let pageRows = 0
    let pageBytes = 0
    for (let index = offset; index < rows.length; index += 1) {
      if (pageRows >= MAX_INSPECTION_PAGE_ROWS) {
        break
      }
      const row = rows[index]
      if (pageRows > 0 && pageBytes + row.cost > MAX_CHANGES_PAGE_BYTES) {
        break
      }
      if (row.list === 'paintChanges') {
        pagePaintChanges.push(row.row)
      } else if (row.list === 'keyChanges') {
        pageKeyChanges.push(row.row)
      } else {
        pageLists[row.list].push(row.id)
      }
      pageRows += 1
      pageBytes += row.cost
    }
    const nextOffset = offset + pageRows

    return {
      kind: 'changes',
      revision,
      generation,
      sinceRevision: query.sinceRevision,
      resyncRequired: false,
      reason: null,
      ...pageLists,
      paintChanges: pagePaintChanges,
      keyChanges: pageKeyChanges,
      sharedRigChanged: aggregated.sharedRigChanged,
      totals,
      nextCursor:
        nextOffset < rows.length ? { revision, offset: nextOffset } : null,
    }
  }

  /**
   * Apply a bounded transaction envelope as exactly one revision and one undo
   * step. Chunks are validated and planned on one detached working document,
   * so ids created in an earlier chunk are visible later and a failure in any
   * chunk leaves the session untouched. Worker-only commands are rejected
   * before planning, because the synchronous transaction path cannot run the
   * cancellable Weld worker; the async path only adds the desktop binding
   * gates around the same synchronous plan.
   */
  const executeTransaction = (
    value: unknown,
    execution?: LiveEditorExecutionContext,
  ): EditBatchResult => {
    const schemaIssues = validateEditBatchTransaction(value)
    if (schemaIssues.length > 0) {
      return {
        ok: false,
        code: 'invalid-batch',
        revision: session.revision,
        issues: schemaIssues,
      }
    }

    const transaction = value as EditBatchTransactionRequest

    if (transaction.baseRevision !== session.revision) {
      return {
        ok: false,
        code: 'stale-revision',
        revision: session.revision,
        issues: [],
      }
    }

    if (session.isEditing) {
      return {
        ok: false,
        code: 'invalid-batch',
        revision: session.revision,
        issues: [
          issue(
            'editor-busy',
            '$',
            null,
            '$',
            'the editor is busy with an active transaction',
          ),
        ],
      }
    }

    const addressed = addressEditBatchChunks(transaction.chunks)
    const unsupported =
      findEditBatchPreflightUnsupportedAddressedCommands(addressed)
    if (unsupported.length > 0) {
      const first = unsupported[0]
      return {
        ok: false,
        code: 'invalid-batch',
        revision: session.revision,
        issues: [
          issue(
            'weld-async-required',
            first.path ?? `chunks[0].commands[0].type`,
            first.index,
            'type',
            'weld-parts requires the asynchronous desktop execution path (executeAsync through desktop apply_edits); the synchronous API cannot run the cancellable Weld worker',
          ),
        ],
      }
    }

    const commands = addressed.map((entry) => entry.command)
    const newCommands = usesNewCommand(commands)
    const capturedRevision = session.revision
    const capturedDocument = session.document
    const capturedGeneration = options.getProjectGeneration?.()
    const partViewState = getPartViewState?.() ?? EMPTY_PART_VIEW_STATE
    const now = options.now ?? Date.now

    const planFailure = (error: unknown): EditBatchResult => {
      if (error instanceof EditPlanError) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [error.issue],
        }
      }
      return {
        ok: false,
        code: 'invalid-batch',
        revision: session.revision,
        issues: [
          newCommands
            ? issue(
                'edit-failed',
                '$',
                null,
                '$',
                'failed to plan the edit transaction',
              )
            : issue(
                'invalid-paint-region',
                '$',
                null,
                '$',
                error instanceof Error
                  ? error.message
                  : 'failed to plan the edit transaction',
              ),
        ],
      }
    }

    let planned: PlannedBatch
    try {
      planned = planAddressedBatch(
        capturedDocument,
        addressed,
        transaction.baseRevision,
        partViewState,
      )
    } catch (error) {
      return planFailure(error)
    }

    // Commit gate: no await from here to `session.apply`, so the binding
    // checks and the single publication are one synchronous step.
    const staleResult = (): EditBatchResult => ({
      ok: false,
      code: 'stale-revision',
      revision: session.revision,
      issues: [],
    })
    if (execution?.isCurrent !== undefined && !execution.isCurrent()) {
      return staleResult()
    }
    if (
      capturedGeneration !== undefined &&
      options.getProjectGeneration?.() !== capturedGeneration
    ) {
      return staleResult()
    }
    if (
      execution?.deadlineAt !== undefined &&
      now() > execution.deadlineAt
    ) {
      return {
        ok: false,
        code: 'invalid-batch',
        revision: session.revision,
        issues: [
          issue(
            'weld-timeout',
            '$',
            null,
            '$',
            'the edit transaction exceeded the request deadline; nothing was applied',
          ),
        ],
      }
    }
    if (execution?.signal?.aborted) {
      return {
        ok: false,
        code: 'invalid-batch',
        revision: session.revision,
        issues: [
          issue(
            'weld-cancelled',
            '$',
            null,
            '$',
            'the edit transaction was cancelled before it committed; nothing was applied',
          ),
        ],
      }
    }
    if (session.isEditing) {
      return {
        ok: false,
        code: 'invalid-batch',
        revision: session.revision,
        issues: [
          issue(
            'editor-busy',
            '$',
            null,
            '$',
            'the editor is busy with an active transaction',
          ),
        ],
      }
    }
    if (
      session.revision !== capturedRevision ||
      session.document !== capturedDocument
    ) {
      return staleResult()
    }

    let applied = false
    try {
      applied = session.apply(() => planned.document)
    } catch (error) {
      return planFailure(error)
    }

    const success: EditBatchResult = {
      ok: true,
      revision: session.revision,
      affected: applied
        ? affectedIds(planned.affected)
        : { partIds: [], faceIds: [] },
      label: transaction.label ?? null,
    }
    if (transaction.includeCompactResult === true && success.ok) {
      success.compact = compactEditResult(
        capturedDocument,
        session.committedDocument,
        session.revision,
      )
    }
    return success
  }

  const api: LiveEditorApi = {
    inspect(): SceneInspection {
      // Capture the committed pair before the live selection callback: that
      // callback may itself commit an edit.
      const revision = session.revision
      const document = session.committedDocument
      const selection = getSelection?.() ?? EMPTY_SELECTION
      const textureIds = new Set(document.textures.map((texture) => texture.id))
      const recipeByPartId = new Map(
        (document.recipes ?? [])
          .filter(
            (recipe): recipe is AnnularRecipeRecord =>
              recipe.kind === 'annular-sector',
          )
          .map((recipe) => [recipe.partId, recipe] as const),
      )

      return {
        revision,
        selection: {
          partIds: [...selection.partIds],
          groupIds: [...selection.groupIds],
          faceIds: [...selection.faceIds],
        },
        groups: document.groups.map((group) => inspectionNode(group)),
        parts: document.parts.map((part) =>
          inspectionNode(part, recipeByPartId.get(part.id)),
        ),
        faces: document.parts.flatMap((part) =>
          part.mesh.faces.map((face) =>
            inspectionFace(part.id, face, textureIds),
          ),
        ),
      }
    },

    inspectDetails(value: unknown): SceneInspectionQueryResult {
      // Validate unknown input before touching the document. The direct API
      // message stays generic so an echoed field name cannot be forwarded.
      if (validateInspectionQuery(value).length > 0) {
        failInspection('invalid-arguments', 'invalid inspection query')
      }

      const query = value as SceneInspectionQuery
      const revision = session.revision
      const document = session.committedDocument

      switch (query.kind) {
        case 'summary':
          // Revision and document were captured above, before the live
          // selection callback, mirroring `inspect`.
          return inspectSummary(
            document,
            revision,
            currentGenerationToken(document),
            query,
            getSelection?.() ?? EMPTY_SELECTION,
          )
        case 'groups':
          return inspectGroups(document, revision, query)
        case 'parts':
          return inspectParts(document, revision, query)
        case 'faces':
          return inspectFaces(document, revision, query)
        case 'geometry':
          // Hidden flags are host view state, captured with the committed
          // snapshot like the summary selection above. The document record
          // itself carries no hidden flag.
          return inspectGeometry(
            document,
            revision,
            query,
            getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
          )
        case 'export-budget':
          return inspectExportBudget(document, revision)
        case 'viewport-stats':
          return classifyViewportStats({
            currentRevision: revision,
            currentGeneration: options.getProjectGeneration?.() ?? null,
            observation:
              options.getViewportStats === undefined
                ? undefined
                : options.getViewportStats(),
          })
        case 'node-metadata':
          return inspectNodeMetadata(document, revision, query)
        case 'spatial':
          return inspectSpatial(document, revision, query)
        case 'screen-layout':
          return inspectScreenLayout(document, revision, query)
        case 'materials':
          return inspectMaterials(document, revision, query)
        case 'relief-pages':
          return inspectReliefPages(document, revision, query)
        case 'instances':
          return inspectInstances(document, revision, query)
        case 'primitive-segments-preview':
          return inspectPrimitiveSegmentsPreview(
            document,
            revision,
            query,
            getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
            currentGenerationToken(document),
          )
        case 'edit-batch-preflight':
          // Validation and planning run on a discarded working document;
          // nothing in the session is applied.
          return inspectEditBatchPreflight(
            document,
            revision,
            query,
            getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
            session.isEditing,
          )
        case 'weld-preview':
          // The cancellable Weld worker only runs through the asynchronous
          // desktop inspection path (inspectDetailsAsync).
          failInspection(
            'worker-unavailable',
            'weld-preview requires the asynchronous desktop worker path; this synchronous inspection transport cannot run the cancellable Weld worker',
          )
        case 'delete-group-preview':
          // Inventory and lock state are read-only; nothing is applied.
          return inspectDeleteGroupPreview(
            document,
            revision,
            query,
            getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
          )
        case 'socket-fit':
          // Same pure planner as snap-sockets; lock state is read-only.
          return inspectSocketFit(
            document,
            revision,
            query,
            getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
          )
        case 'bulk-edit-preview':
          // Matches and view-state flags are read-only; nothing is applied.
          return inspectBulkEditPreview(
            document,
            revision,
            query,
            getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
          )
        case 'simplify-preview':
          // Classification reads the same session-only lock/hide state; the
          // merge runs on copies, so this stays read-only.
          return inspectSimplifyPreview(
            document,
            revision,
            query,
            getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
            currentGenerationToken(document),
          )
        case 'pack-preview':
          // The same classifier/planner the command re-derives, without
          // allocating sheet pixels or touching the session.
          return inspectPackPreview(
            document,
            revision,
            query,
            getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
          )
        case 'changes':
          return inspectChanges(query, revision, document)
        case 'clips':
          return inspectClips(document, revision, query)
        case 'cameras':
          return inspectCameras(document, revision, query)
        case 'lighting':
          return inspectLighting(document, revision)
        case 'keys':
          return inspectKeys(document, revision, query)
        case 'face-paint':
          return inspectFacePaint(document, revision, query)
        case 'sheet-layout':
          return inspectSheetLayoutType(document, revision, query)
        case 'uv-layout':
          return inspectUvLayout(document, revision, query)
        case 'asset-check':
          return inspectAssetCheck(document, revision, query)
        case 'intersections':
          return inspectIntersections(document, revision, query)
        case 'contact-graph':
          try {
            return inspectContactGraph(
              document,
              revision,
              query,
              getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
              spatialPoseOverrides(document, query),
            )
          } catch (error) {
            if (error instanceof ContactGraphError) {
              failInspection(error.code, error.message)
            }
            throw error
          }
        case 'shared-rig':
          return inspectSharedRig(document, revision, query)
        case 'part-topology':
          return inspectPartTopology(document, revision, query)
      }
    },

    async inspectDetailsAsync(
      value: unknown,
      execution: LiveEditorExecutionContext = {},
    ): Promise<SceneInspectionQueryResult> {
      if (
        typeof value !== 'object'
        || value === null
        || Array.isArray(value)
        || (value as { kind?: unknown }).kind !== 'weld-preview'
      ) {
        return api.inspectDetails(value)
      }
      if (validateInspectionQuery(value).length > 0) {
        failInspection('invalid-arguments', 'invalid inspection query')
      }
      const query = value as WeldPreviewQuery
      const revision = session.revision
      const capturedGeneration = options.getProjectGeneration?.()
      const partViewState = getPartViewState?.() ?? EMPTY_PART_VIEW_STATE
      const now = options.now ?? Date.now
      const blocked = (
        code: 'stale-revision' | 'invalid-batch',
        blockers: EditDslIssue[],
      ): Extract<WeldPreviewResult, { ok: false }> => ({
        kind: 'weld-preview',
        ok: false,
        status: 'blocked',
        code,
        revision: session.revision,
        baseRevision: query.baseRevision,
        blockers: blockers.map(weldPreviewIssue),
      })
      const stale = (): Extract<WeldPreviewResult, { ok: false }> =>
        blocked('stale-revision', [])

      const commandIssues = validateEditBatch({
        dslVersion: 1,
        baseRevision: query.baseRevision,
        commands: [query.command],
      })
      if (commandIssues.length > 0) {
        return blocked('invalid-batch', commandIssues)
      }
      if (query.baseRevision !== revision) {
        return stale()
      }
      if (query.command.type !== 'weld-parts') {
        return blocked('invalid-batch', [
          issue(
            'invalid-command',
            'command.type',
            0,
            'type',
            'weld-preview requires a weld-parts command',
          ),
        ])
      }
      if (session.isEditing) {
        return blocked('invalid-batch', [
          issue(
            'editor-busy',
            '$',
            null,
            '$',
            'the editor is busy with an active transaction',
          ),
        ])
      }

      const capturedRevision = session.revision
      const capturedDocument = session.document
      const command: WeldPartsCommand = {
        type: 'weld-parts',
        partIds: [...query.command.partIds],
        destinationId: query.command.destinationId,
      }
      const gateRecords: WeldGateRecord[] = []
      let planned: PlannedBatch
      try {
        planned = await planBatchAsync(
          capturedDocument,
          [command],
          query.baseRevision,
          partViewState,
          {
            signal: execution.signal,
            deadlineAt: execution.deadlineAt,
            now,
            timeoutMs: options.weld?.timeoutMs,
          },
          options.weld,
          gateRecords,
        )
      } catch (error) {
        if (error instanceof EditPlanError) {
          return blocked('invalid-batch', [error.issue])
        }
        return blocked('invalid-batch', [
          issue(
            'edit-failed',
            'command',
            0,
            'type',
            error instanceof Error
              ? error.message
              : 'weld preview failed to plan',
          ),
        ])
      }

      // Post-await guards: no prediction is published if the binding,
      // deadline, cancellation, revision/document or lock/visibility changed.
      if (execution.isCurrent !== undefined && !execution.isCurrent()) {
        return stale()
      }
      if (
        capturedGeneration !== undefined
        && options.getProjectGeneration?.() !== capturedGeneration
      ) {
        return stale()
      }
      if (
        execution.deadlineAt !== undefined
        && now() > execution.deadlineAt
      ) {
        return blocked('invalid-batch', [
          issue(
            'weld-timeout',
            'command',
            0,
            'type',
            'Weld exceeded the request deadline; nothing was applied',
          ),
        ])
      }
      if (execution.signal?.aborted) {
        return blocked('invalid-batch', [
          issue(
            'weld-cancelled',
            'command',
            0,
            'type',
            'Weld was cancelled before it committed; nothing was applied',
          ),
        ])
      }
      if (session.isEditing) {
        return blocked('invalid-batch', [
          issue(
            'editor-busy',
            '$',
            null,
            '$',
            'the editor is busy with an active transaction',
          ),
        ])
      }
      if (
        session.revision !== capturedRevision
        || session.document !== capturedDocument
      ) {
        return stale()
      }
      if (gateRecords.length > 0) {
        const freshViewState = getPartViewState?.() ?? partViewState
        for (const record of gateRecords) {
          const gateIssueValue = weldGateIssue(record, freshViewState)
          if (gateIssueValue !== null) {
            return blocked('invalid-batch', [gateIssueValue])
          }
        }
      }

      return {
        kind: 'weld-preview',
        ok: true,
        status: 'ready',
        revision: capturedRevision,
        baseRevision: query.baseRevision,
        command,
        impact: buildWeldPreviewImpact(
          capturedDocument,
          planned.document,
          command,
        ),
      }
    },

    async renderScene(value: unknown): Promise<SceneRenderResult> {
      let request
      try {
        request = parseSceneRenderRequest(value)
      } catch (error) {
        if (error instanceof SceneRenderError) {
          return { ok: false, code: error.code, message: error.message }
        }
        return {
          ok: false,
          code: 'invalid-arguments',
          message: 'render_scene arguments are invalid.',
        }
      }

      const revision = session.revision
      const generation = session.generation
      const document = session.committedDocument
      if (request.baseRevision !== revision) {
        return {
          ok: false,
          code: 'stale-revision',
          message: 'Inspect the scene and retry with the current revision.',
        }
      }

      // Preview batch (V06): evaluate on a discarded working copy and
      // render that; the session is never touched.
      let renderDocument = document
      let renderRequest = request
      let previewDigest: string | undefined
      let bakeEcho: {
        bakeCandidateId: string
        hiddenPartIds?: string[]
        removedPartIds?: string[]
        lightDirection?: { x: number; y: number; z: number }
      } | undefined

      // Normal-bake candidate comparison (8ya.2): render the ready
      // candidate document (never the live one), optionally hiding the
      // proposed-removal parts and/or overriding the directional light
      // direction, all on discarded copies only.
      if (request.bakeCandidateId !== undefined) {
        const candidateId = request.bakeCandidateId
        const candidateDocument = getBakeRegistry().getCandidateDocument(
          candidateId,
        ) as ProjectDocument | null
        if (candidateDocument === null) {
          return {
            ok: false,
            code: 'invalid-arguments',
            message:
              'render_scene.bakeCandidateId is unknown, not ready, or invalidated by a scene edit.',
          }
        }
        let candidateDoc: ProjectDocument = candidateDocument
        // Proposed-removal hide set (8ya.3): `removePartIds` hides only
        // parts the candidate reports eligible for removal; `hidePartIds`
        // remains the generic hide set. Both union for the after view.
        if (request.removePartIds !== undefined && request.removePartIds.length > 0) {
          const candidateSummary = getBakeRegistry().getCandidateSummary(candidateId)
          if (candidateSummary?.posePolicy === 'rigid-rest') {
            return {
              ok: false,
              code: 'invalid-arguments',
              message: 'render_scene.removePartIds is unavailable under posePolicy "rigid-rest": all removals are disabled.',
            }
          }
          const eligible = new Set(
            candidateSummary?.eligibility.eligibleRemovalPartIds ?? [],
          )
          const ineligible = request.removePartIds.filter((partId) => !eligible.has(partId))
          if (ineligible.length > 0) {
            return {
              ok: false,
              code: 'invalid-arguments',
              message: 'render_scene.removePartIds names a part that is not an eligible proposed removal for this bake candidate.',
            }
          }
        }
        const effectiveHidePartIds = [
          ...new Set([...(request.hidePartIds ?? []), ...(request.removePartIds ?? [])]),
        ]
        if (effectiveHidePartIds.length > 0) {
          const known = new Set(candidateDoc.parts.map((part) => part.id))
          const unknown = effectiveHidePartIds.filter((partId) => !known.has(partId))
          if (unknown.length > 0) {
            return {
              ok: false,
              code: 'invalid-arguments',
              message: 'render_scene.hidePartIds names a part that is not in the candidate scene.',
            }
          }
          const hidden = new Set(effectiveHidePartIds)
          candidateDoc = {
            ...candidateDoc,
            parts: candidateDoc.parts.filter((part) => !hidden.has(part.id)),
          }
        }
        if (request.lightDirection !== undefined) {
          const { x, y, z } = request.lightDirection
          const length = Math.hypot(x, y, z)
          const authored = candidateDoc.presentation?.directional
          candidateDoc = {
            ...candidateDoc,
            presentation: {
              ...candidateDoc.presentation,
              directionSpace: undefined,
              directional: {
                color: authored?.color ?? [255, 255, 255],
                intensity: authored?.intensity ?? 1,
                direction: { x: x / length, y: y / length, z: z / length },
              },
            },
          }
        }
        renderDocument = candidateDoc
        renderRequest = {
          ...request,
          bakeCandidateId: undefined,
          hidePartIds: undefined,
          removePartIds: undefined,
          lightDirection: undefined,
        }
        bakeEcho = {
          bakeCandidateId: candidateId,
          ...(request.hidePartIds === undefined && request.removePartIds === undefined
            ? {}
            : { hiddenPartIds: [...effectiveHidePartIds] }),
          ...(request.removePartIds === undefined
            ? {}
            : { removedPartIds: [...request.removePartIds] }),
          ...(request.lightDirection === undefined
            ? {}
            : { lightDirection: { ...request.lightDirection } }),
        }
      }
      if (request.previewBatch !== undefined) {
        const preview = previewRenderDocument(
          document,
          revision,
          request.previewBatch,
          getPartViewState?.() ?? EMPTY_PART_VIEW_STATE,
          session.isEditing,
          generation,
        )
        if (!preview.ok) {
          return preview.failure
        }
        renderDocument = preview.document
        renderRequest = { ...request, previewBatch: undefined }
        previewDigest = preview.digest
      }

      try {
        const rendered = await renderScenePng(
          renderDocument,
          revision,
          renderRequest,
          options.renderOptions,
        )
        if (
          request.previewBatch !== undefined
          && (session.revision !== revision || session.generation !== generation)
        ) {
          return {
            ok: false,
            code: 'stale-revision',
            message: 'previewBatch scene changed during rendering; discard and retry.',
          }
        }
        if (
          bakeEcho !== undefined
          && (session.revision !== revision || session.generation !== generation)
        ) {
          return {
            ok: false,
            code: 'stale-revision',
            message: 'bake candidate changed during rendering; discard and retry.',
          }
        }
        const withDigest = previewDigest === undefined
          ? rendered
          : { ...rendered, previewDigest }
        return bakeEcho === undefined ? withDigest : { ...withDigest, ...bakeEcho }
      } catch (error) {
        if (error instanceof SceneRenderError) {
          return { ok: false, code: error.code, message: error.message }
        }
        return {
          ok: false,
          code: 'render-failed',
          message: 'The renderer could not produce a PNG.',
        }
      }
    },

    bakeSurfaceNormals(value: unknown): Record<string, unknown> {
      return getBakeRegistry().handle(value)
    },

    frameNodes(value: unknown): FrameNodesResult {
      let request
      try {
        request = parseFrameNodesRequest(value)
      } catch (error) {
        if (error instanceof SceneRenderError) {
          return { ok: false, code: 'invalid-arguments', message: error.message }
        }
        return { ok: false, code: 'invalid-arguments', message: 'frameNodes arguments are invalid.' }
      }

      const document = session.committedDocument
      let bounds
      try {
        const hasTargets = (request.targetPartIds?.length ?? 0)
          + (request.targetGroupIds?.length ?? 0) > 0
        if (hasTargets) {
          const partIds = resolveTargetPartIds(
            document,
            request.targetPartIds ?? [],
            request.targetGroupIds ?? [],
          )
          bounds = posedBoundsForPartIds(document, new Set(partIds))
        } else {
          bounds = visiblePosedBounds(document)
        }
      } catch (error) {
        if (error instanceof SceneRenderError) {
          return {
            ok: false,
            code: error.code === 'unknown-part' || error.code === 'unknown-group'
              ? error.code
              : 'invalid-arguments',
            message: error.message,
          }
        }
        return { ok: false, code: 'host-failed', message: 'frameNodes could not measure the scene.' }
      }
      if (bounds === null) {
        return {
          ok: false,
          code: 'empty-scene',
          message: 'frameNodes targets contain no visible geometry.',
        }
      }

      let hostState: ViewportCameraState | null = null
      try {
        hostState = options.getCameraState?.() ?? null
      } catch {
        hostState = null
      }
      const framing: CameraFraming = computeCameraFraming({
        bounds: {
          min: { x: bounds.min.x, y: bounds.min.y, z: bounds.min.z },
          max: { x: bounds.max.x, y: bounds.max.y, z: bounds.max.z },
        },
        aspect: request.aspect ?? hostState?.aspect ?? 1,
        yawDegrees: request.yawDegrees,
        tiltDegrees: request.tiltDegrees,
        padding: request.padding,
        zoom: request.zoom,
      })
      const position = { x: framing.position[0], y: framing.position[1], z: framing.position[2] }
      const target = { x: framing.center[0], y: framing.center[1], z: framing.center[2] }

      if (options.setCameraState === undefined) {
        return {
          ok: false,
          code: 'unsupported-host',
          message: 'This editor host does not expose a camera setter for frameNodes.',
          framing,
        }
      }
      try {
        if (hostState !== null) {
          // Keep lens fields so restoreView returns to the identical
          // editor pose, orthographic included (R05).
          savedCameraState = { ...hostState }
        }
        options.setCameraState({ position: { ...position }, target: { ...target } })
      } catch {
        return {
          ok: false,
          code: 'host-failed',
          message: 'The editor host camera could not be updated.',
          framing,
        }
      }
      return { ok: true, framing, position, target, applied: true }
    },

    restoreView(): RestoreViewResult {
      if (savedCameraState === null) {
        return {
          ok: false,
          code: 'no-saved-view',
          message: 'No camera was saved by a previous frameNodes call.',
        }
      }
      if (options.setCameraState === undefined) {
        return {
          ok: false,
          code: 'unsupported-host',
          message: 'This editor host does not expose a camera setter for restoreView.',
        }
      }
      const cameraState = {
        position: { ...savedCameraState.position },
        target: { ...savedCameraState.target },
        ...(savedCameraState.fovDegrees !== undefined
          ? { fovDegrees: savedCameraState.fovDegrees }
          : {}),
        ...(savedCameraState.projection !== undefined
          ? { projection: savedCameraState.projection }
          : {}),
        ...(savedCameraState.orthoHeight !== undefined
          ? { orthoHeight: savedCameraState.orthoHeight }
          : {}),
      }
      try {
        options.setCameraState({
          position: { ...cameraState.position },
          target: { ...cameraState.target },
          ...(cameraState.fovDegrees !== undefined
            ? { fovDegrees: cameraState.fovDegrees }
            : {}),
          ...(cameraState.projection !== undefined
            ? { projection: cameraState.projection }
            : {}),
          ...(cameraState.orthoHeight !== undefined
            ? { orthoHeight: cameraState.orthoHeight }
            : {}),
        })
      } catch {
        return {
          ok: false,
          code: 'host-failed',
          message: 'The editor host camera could not be updated.',
        }
      }
      return { ok: true, cameraState }
    },

    async exportScene(value: unknown): Promise<SceneExportResult> {
      const invalidArguments = (): SceneExportResult => ({
        ok: false,
        code: 'invalid-arguments',
        message: 'export_scene arguments are invalid.',
      })
      let request
      try {
        request = parseSceneExportRequest(value)
      } catch (error) {
        if (error instanceof SceneExportError) {
          return { ok: false, code: error.code, message: error.message }
        }
        return invalidArguments()
      }

      const deliveryResult = (
        state: ExportDeliveryState,
        outcome: SceneExportDeliveryOutcome,
        filename = state.filename,
      ): SceneExportDeliveryResult => ({
        ok: true,
        outcome,
        revision: session.revision,
        generation: currentGenerationToken(session.committedDocument),
        filename,
        mediaType: state.mediaType,
        byteLength: state.byteLength,
        requestId: state.requestId,
        // Host failure text is never forwarded: it may embed paths.
        ...(outcome === 'failed'
          ? { error: 'The GLB could not be saved.' }
          : {}),
      })

      // Poll: any baseRevision is accepted; the pin guards only the start.
      if (request.requestId !== undefined) {
        if (
          exportDeliveryState === null ||
          exportDeliveryState.requestId !== request.requestId
        ) {
          return invalidArguments()
        }
        if (exportDeliveryState.status === 'pending') {
          return deliveryResult(exportDeliveryState, 'pending')
        }
        const terminal =
          exportDeliveryState.terminal ??
          deliveryResult(exportDeliveryState, 'failed')
        // Exactly once: a duplicate poll of the same requestId is invalid.
        exportDeliveryState = null
        return terminal
      }

      const revision = session.revision
      const document = session.committedDocument
      if (request.baseRevision !== revision) {
        return {
          ok: false,
          code: 'stale-revision',
          message: 'Inspect the scene and retry with the current revision.',
        }
      }

      // One native picker at a time across open/import/component/export.
      const owner = activePickerOwner()
      if (owner !== null) {
        return {
          ok: true,
          outcome: 'busy',
          revision: session.revision,
          generation: currentGenerationToken(session.committedDocument),
          requestId: owner.requestId,
          kind: owner.kind,
        }
      }

      let artifact: SceneExportArtifact
      try {
        artifact = await buildSceneGlb(document, revision, request)
      } catch (error) {
        if (error instanceof SceneExportError) {
          return { ok: false, code: error.code, message: error.message }
        }
        return {
          ok: false,
          code: 'export-failed',
          message: 'The exporter could not produce a GLB.',
        }
      }

      const maxBytes = options.exportOptions?.maxBytes ?? MAX_SCENE_EXPORT_BYTES
      if (artifact.byteLength <= maxBytes) {
        // Retain the legacy inline shape (and legacy cap) for small assets.
        return {
          ok: true,
          revision: artifact.revision,
          filename: artifact.filename,
          mediaType: artifact.mediaType,
          byteLength: artifact.byteLength,
          glb: bytesToBase64(artifact.bytes),
        }
      }

      if (options.exportGlbFile === undefined) {
        return {
          ok: false,
          code: 'scene-too-large',
          message: `The encoded GLB is ${artifact.byteLength} bytes, above the ${maxBytes}-byte export limit.`,
        }
      }

      exportDeliveryCounter += 1
      const state: ExportDeliveryState = {
        requestId: `export-${exportDeliveryCounter}`,
        pinGeneration: currentGenerationToken(document),
        revision,
        filename: artifact.filename,
        mediaType: artifact.mediaType,
        byteLength: artifact.byteLength,
        status: 'pending',
      }
      exportDeliveryState = state

      const settle = (
        saved: SceneExportDeliveryHostOutcome | 'error',
      ): void => {
        if (exportDeliveryState !== state) {
          return
        }
        if (
          saved !== 'error' &&
          currentGenerationToken(session.committedDocument) !== state.pinGeneration
        ) {
          state.status = 'terminal'
          state.terminal = deliveryResult(state, 'stale')
          return
        }
        if (saved === 'error') {
          state.status = 'terminal'
          state.terminal = deliveryResult(state, 'failed')
          return
        }
        if (saved === null) {
          state.status = 'terminal'
          state.terminal = deliveryResult(state, 'canceled')
          return
        }
        // Only a display name crosses back from the host; a malformed answer
        // is a failed delivery rather than an empty "saved" result.
        const filename =
          typeof saved === 'object' &&
          saved !== null &&
          typeof (saved as { filename?: unknown }).filename === 'string' &&
          (saved as { filename: string }).filename.trim().length > 0
            ? (saved as { filename: string }).filename
            : null
        state.status = 'terminal'
        state.terminal =
          filename === null
            ? deliveryResult(state, 'failed')
            : deliveryResult(state, 'delivered', filename)
      }

      let pickPromise: Promise<SceneExportDeliveryHostOutcome>
      try {
        pickPromise = Promise.resolve(
          options.exportGlbFile({
            filename: artifact.filename,
            bytes: artifact.bytes,
          }),
        )
      } catch {
        pickPromise = Promise.reject(new Error('native delivery failed'))
      }
      pickPromise.then(
        (saved) => settle(saved),
        () => settle('error'),
      )
      return deliveryResult(state, 'pending')
    },

    async saveProject(value: unknown): Promise<SaveProjectResult> {
      const baseRevision = parsePinnedBaseRevision(value)
      if (baseRevision === null) {
        return {
          ok: false,
          code: 'invalid-arguments',
          message: 'save_project arguments are invalid.',
        }
      }
      // Pin identity before any await: snapshot reference, revision and
      // generation token all describe the document the host will write.
      const revision = session.revision
      const document = session.committedDocument
      const generation = currentGenerationToken(document)
      if (baseRevision !== revision) {
        return {
          ok: false,
          code: 'stale-revision',
          message: 'Inspect the scene and retry with the current revision.',
        }
      }
      if (saveInFlight) {
        const baseline = readSaveBaseline()
        return {
          ok: true,
          outcome: 'busy',
          revision: session.revision,
          generation: currentGenerationToken(session.committedDocument),
          dirty: baseline?.dirty ?? session.committedDocument !== document,
          ...(baseline?.savedRevision !== undefined
            ? { savedRevision: baseline.savedRevision }
            : {}),
        }
      }
      if (options.saveActiveProject === undefined) {
        const baseline = readSaveBaseline()
        return {
          ok: true,
          outcome: 'unsupported-host',
          revision,
          generation,
          dirty: baseline?.dirty ?? session.committedDocument !== document,
          ...(baseline?.savedRevision !== undefined
            ? { savedRevision: baseline.savedRevision }
            : {}),
        }
      }

      saveInFlight = true
      try {
        let host: SaveHostOutcome
        try {
          host = await options.saveActiveProject({ document, revision, generation })
        } catch {
          host = { outcome: 'failed' }
        }
        const hostOutcome =
          host !== null &&
          typeof host === 'object' &&
          typeof host.outcome === 'string' &&
          SAVE_PROJECT_OUTCOME_KINDS.has(host.outcome)
            ? host.outcome
            : 'failed'
        // A replacement during the write supersedes whatever the host
        // reported for the pinned project; the new baseline is untouched.
        const stillCurrent =
          generation === currentGenerationToken(session.committedDocument)
        const outcome: SaveProjectOutcomeKind = stillCurrent ? hostOutcome : 'stale'
        const baseline = readSaveBaseline()
        const savedRevision =
          outcome === 'stale'
            ? undefined
            : outcome === 'saved'
              ? (host.savedRevision ?? revision)
              : (baseline?.savedRevision ?? host.savedRevision)
        const dirty =
          baseline?.dirty ??
          host.dirty ??
          session.committedDocument !== document
        return {
          ok: true,
          outcome,
          revision: session.revision,
          generation: currentGenerationToken(session.committedDocument),
          dirty,
          ...(savedRevision !== undefined ? { savedRevision } : {}),
          // Host error text is never forwarded: it may embed file paths.
          ...(outcome === 'failed'
            ? { error: 'The project could not be written.' }
            : {}),
        }
      } finally {
        saveInFlight = false
      }
    },

    async snapshotProject(value: unknown): Promise<SnapshotProjectResult> {
      const baseRevision = parsePinnedBaseRevision(value)
      if (baseRevision === null) {
        return {
          ok: false,
          code: 'invalid-arguments',
          message: 'snapshot_project arguments are invalid.',
        }
      }
      const revision = session.revision
      const document = session.committedDocument
      if (baseRevision !== revision) {
        return {
          ok: false,
          code: 'stale-revision',
          message: 'Inspect the scene and retry with the current revision.',
        }
      }
      // Pin identity, generation and filename before awaiting the worker;
      // the snapshot always encodes this exact captured document.
      const generation = currentGenerationToken(document)
      const filename = projectFileName(document.name)
      let bytes: Uint8Array
      try {
        bytes = await encodeProjectArchiveAsync(
          document,
          options.projectArchiveEncode,
        )
      } catch {
        return {
          ok: false,
          code: 'snapshot-failed',
          message: 'The project could not be encoded as a native snapshot.',
        }
      }
      return {
        ok: true,
        revision,
        generation,
        filename,
        mediaType: 'application/zip',
        byteLength: bytes.length,
        bytes: bytesToBase64(bytes),
      }
    },

    createCheckpoint(value: unknown): CheckpointOperationResult {
      const request = parseCheckpointRecordRequest(value, ['name'])
      if (request === null || typeof request.name !== 'string') {
        return checkpointFailure(
          'invalid-arguments',
          'create_checkpoint accepts exactly { name } with a nonblank string.',
        )
      }
      try {
        return checkpointSuccess(session.createCheckpoint(request.name))
      } catch (error) {
        return checkpointErrorResult(error)
      }
    },

    listCheckpoints(): CheckpointListResult {
      const revision = session.revision
      const document = session.committedDocument
      return {
        ok: true,
        revision,
        generation: currentGenerationToken(document),
        checkpoints: session.listCheckpoints(),
        capacity: checkpointCapacityState(),
      }
    },

    restoreCheckpoint(value: unknown): CheckpointOperationResult {
      const request = parseCheckpointRecordRequest(value, [
        'baseRevision',
        'checkpointId',
      ])
      if (
        request === null ||
        typeof request.checkpointId !== 'string' ||
        request.checkpointId.trim().length === 0 ||
        typeof request.baseRevision !== 'number' ||
        !Number.isSafeInteger(request.baseRevision) ||
        request.baseRevision < 0
      ) {
        return checkpointFailure(
          'invalid-arguments',
          'restore_checkpoint accepts exactly { checkpointId, baseRevision } with a nonblank id and a non-negative safe-integer revision.',
        )
      }
      try {
        const restored = session.restoreCheckpoint(
          request.checkpointId,
          request.baseRevision,
        )
        return checkpointSuccess(restored.checkpoint, restored.applied)
      } catch (error) {
        return checkpointErrorResult(error)
      }
    },

    removeCheckpoint(value: unknown): CheckpointOperationResult {
      const request = parseCheckpointRecordRequest(value, ['checkpointId'])
      if (
        request === null ||
        typeof request.checkpointId !== 'string' ||
        request.checkpointId.trim().length === 0
      ) {
        return checkpointFailure(
          'invalid-arguments',
          'remove_checkpoint accepts exactly { checkpointId } with a nonblank id.',
        )
      }
      try {
        return checkpointSuccess(session.removeCheckpoint(request.checkpointId))
      } catch (error) {
        return checkpointErrorResult(error)
      }
    },

    async newProject(value: unknown): Promise<NewProjectResult> {
      // Exactly {baseRevision, template}: safe non-negative integer pin
      // plus a built-in template id. No path, destination or force keys.
      const parsed = ((): { baseRevision: number; template: NewProjectTemplate } | null => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          return null
        }
        const keys = Object.keys(value).sort()
        if (keys.length !== 2 || keys[0] !== 'baseRevision' || keys[1] !== 'template') {
          return null
        }
        const { baseRevision, template } = value as {
          baseRevision: unknown
          template: unknown
        }
        if (
          typeof baseRevision !== 'number' ||
          !Number.isSafeInteger(baseRevision) ||
          baseRevision < 0 ||
          !isProjectTemplateId(template)
        ) {
          return null
        }
        return { baseRevision, template }
      })()
      if (parsed === null) {
        return {
          ok: false,
          code: 'invalid-arguments',
          message: 'new_project arguments are invalid.',
        }
      }
      const { template } = parsed
      const revision = session.revision
      const document = session.committedDocument
      if (parsed.baseRevision !== revision) {
        return {
          ok: false,
          code: 'stale-revision',
          message: 'Inspect the scene and retry with the current revision.',
        }
      }
      const outcomeResult = (
        outcome: NewProjectOutcomeKind,
      ): NewProjectResult => {
        const baseline = readSaveBaseline()
        const savedRevision =
          outcome === 'created'
            ? session.revision
            : baseline?.savedRevision
        const dirty =
          baseline?.dirty ??
          (outcome === 'created'
            ? false
            : session.committedDocument !== document)
        return {
          ok: true,
          outcome,
          revision: session.revision,
          generation: currentGenerationToken(session.committedDocument),
          template,
          dirty,
          ...(savedRevision !== undefined ? { savedRevision } : {}),
          // Host error text is never forwarded: it may embed file paths.
          ...(outcome === 'failed'
            ? { error: 'The project could not be replaced.' }
            : {}),
        }
      }
      // An active edit gesture is never discarded silently. The host
      // lifecycle rechecks this behind its pending-save gate.
      if (session.isEditing) {
        return outcomeResult('busy')
      }
      if (options.replaceActiveProject === undefined) {
        return outcomeResult('unsupported-host')
      }
      let host: NewProjectHostOutcome
      try {
        host = await options.replaceActiveProject(template)
      } catch {
        host = { outcome: 'failed' }
      }
      const outcome: NewProjectOutcomeKind =
        host !== null &&
        typeof host === 'object' &&
        typeof host.outcome === 'string' &&
        NEW_PROJECT_OUTCOME_KINDS.has(host.outcome)
          ? host.outcome
          : 'failed'
      return outcomeResult(outcome)
    },

    async openProject(value: unknown): Promise<OpenProjectResult> {
      const invalid = (): OpenProjectResult => ({
        ok: false,
        code: 'invalid-arguments',
        message: 'open_project arguments are invalid.',
      })
      // Exactly {baseRevision} or {baseRevision, requestId}.
      const parsed = ((): {
        baseRevision: number
        requestId?: string
      } | null => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          return null
        }
        const keys = Object.keys(value).sort()
        const shapeOk =
          (keys.length === 1 && keys[0] === 'baseRevision') ||
          (keys.length === 2 &&
            keys[0] === 'baseRevision' &&
            keys[1] === 'requestId')
        if (!shapeOk) {
          return null
        }
        const { baseRevision, requestId } = value as {
          baseRevision: unknown
          requestId?: unknown
        }
        if (
          typeof baseRevision !== 'number' ||
          !Number.isSafeInteger(baseRevision) ||
          baseRevision < 0
        ) {
          return null
        }
        if (
          requestId !== undefined &&
          (typeof requestId !== 'string' ||
            requestId.length === 0 ||
            requestId.length > 128)
        ) {
          return null
        }
        return {
          baseRevision,
          ...(requestId !== undefined ? { requestId } : {}),
        }
      })()
      if (parsed === null) {
        return invalid()
      }

      const baselineNow = (): SaveBaselineState | null => readSaveBaseline()
      const resultFor = (
        outcome: OpenProjectOutcomeKind,
        requestId?: string,
        pinDocument?: ProjectDocument,
      ): OpenProjectResult => {
        const baseline = baselineNow()
        const savedRevision =
          outcome === 'opened' ? session.revision : baseline?.savedRevision
        const dirty =
          baseline?.dirty ??
          (outcome === 'opened'
            ? false
            : pinDocument !== undefined &&
              session.committedDocument !== pinDocument)
        return {
          ok: true,
          outcome,
          kind: 'open',
          revision: session.revision,
          generation: currentGenerationToken(session.committedDocument),
          dirty,
          ...(savedRevision !== undefined ? { savedRevision } : {}),
          ...(requestId !== undefined ? { requestId } : {}),
          // Host/decode error text is never forwarded: it may embed paths.
          ...(outcome === 'failed'
            ? { error: 'The project could not be opened.' }
            : {}),
        }
      }

      // Shared-slot view of the live request: pending/busy results carry
      // the owning kind regardless of which tool is polling/starting.
      const slotResult = (
        outcome: 'pending' | 'busy',
      ): OpenProjectResult => {
        const state = pickerState as PickerRequestState
        const base = resultFor(outcome, state.requestId, state.pinDocument)
        return { ...base, kind: state.kind } as unknown as OpenProjectResult
      }

      // Poll: any baseRevision is accepted; the pin guards only the start.
      // Either tool may poll any live request id (shared slot).
      if (parsed.requestId !== undefined) {
        if (pickerState === null || pickerState.requestId !== parsed.requestId) {
          return invalid()
        }
        if (pickerState.status === 'pending') {
          return slotResult('pending')
        }
        const terminal = pickerState.terminal as unknown as OpenProjectResult
        pickerState = null
        return terminal
      }

      // Start: a live or undelivered request rejects before anything else,
      // including a native GLB delivery holding the single picker slot.
      if (pickerState !== null) {
        return slotResult('busy')
      }
      if (exportDeliveryState !== null) {
        return {
          ...resultFor('busy', exportDeliveryState.requestId, session.committedDocument),
          kind: 'export',
        } as unknown as OpenProjectResult
      }
      const revision = session.revision
      const document = session.committedDocument
      if (parsed.baseRevision !== revision) {
        return {
          ok: false,
          code: 'stale-revision',
          message: 'Inspect the scene and retry with the current revision.',
        }
      }
      if (session.isEditing) {
        return resultFor('busy', undefined, document)
      }
      let savePending = false
      try {
        savePending = options.isSavePending?.() === true
      } catch {
        savePending = false
      }
      if (savePending) {
        return resultFor('busy', undefined, document)
      }
      if (
        options.openProjectFile === undefined ||
        options.commitOpenedProject === undefined
      ) {
        return resultFor('unsupported-host', undefined, document)
      }
      if (baselineNow()?.dirty ?? false) {
        return resultFor('confirmation-required', undefined, document)
      }

      pickerCounter += 1
      const requestId = `open-${pickerCounter}`
      const state: PickerRequestState = {
        kind: 'open',
        requestId,
        pinGeneration: currentGenerationToken(document),
        pinDocument: document,
        status: 'pending',
      }
      pickerState = state

      const settle = async (
        pick: OpenProjectPick | null | 'error',
      ): Promise<void> => {
        if (pickerState !== state) {
          return
        }
        const finish = (
          outcome: OpenProjectOutcomeKind,
          restore: boolean,
        ): void => {
          if (restore) {
            try {
              void options.restoreProjectDestination?.()
            } catch {
              // Best-effort: the outcome itself is unaffected.
            }
          }
          state.status = 'terminal'
          state.terminal = resultFor(outcome, requestId, state.pinDocument)
        }
        if (pick === 'error') {
          // The picker threw before any bytes were read: no destination
          // was remembered, so there is nothing to restore.
          finish('failed', false)
          return
        }
        if (pick === null) {
          finish('canceled', false)
          return
        }
        // Bytes were read: the picked file is now the remembered
        // destination. Every non-opened terminal restores the previous
        // one so a discarded pick cannot strand the save target.
        if (currentGenerationToken(session.committedDocument) !== state.pinGeneration) {
          finish('stale', true)
          return
        }
        let picked: ProjectDocument
        try {
          // Decode off the UI thread through the bundled archive worker; the
          // same untrusted-archive validation runs there before the document
          // returns here for the synchronous commit guards below.
          picked = await decodeProjectArchiveAsync(pick.bytes)
        } catch {
          if (pickerState === state) {
            finish('failed', true)
          }
          return
        }
        if (pickerState !== state) {
          return
        }
        // The decode is asynchronous: recheck the captured generation before
        // touching the replacement path so a project swap during decode can
        // never commit the late pick over the new project.
        if (currentGenerationToken(session.committedDocument) !== state.pinGeneration) {
          finish('stale', true)
          return
        }
        if (session.isEditing) {
          finish('busy', true)
          return
        }
        if (baselineNow()?.dirty ?? false) {
          finish('confirmation-required', true)
          return
        }
        let commit: OpenCommitOutcome
        try {
          commit = options.commitOpenedProject!(picked)
        } catch {
          commit = { outcome: 'failed' }
        }
        const commitOutcome =
          commit !== null &&
          typeof commit === 'object' &&
          (commit.outcome === 'opened' ||
            commit.outcome === 'confirmation-required' ||
            commit.outcome === 'failed')
            ? commit.outcome
            : 'failed'
        finish(commitOutcome, commitOutcome !== 'opened')
      }

      let pickPromise: Promise<OpenProjectPick | null>
      try {
        pickPromise = Promise.resolve(options.openProjectFile!(requestId))
      } catch {
        pickPromise = Promise.reject(new Error('picker failed'))
      }
      pickPromise.then(
        (pick) => settle(pick).catch(() => undefined),
        () => settle('error').catch(() => undefined),
      )
      return resultFor('pending', requestId, document)
    },

    async importModel(value: unknown): Promise<ImportModelResult> {
      const invalid = (): ImportModelResult => ({
        ok: false,
        code: 'invalid-arguments',
        message: 'import_model arguments are invalid.',
      })
      const parsed = ((): {
        baseRevision: number
        requestId?: string
      } | null => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          return null
        }
        const keys = Object.keys(value).sort()
        const shapeOk =
          (keys.length === 1 && keys[0] === 'baseRevision') ||
          (keys.length === 2 &&
            keys[0] === 'baseRevision' &&
            keys[1] === 'requestId')
        if (!shapeOk) {
          return null
        }
        const { baseRevision, requestId } = value as {
          baseRevision: unknown
          requestId?: unknown
        }
        if (
          typeof baseRevision !== 'number' ||
          !Number.isSafeInteger(baseRevision) ||
          baseRevision < 0
        ) {
          return null
        }
        if (
          requestId !== undefined &&
          (typeof requestId !== 'string' ||
            requestId.length === 0 ||
            requestId.length > 128)
        ) {
          return null
        }
        return {
          baseRevision,
          ...(requestId !== undefined ? { requestId } : {}),
        }
      })()
      if (parsed === null) {
        return invalid()
      }

      const importResultFor = (
        outcome: ImportModelOutcomeKind,
        requestId?: string,
        extra: {
          rootId?: string
          counts?: ImportModelCounts
          warnings?: string[]
          totalWarnings?: number
          missingResources?: string[]
        } = {},
      ): ImportModelResult => {
        const baseline = readSaveBaseline()
        return {
          ok: true,
          outcome,
          kind: 'import',
          revision: session.revision,
          generation: currentGenerationToken(session.committedDocument),
          dirty: baseline?.dirty ?? session.committedDocument !== pickerPinDoc,
          ...(baseline?.savedRevision !== undefined
            ? { savedRevision: baseline.savedRevision }
            : {}),
          ...(requestId !== undefined ? { requestId } : {}),
          ...extra,
          ...(outcome === 'failed'
            ? { error: 'The model could not be imported.' }
            : {}),
        }
      }
      // Pin document for the dirty fallback (set at launch below).
      let pickerPinDoc: ProjectDocument = session.committedDocument

      const slotResult = (
        outcome: 'pending' | 'busy',
      ): ImportModelResult => {
        const state = pickerState as PickerRequestState
        pickerPinDoc = state.pinDocument
        const base = importResultFor(outcome, state.requestId)
        return { ...base, kind: state.kind } as unknown as ImportModelResult
      }

      if (parsed.requestId !== undefined) {
        if (pickerState === null || pickerState.requestId !== parsed.requestId) {
          return invalid()
        }
        if (pickerState.status === 'pending') {
          return slotResult('pending')
        }
        const terminal = pickerState.terminal as unknown as ImportModelResult
        pickerState = null
        return terminal
      }

      if (pickerState !== null) {
        return slotResult('busy')
      }
      if (exportDeliveryState !== null) {
        return {
          ...importResultFor('busy', exportDeliveryState.requestId),
          kind: 'export',
        } as unknown as ImportModelResult
      }
      const revision = session.revision
      const document = session.committedDocument
      pickerPinDoc = document
      if (parsed.baseRevision !== revision) {
        return {
          ok: false,
          code: 'stale-revision',
          message: 'Inspect the scene and retry with the current revision.',
        }
      }
      if (session.isEditing) {
        return importResultFor('busy')
      }
      let savePending = false
      try {
        savePending = options.isSavePending?.() === true
      } catch {
        savePending = false
      }
      if (savePending) {
        return importResultFor('busy')
      }
      if (options.importModelFile === undefined) {
        return importResultFor('unsupported-host')
      }
      // No dirty gate: appending preserves current work, including edits
      // that land while the picker is open.

      pickerCounter += 1
      const requestId = `import-${pickerCounter}`
      const state: PickerRequestState = {
        kind: 'import',
        requestId,
        pinGeneration: currentGenerationToken(document),
        pinDocument: document,
        status: 'pending',
      }
      pickerState = state

      const settleImport = async (
        pick: PickedModelFiles | null | 'error',
      ): Promise<void> => {
        if (pickerState !== state) {
          return
        }
        const finish = (
          outcome: ImportModelOutcomeKind,
          extra: {
            rootId?: string
            counts?: ImportModelCounts
            warnings?: string[]
            totalWarnings?: number
            missingResources?: string[]
          } = {},
        ): void => {
          pickerPinDoc = state.pinDocument
          state.status = 'terminal'
          state.terminal = importResultFor(outcome, requestId, extra)
        }
        if (pick === 'error') {
          finish('failed')
          return
        }
        if (pick === null) {
          finish('canceled')
          return
        }
        if (
          currentGenerationToken(session.committedDocument) !==
          state.pinGeneration
        ) {
          finish('stale')
          return
        }
        importCounter += 1
        const files: GltfImportFile[] = pick.files.map((file) => ({
          name: file.name,
          size: file.bytes.byteLength,
          arrayBuffer: async () => {
            const buffer = new ArrayBuffer(file.bytes.byteLength)
            new Uint8Array(buffer).set(file.bytes)
            return buffer
          },
        }))
        let result: Awaited<ReturnType<typeof importModelFiles>>
        try {
          result = await importModelFiles(files, {
            idPrefix: `import-${importCounter}`,
          })
        } catch {
          finish('failed')
          return
        }
        // The picker/import may have taken time: re-guard immediately
        // before appending. Generation still pins the guard; revision may
        // have advanced (append onto the latest document is intended).
        if (pickerState !== state) {
          return
        }
        if (
          currentGenerationToken(session.committedDocument) !==
          state.pinGeneration
        ) {
          finish('stale')
          return
        }
        if (!result.ok) {
          const missingResources = result.missingResources
            .map(importBasename)
            .filter((name) => name.length > 0)
            .slice(0, MAX_IMPORT_WARNINGS)
          finish('failed', {
            ...(missingResources.length > 0 ? { missingResources } : {}),
          })
          return
        }
        if (session.isEditing) {
          finish('busy')
          return
        }
        const model = result.model
        const next = appendImportedModel(session.committedDocument, model)
        let applied: boolean
        try {
          applied = session.apply(() => next)
        } catch {
          finish('failed')
          return
        }
        if (!applied) {
          finish('failed')
          return
        }
        const { warnings, totalWarnings } = boundImportWarnings(model.warnings)
        const faces = model.parts.reduce(
          (total, part) => total + part.mesh.faces.length,
          0,
        )
        finish('imported', {
          rootId: model.rootGroupId,
          counts: {
            parts: model.parts.length,
            groups: model.groups.length,
            faces,
            textures: model.textures.length,
            materials: model.materials.length,
          },
          warnings,
          totalWarnings,
        })
      }

      let pickPromise: Promise<PickedModelFiles | null>
      try {
        pickPromise = Promise.resolve(options.importModelFile!(requestId))
      } catch {
        pickPromise = Promise.reject(new Error('picker failed'))
      }
      pickPromise.then(
        (pick) => {
          void settleImport(pick)
        },
        () => {
          void settleImport('error')
        },
      )
      return importResultFor('pending', requestId)
    },

    async insertComponent(value: unknown): Promise<InsertComponentResult> {
      const invalid = (): InsertComponentResult => ({
        ok: false,
        code: 'invalid-arguments',
        message: 'insert_component arguments are invalid.',
      })
      const parsed = ((): {
        baseRevision: number
        requestId?: string
      } | null => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          return null
        }
        const keys = Object.keys(value).sort()
        const shapeOk =
          (keys.length === 1 && keys[0] === 'baseRevision') ||
          (keys.length === 2 &&
            keys[0] === 'baseRevision' &&
            keys[1] === 'requestId')
        if (!shapeOk) {
          return null
        }
        const { baseRevision, requestId } = value as {
          baseRevision: unknown
          requestId?: unknown
        }
        if (
          typeof baseRevision !== 'number' ||
          !Number.isSafeInteger(baseRevision) ||
          baseRevision < 0
        ) {
          return null
        }
        if (
          requestId !== undefined &&
          (typeof requestId !== 'string' ||
            requestId.length === 0 ||
            requestId.length > 128)
        ) {
          return null
        }
        return {
          baseRevision,
          ...(requestId !== undefined ? { requestId } : {}),
        }
      })()
      if (parsed === null) {
        return invalid()
      }

      let insertPinDoc: ProjectDocument = session.committedDocument
      const insertResultFor = (
        outcome: InsertComponentOutcomeKind,
        requestId?: string,
        extra: {
          rootId?: string
          counts?: ImportModelCounts
          warnings?: InsertComponentWarning[]
          totalWarnings?: number
          reason?: InsertComponentRejectReason
        } = {},
      ): InsertComponentResult => {
        const baseline = readSaveBaseline()
        return {
          ok: true,
          outcome,
          kind: 'component',
          revision: session.revision,
          generation: currentGenerationToken(session.committedDocument),
          dirty:
            baseline?.dirty ??
            session.committedDocument !== insertPinDoc,
          ...(baseline?.savedRevision !== undefined
            ? { savedRevision: baseline.savedRevision }
            : {}),
          ...(requestId !== undefined ? { requestId } : {}),
          ...extra,
          ...(outcome === 'failed'
            ? { error: 'The component could not be inserted.' }
            : {}),
        }
      }

      const slotResult = (
        outcome: 'pending' | 'busy',
      ): InsertComponentResult => {
        const state = pickerState as PickerRequestState
        insertPinDoc = state.pinDocument
        const base = insertResultFor(outcome, state.requestId)
        return { ...base, kind: state.kind } as unknown as InsertComponentResult
      }

      if (parsed.requestId !== undefined) {
        if (pickerState === null || pickerState.requestId !== parsed.requestId) {
          return invalid()
        }
        if (pickerState.status === 'pending') {
          return slotResult('pending')
        }
        const terminal = pickerState.terminal as unknown as InsertComponentResult
        pickerState = null
        return terminal
      }

      if (pickerState !== null) {
        return slotResult('busy')
      }
      if (exportDeliveryState !== null) {
        return {
          ...insertResultFor('busy', exportDeliveryState.requestId),
          kind: 'export',
        } as unknown as InsertComponentResult
      }
      const revision = session.revision
      const document = session.committedDocument
      insertPinDoc = document
      if (parsed.baseRevision !== revision) {
        return {
          ok: false,
          code: 'stale-revision',
          message: 'Inspect the scene and retry with the current revision.',
        }
      }
      if (session.isEditing) {
        return insertResultFor('busy')
      }
      let savePending = false
      try {
        savePending = options.isSavePending?.() === true
      } catch {
        savePending = false
      }
      if (savePending) {
        return insertResultFor('busy')
      }
      if (options.insertComponentFile === undefined) {
        return insertResultFor('unsupported-host')
      }
      // No dirty gate: appending preserves current work.

      pickerCounter += 1
      const requestId = `component-${pickerCounter}`
      const state: PickerRequestState = {
        kind: 'component',
        requestId,
        pinGeneration: currentGenerationToken(document),
        pinDocument: document,
        status: 'pending',
      }
      pickerState = state

      const settleInsert = (
        pick: Uint8Array | null | 'error',
      ): void => {
        if (pickerState !== state) {
          return
        }
        const finish = (
          outcome: InsertComponentOutcomeKind,
          extra: {
            rootId?: string
            counts?: ImportModelCounts
            warnings?: InsertComponentWarning[]
            totalWarnings?: number
            reason?: InsertComponentRejectReason
          } = {},
        ): void => {
          insertPinDoc = state.pinDocument
          state.status = 'terminal'
          state.terminal = insertResultFor(outcome, requestId, extra)
        }
        if (pick === 'error') {
          finish('failed')
          return
        }
        if (pick === null) {
          finish('canceled')
          return
        }
        if (
          currentGenerationToken(session.committedDocument) !==
          state.pinGeneration
        ) {
          finish('stale')
          return
        }
        let source: ProjectDocument
        try {
          source = decodeProjectArchive(pick)
        } catch {
          finish('failed')
          return
        }
        if (source.clips.length > 0) {
          finish('failed', { reason: 'has-clips' })
          return
        }
        if (source.sharedRig !== undefined) {
          finish('failed', { reason: 'has-shared-rig' })
          return
        }
        if (
          source.textures.some(
            (texture) =>
              (texture as { layout?: { locked?: boolean } }).layout?.locked ===
              true,
          )
        ) {
          finish('failed', { reason: 'locked-layout' })
          return
        }
        if (session.isEditing) {
          finish('busy')
          return
        }
        insertCounter += 1
        const remapped = remapComponentDocument(
          session.committedDocument,
          source,
          `component-${insertCounter}`,
        )
        const next = appendImportedModel(session.committedDocument, {
          rootGroupId: remapped.rootId,
          groups: remapped.groups,
          parts: remapped.parts,
          textures: remapped.textures,
          materials: remapped.materials,
          ...(remapped.assetExtras === undefined
            ? {}
            : { assetExtras: remapped.assetExtras }),
          warnings: [],
        } as unknown as Parameters<typeof appendImportedModel>[1])
        if (validateProjectDocument(next).length > 0) { 
          finish('failed')
          return
        }
        let applied: boolean
        try {
          applied = session.apply(() => next)
        } catch {
          finish('failed')
          return
        }
        if (!applied) {
          finish('failed')
          return
        }
        const warnings = remapped.warnings
          .slice(0, MAX_IMPORT_WARNINGS)
          .map((warning) => ({
            kind: warning.kind,
            message: sanitizeImportText(
              `asset profile "${warning.assetId}" stripped under the component wrapper`,
            ).slice(0, MAX_WARNING_CHARS),
          }))
        finish('inserted', {
          rootId: remapped.rootId,
          counts: remapped.counts,
          warnings,
          totalWarnings: remapped.warnings.length,
        })
      }

      let pickPromise: Promise<Uint8Array | null>
      try {
        pickPromise = Promise.resolve(options.insertComponentFile!(requestId))
      } catch {
        pickPromise = Promise.reject(new Error('picker failed'))
      }
      pickPromise.then(
        (pick) => settleInsert(pick),
        () => settleInsert('error'),
      )
      return insertResultFor('pending', requestId)
    },

    async assignNormalMap(value: unknown): Promise<AssignNormalMapResult> {
      const invalid = (): AssignNormalMapResult => ({
        ok: false,
        code: 'invalid-arguments',
        message: 'assign_normal_map arguments are invalid.',
      })
      type ParsedAssign =
        | { mode: 'poll'; baseRevision: number; requestId: string }
        | {
            mode: 'start'
            baseRevision: number
            textureId: string
            directXInput?: boolean
            strength?: number
            enabled?: boolean
          }
      const parsed = ((): ParsedAssign | null => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          return null
        }
        const record = value as Record<string, unknown>
        const keys = Object.keys(record)
        const baseRevision = record.baseRevision
        if (
          typeof baseRevision !== 'number' ||
          !Number.isSafeInteger(baseRevision) ||
          baseRevision < 0
        ) {
          return null
        }
        if (keys.includes('requestId')) {
          const keysOk =
            keys.length === 2 && keys.includes('baseRevision')
          const requestId = record.requestId
          if (
            !keysOk ||
            typeof requestId !== 'string' ||
            requestId.length === 0 ||
            requestId.length > 128
          ) {
            return null
          }
          return { mode: 'poll', baseRevision, requestId }
        }
        const allowed = new Set([
          'baseRevision',
          'textureId',
          'directXInput',
          'strength',
          'enabled',
        ])
        if (
          !keys.includes('textureId') ||
          keys.some((key) => !allowed.has(key))
        ) {
          return null
        }
        const textureId = record.textureId
        if (
          typeof textureId !== 'string' ||
          textureId.trim().length === 0
        ) {
          return null
        }
        const { directXInput, strength, enabled } = record
        if (directXInput !== undefined && typeof directXInput !== 'boolean') {
          return null
        }
        if (
          strength !== undefined &&
          (typeof strength !== 'number' ||
            !Number.isFinite(strength) ||
            strength < 0 ||
            strength > 4)
        ) {
          return null
        }
        if (enabled !== undefined && typeof enabled !== 'boolean') {
          return null
        }
        return {
          mode: 'start',
          baseRevision,
          textureId,
          ...(directXInput !== undefined ? { directXInput } : {}),
          ...(strength !== undefined ? { strength } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
        }
      })()
      if (parsed === null) {
        return invalid()
      }

      let assignPinDoc: ProjectDocument = session.committedDocument
      const assignResultFor = (
        outcome: AssignNormalMapOutcomeKind,
        requestId?: string,
        extra: {
          textureId?: string
          width?: number
          height?: number
          directXInput?: boolean
          strength?: number
          enabled?: boolean
          error?: string
        } = {},
      ): AssignNormalMapResult => {
        const baseline = readSaveBaseline()
        return {
          ok: true,
          outcome,
          kind: 'normal-map',
          revision: session.revision,
          generation: currentGenerationToken(session.committedDocument),
          dirty:
            baseline?.dirty ??
            session.committedDocument !== assignPinDoc,
          ...(baseline?.savedRevision !== undefined
            ? { savedRevision: baseline.savedRevision }
            : {}),
          ...(requestId !== undefined ? { requestId } : {}),
          ...extra,
          ...(outcome === 'failed' && extra.error === undefined
            ? { error: 'The normal map could not be assigned.' }
            : {}),
        }
      }

      const slotResult = (
        outcome: 'pending' | 'busy',
      ): AssignNormalMapResult => {
        const state = pickerState as PickerRequestState
        assignPinDoc = state.pinDocument
        const base = assignResultFor(outcome, state.requestId)
        return { ...base, kind: state.kind } as unknown as AssignNormalMapResult
      }

      if (parsed.mode === 'poll') {
        if (pickerState === null || pickerState.requestId !== parsed.requestId) {
          return invalid()
        }
        if (pickerState.status === 'pending') {
          return slotResult('pending')
        }
        const terminal = pickerState.terminal as unknown as AssignNormalMapResult
        pickerState = null
        return terminal
      }

      if (pickerState !== null) {
        return slotResult('busy')
      }
      if (exportDeliveryState !== null) {
        return {
          ...assignResultFor('busy', exportDeliveryState.requestId),
          kind: 'export',
        } as unknown as AssignNormalMapResult
      }
      const revision = session.revision
      const document = session.committedDocument
      assignPinDoc = document
      if (parsed.baseRevision !== revision) {
        return {
          ok: false,
          code: 'stale-revision',
          message: 'Inspect the scene and retry with the current revision.',
        }
      }
      if (session.isEditing) {
        return assignResultFor('busy')
      }
      let savePending = false
      try {
        savePending = options.isSavePending?.() === true
      } catch {
        savePending = false
      }
      if (savePending) {
        return assignResultFor('busy')
      }
      if (options.assignNormalMapFile === undefined) {
        return assignResultFor('unsupported-host')
      }
      // Pin the target page before the picker opens: unknown pages and
      // pages shared with hidden/locked parts fail here, picker-free,
      // so the previous layer is never at risk.
      let pin: NormalMapCommitPin
      try {
        pin = pinNormalMapCommit({
          document,
          textureId: parsed.textureId,
          revision,
          generation: session.generation,
          viewState: getPartViewState?.(),
        })
      } catch (error) {
        return assignResultFor('failed', undefined, {
          textureId: parsed.textureId,
          error: (error instanceof Error ? error.message : String(error))
            .replace(/[\u0000-\u001f\u007f]/g, ' ')
            .slice(0, 300),
        })
      }
      const startOptions = {
        directXInput: parsed.directXInput,
        strength: parsed.strength,
        enabled: parsed.enabled,
      }

      pickerCounter += 1
      const requestId = `normal-map-${pickerCounter}`
      const state: PickerRequestState = {
        kind: 'normal-map',
        requestId,
        pinGeneration: currentGenerationToken(document),
        pinDocument: document,
        status: 'pending',
      }
      pickerState = state

      const settleAssign = (
        pick: PickedNormalMapPng | null | 'error',
      ): void => {
        if (pickerState !== state) {
          return
        }
        const finish = (
          outcome: AssignNormalMapOutcomeKind,
          extra: {
            textureId?: string
            width?: number
            height?: number
            directXInput?: boolean
            strength?: number
            enabled?: boolean
            error?: string
          } = {},
        ): void => {
          assignPinDoc = state.pinDocument
          state.status = 'terminal'
          state.terminal = assignResultFor(outcome, requestId, extra)
        }
        if (pick === 'error') {
          finish('failed')
          return
        }
        if (pick === null) {
          finish('canceled')
          return
        }
        // Extension gate before any decode: the display name is only
        // ever checked here, never forwarded to the caller.
        const displayName = pick.filename.split(/[\\/]/).pop() ?? ''
        if (
          !displayName.toLowerCase().endsWith('.png') ||
          !(pick.bytes instanceof Uint8Array) ||
          pick.bytes.length === 0
        ) {
          finish('failed', {
            textureId: parsed.textureId,
            error: 'The selected file is not a PNG image.',
          })
          return
        }
        if (
          currentGenerationToken(session.committedDocument) !==
            state.pinGeneration ||
          session.generation !== pin.generation ||
          session.revision !== pin.revision
        ) {
          finish('stale', { textureId: parsed.textureId })
          return
        }
        if (session.isEditing) {
          finish('busy', { textureId: parsed.textureId })
          return
        }
        // The shared pinned Paint handler re-verifies revision,
        // generation, target page and shared locks inside the single
        // session.apply, and validates the PNG (8-bit RGB/RGBA, exact
        // page dimensions, DirectX green inversion only on request).
        const handlers = createNormalMapSessionHandlers(session, () =>
          getPartViewState?.(),
        )
        const failure = handlers.onAssignNormalMap(pin, pick.bytes, {
          directXInput: startOptions.directXInput,
          strength: startOptions.strength,
          enabled: startOptions.enabled,
        })
        if (failure !== null) {
          const staleFailure = failure.includes('stale selection')
          finish(staleFailure ? 'stale' : 'failed', {
            textureId: parsed.textureId,
            ...(staleFailure
              ? {}
              : {
                  error: failure
                    .replace(/[\u0000-\u001f\u007f]/g, ' ')
                    .slice(0, 300),
                }),
          })
          return
        }
        const layer = session.committedDocument.textures.find(
          (texture) => texture.id === parsed.textureId,
        )?.normalMap
        finish('assigned', {
          textureId: parsed.textureId,
          width: layer?.width,
          height: layer?.height,
          directXInput: startOptions.directXInput ?? false,
          strength: layer?.strength,
          enabled: layer?.enabled,
        })
      }

      let pickPromise: Promise<PickedNormalMapPng | null>
      try {
        pickPromise = Promise.resolve(options.assignNormalMapFile!(requestId))
      } catch {
        pickPromise = Promise.reject(new Error('picker failed'))
      }
      pickPromise.then(
        (pick) => settleAssign(pick),
        () => settleAssign('error'),
      )
      return assignResultFor('pending', requestId, {
        textureId: parsed.textureId,
      })
    },

    execute(value: unknown): EditBatchResult {
      if (isEditBatchTransactionEnvelope(value)) {
        return executeTransaction(value)
      }
      const schemaIssues = validateEditBatch(value)
      if (schemaIssues.length > 0) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: schemaIssues,
        }
      }

      const batch = value as EditBatchRequest

      if (batch.baseRevision !== session.revision) {
        return {
          ok: false,
          code: 'stale-revision',
          revision: session.revision,
          issues: [],
        }
      }

      if (session.isEditing) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            issue(
              'editor-busy',
              '$',
              null,
              '$',
              'the editor is busy with an active transaction',
            ),
          ],
        }
      }

      if (
        batch.previewDigest !== undefined
        && previewDigestFor(session.generation, batch.baseRevision, batch.commands)
          !== batch.previewDigest
      ) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            issue(
              'digest-mismatch',
              'previewDigest',
              null,
              'previewDigest',
              'preview digest does not match generation, revision and commands; re-preview before committing',
            ),
          ],
        }
      }

      const weldIndex = batch.commands.findIndex(
        (command) => command.type === 'weld-parts',
      )
      if (weldIndex >= 0) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            issue(
              'weld-async-required',
              `commands[${weldIndex}].type`,
              weldIndex,
              'type',
              'weld-parts requires the asynchronous desktop execution path (executeAsync through desktop apply_edits); the synchronous API cannot run the cancellable Weld worker',
            ),
          ],
        }
      }

      const newCommands = usesNewCommand(batch.commands)
      // Capture the session-only view state once for the synchronous
      // batch; each command resolves its target against the working
      // document as planning advances.
      const partViewState =
        getPartViewState?.() ?? EMPTY_PART_VIEW_STATE
      const beforeDocument = session.document
      let planned: PlannedBatch
      try {
        planned = planBatch(
          beforeDocument,
          batch.commands,
          batch.baseRevision,
          partViewState,
        )
      } catch (error) {
        if (error instanceof EditPlanError) {
          return {
            ok: false,
            code: 'invalid-batch',
            revision: session.revision,
            issues: [error.issue],
          }
        }

        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            newCommands
              ? issue('edit-failed', '$', null, '$', 'failed to plan the edit batch')
              : issue(
                  'invalid-paint-region',
                  '$',
                  null,
                  '$',
                  error instanceof Error
                    ? error.message
                    : 'failed to plan the edit batch',
                ),
          ],
        }
      }

      let applied = false
      try {
        applied = session.apply(() => planned.document)
      } catch (error) {
        if (error instanceof EditPlanError) {
          return {
            ok: false,
            code: 'invalid-batch',
            revision: session.revision,
            issues: [error.issue],
          }
        }
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            newCommands
              ? issue('edit-failed', '$', null, '$', 'failed to apply the edit batch')
              : issue(
                  'invalid-paint-region',
                  '$',
                  null,
                  '$',
                  error instanceof Error
                    ? error.message
                    : 'failed to apply the edit batch',
                ),
          ],
        }
      }

      const success: EditBatchResult = {
        ok: true,
        revision: session.revision,
        affected: applied
          ? affectedIds(planned.affected)
          : { partIds: [], faceIds: [] },
        label: batch.label ?? null,
      }
      if (batch.includeCompactResult === true && success.ok) {
        success.compact = compactEditResult(
          beforeDocument,
          session.committedDocument,
          session.revision,
        )
      }
      return success
    },

    async executeAsync(
      value: unknown,
      execution: LiveEditorExecutionContext = {},
    ): Promise<EditBatchResult> {
      if (isEditBatchTransactionEnvelope(value)) {
        return executeTransaction(value, execution)
      }
      const schemaIssues = validateEditBatch(value)
      if (schemaIssues.length > 0) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: schemaIssues,
        }
      }

      const batch = value as EditBatchRequest

      if (batch.baseRevision !== session.revision) {
        return {
          ok: false,
          code: 'stale-revision',
          revision: session.revision,
          issues: [],
        }
      }

      if (session.isEditing) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            issue(
              'editor-busy',
              '$',
              null,
              '$',
              'the editor is busy with an active transaction',
            ),
          ],
        }
      }

      if (
        batch.previewDigest !== undefined
        && previewDigestFor(session.generation, batch.baseRevision, batch.commands)
          !== batch.previewDigest
      ) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            issue(
              'digest-mismatch',
              'previewDigest',
              null,
              'previewDigest',
              'preview digest does not match generation, revision and commands; re-preview before committing',
            ),
          ],
        }
      }

      const now = options.now ?? Date.now
      const capturedRevision = session.revision
      const capturedDocument = session.document
      const capturedGeneration = options.getProjectGeneration?.()
      const partViewState = getPartViewState?.() ?? EMPTY_PART_VIEW_STATE
      const newCommands = usesNewCommand(batch.commands)
      const gateRecords: WeldGateRecord[] = []

      let planned: PlannedBatch
      try {
        planned = await planBatchAsync(
          capturedDocument,
          batch.commands,
          batch.baseRevision,
          partViewState,
          {
            signal: execution.signal,
            deadlineAt: execution.deadlineAt,
            now,
            timeoutMs: options.weld?.timeoutMs,
          },
          options.weld,
          gateRecords,
        )
      } catch (error) {
        if (error instanceof EditPlanError) {
          return {
            ok: false,
            code: 'invalid-batch',
            revision: session.revision,
            issues: [error.issue],
          }
        }
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            newCommands
              ? issue('edit-failed', '$', null, '$', 'failed to plan the edit batch')
              : issue(
                  'invalid-paint-region',
                  '$',
                  null,
                  '$',
                  error instanceof Error
                    ? error.message
                    : 'failed to plan the edit batch',
                ),
          ],
        }
      }

      // Commit gate: no await from here to `session.apply`, so the binding
      // checks and the single publication are one synchronous step. Order:
      // request grant, project generation, deadline, cancellation, editor
      // transaction state, revision/snapshot, then lock/visibility.
      const staleResult = (): EditBatchResult => ({
        ok: false,
        code: 'stale-revision',
        revision: session.revision,
        issues: [],
      })
      if (execution.isCurrent !== undefined && !execution.isCurrent()) {
        return staleResult()
      }
      if (
        capturedGeneration !== undefined &&
        options.getProjectGeneration?.() !== capturedGeneration
      ) {
        return staleResult()
      }
      if (
        execution.deadlineAt !== undefined &&
        now() > execution.deadlineAt
      ) {
        const weldIndex = batch.commands.findIndex(
          (command) => command.type === 'weld-parts',
        )
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            weldIndex >= 0
              ? issue(
                  'weld-timeout',
                  `commands[${weldIndex}]`,
                  weldIndex,
                  'type',
                  'Weld exceeded the request deadline; nothing was applied',
                )
              : issue(
                  'weld-timeout',
                  '$',
                  null,
                  '$',
                  'the edit batch exceeded the request deadline; nothing was applied',
                ),
          ],
        }
      }
      if (execution.signal?.aborted) {
        const weldIndex = batch.commands.findIndex(
          (command) => command.type === 'weld-parts',
        )
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            weldIndex >= 0
              ? issue(
                  'weld-cancelled',
                  `commands[${weldIndex}]`,
                  weldIndex,
                  'type',
                  'Weld was cancelled before it committed; nothing was applied',
                )
              : issue(
                  'weld-cancelled',
                  '$',
                  null,
                  '$',
                  'the edit batch was cancelled before it committed; nothing was applied',
                ),
          ],
        }
      }
      if (session.isEditing) {
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            issue(
              'editor-busy',
              '$',
              null,
              '$',
              'the editor is busy with an active transaction',
            ),
          ],
        }
      }
      if (
        session.revision !== capturedRevision ||
        session.document !== capturedDocument
      ) {
        return staleResult()
      }
      if (gateRecords.length > 0) {
        const freshViewState = getPartViewState?.() ?? partViewState
        for (const record of gateRecords) {
          const gateIssueValue = weldGateIssue(record, freshViewState)
          if (gateIssueValue !== null) {
            return {
              ok: false,
              code: 'invalid-batch',
              revision: session.revision,
              issues: [gateIssueValue],
            }
          }
        }
      }

      let applied = false
      try {
        applied = session.apply(() => planned.document)
      } catch (error) {
        if (error instanceof EditPlanError) {
          return {
            ok: false,
            code: 'invalid-batch',
            revision: session.revision,
            issues: [error.issue],
          }
        }
        return {
          ok: false,
          code: 'invalid-batch',
          revision: session.revision,
          issues: [
            newCommands
              ? issue('edit-failed', '$', null, '$', 'failed to apply the edit batch')
              : issue(
                  'invalid-paint-region',
                  '$',
                  null,
                  '$',
                  error instanceof Error
                    ? error.message
                    : 'failed to apply the edit batch',
                ),
          ],
        }
      }

      const success: EditBatchResult = {
        ok: true,
        revision: session.revision,
        affected: applied
          ? affectedIds(planned.affected)
          : { partIds: [], faceIds: [] },
        label: batch.label ?? null,
      }
      if (batch.includeCompactResult === true && success.ok) {
        success.compact = compactEditResult(
          capturedDocument,
          session.committedDocument,
          session.revision,
        )
      }
      return success
    },
  }
  return api
}

/**
 * Publish an API on a host object, by default the global object. Returns a
 * cleanup that removes the property only if it still refers to `api`.
 */
export function installLiveEditorApi(
  api: LiveEditorApi,
  host: LiveEditorApiHost = globalThis as unknown as LiveEditorApiHost,
): () => void {
  host[LIVE_EDITOR_API_PROPERTY] = api

  return () => {
    if (host[LIVE_EDITOR_API_PROPERTY] === api) {
      delete host[LIVE_EDITOR_API_PROPERTY]
    }
  }
}
