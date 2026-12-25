import AutoBone from './ui/AutoBone'
import { rigBody } from './editor/autoBone'
import { applyChainPair } from './editor/chainPreset'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { APP_ID, APP_NAME } from './appInfo'
import type {
  NamedCameraRecord,
  PartRecord,
  ProjectDocument,
  ProjectPresentationPatch,
  Quaternion,
  Rgba,
  Vec3,
} from './editor/document'
import {
  createGroup,
  findLayoutViolations,
  namedCameras,
  patchProjectPresentation,
} from './editor/document'
import {
  canTransformNode,
  editableBlockReason,
  groupHasLockedPart,
  isFacePaintable,
  isPartEditable,
  isPartHidden,
  isPartLocked,
  type PartViewState,
} from './editor/editability'
import {
  duplicatePart,
  duplicateAlongAxis,
  duplicateAlongAxisExpansion,
  MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES,
  MAX_DUPLICATE_ALONG_AXIS_TOTAL,
  mirrorCounterpart,
  type MirrorAxis,
} from './editor/copyPart'
import {
  describeRepeatAvailability,
  executeRepeatAction,
  initialRepeatState,
  recordRepeatAction,
  repeatCommandEntry,
  syncRepeatGeneration,
  type RepeatRecordState,
} from './editor/repeatLastAction'
import { confirmDeleteGroupImpact } from './editor/deleteGroupPrompt'
import {
  deleteGroupInventory,
  groupSiblingsEdit,
  renameNodeEdit,
} from './editor/partEdits'
import {
  deleteGroupWithPolicy,
  deletePartsWithPolicy,
  nodeLockedBlock,
  type EditPolicyBlock,
} from './editor/editPolicy'
import {
  DEFAULT_ROUND_PRIMITIVE_SEGMENTS,
  createPrimitivePart,
  isRoundPrimitiveKind,
  type PrimitiveKind,
  type RoundPrimitiveSegments,
} from './editor/primitives'
import {
  probeSelectedEdgeLength,
  resizeCapEdit,
  moveVerticesProportionally,
  translateVerticesEdit,
} from './editor/editCorners'
import { runEdgeLengthAction } from './editor/edgeLengthAction'
import {
  resolveFaceShadingScope,
  setFaceSmoothShadingEdit,
} from './editor/faceShading'
import {
  probeCutFace,
  type CutFaceDirection,
} from './editor/cutFace'
import { runCutFaceAction } from './editor/cutFaceAction'
import {
  adjustCommittedCut,
  captureCommittedCutAdjustment,
  cutFaceAffectedCount,
  describeCommittedCutAdjustment,
  probeJoinParts,
  type CommittedCutAdjustment,
} from './editor/cutFaceAdjust'
import {
  bevelWidthLimits,
  probeBevelEdge,
  type BevelSegments,
} from './editor/bevelEdge'
import { runBevelEdgeAction } from './editor/bevelEdgeAction'
import {
  pullFaceWithUvsAndAutoJoin,
  type PullFaceWithUvResult,
} from './editor/pullFaceUv'
import { joinFaces } from './editor/joinFaces'
import {
  describeJoinPartsSelection,
  runJoinPartsAction,
} from './editor/joinPartsAction'
import {
  describeWeldPartsSelection,
  startWeldPartsAction,
  type WeldPartsActionHandle,
} from './editor/weldPartsAction'
import {
  buildIntersectionFeedback,
  formatSeparation,
  type IntersectionCheckScope,
  type IntersectionFeedback,
  type IntersectionFeedbackPair,
} from './editor/intersectionFeedback'
import { runInsetFaceAction } from './editor/insetFaceAction'
import {
  applySimplifyModelPreview,
  previewSimplifyModelAction,
  runSimplifyModelAction,
  type SimplifyModelActionResult,
  type SimplifyModelPreview,
} from './editor/simplifyModelAction'
import { remapFaceSelection } from './editor/simplifyModel'
import {
  formatSimplifyGeometry,
  formatSimplifyPacking,
  simplifyModelControlState,
  simplifyPreviewIsStale,
} from './ui/simplifyModelControl'
import {
  hidePartSubset,
  restorableSubsetCount,
  restorePartSubset,
} from './ui/partVisibility'
import { applyShapeFacePick } from './editor/faceSelection'
import {
  SHAPE_FACE_ACTIONS,
  bevelEdgeControlState,
  cutFaceControlState,
  edgeLengthControlState,
  faceShadingControlState,
  insetFaceControlState,
  formatBevelWidthValue,
  formatCutFacePercent,
  parseBevelWidthValue,
  parseCutFacePercent,
  parseEdgeLengthValue,
} from './viewport/shapeSelection'
import {
  EditorSession,
  createNewSessionDocument,
} from './editor/session'
import {
  buildLampInspection,
  createLampPanelHandlers,
} from './editor/lampAuthoring'
import { createTemplateDocument } from './editor/projectTemplates'
import { createStarterDocument, isStarterId, type StarterId } from './editor/starterAssets'
import {
  ProjectLifecycle,
  type DirtyReplacementConfirmation,
  type PreparedProjectReplacement,
  type ProjectSaveContext,
  type ProjectSaveOutcome,
} from './editor/projectLifecycle'
import {
  UnsavedRecoveryArchiveCache,
  UnsavedRecoveryCoordinator,
  browserUnsavedRecoveryStorage,
  captureUnsavedRecoveryState,
  describeRecoveryHealth,
  loadUnsavedRecovery,
  sanitizeUnsavedRecoverySelection,
  shouldBlockUnloadWhileDirty,
  type UnsavedRecoveryWriteTiming,
} from './editor/unsavedRecovery'
import { ViewportGesture } from './editor/viewportGesture'
import {
  attachNodeEdit,
  detachNodeEdit,
  setNodePivotEdit,
} from './editor/rigEdits'
import {
  captureSharedRig,
  captureSharedRigEdit,
  clearSharedRigEdit,
  declareRigSlotEdit,
  isValidSharedRigName,
  sharedRigBindingNameForLabel,
  type SharedRigSlot,
} from './editor/sharedRig'
import {
  createProjectFromRig,
  decodeRigProjectSource,
  isRigReferencePart,
  removeRigReferenceGeometry,
  type CreateRigProjectOptions,
} from './editor/rigProject'
import { SkinDeformationPreview } from './ui/SkinDeformationPreview'
import { resolveSkinPreviewTarget } from './ui/appSkinPreview'
import { BindSpaceEditPanel } from './ui/BindSpaceEditPanel'
import { WeightAuthoringPanel } from './ui/WeightAuthoringPanel'
import { AnimatedClearanceReviewPanel } from './ui/AnimatedClearanceReviewPanel'
import { DiagnosticsPanel } from './ui/DiagnosticsPanel'
import {
  assertNoOverlayLeakage,
  buildDiagnosticOverlays,
  buildRerunRequest,
  createDiagnosticIntentAnnotation,
  createDiagnosticsExposureCache,
  runDiagnosticsExposure,
  stripOverlaysForCapture,
  stripOverlaysForDelivery,
  type DiagnosticEventRow,
  type DiagnosticIntentAnnotation,
  type DiagnosticJumpTarget,
  type DiagnosticOverlayDescriptor,
  type DiagnosticsExposureRequest,
  type DiagnosticsExposureResult,
} from './scripting/diagnosticsExposure'
import { createPosedSurfaceEvidenceCache } from './scripting/posedSurfaceEvidence'
import {
  resolveWeightAuthoringTarget,
  weightAuthoringDisabledReason,
  parseLockedVertexIds,
  parseLockedChannelsText,
  parseWeightVertexRange,
  parseWeightVertexSelection,
  selectAllWeightVertices,
  pruneWeightTransientSelection,
  parseMirrorPairsText,
  parseMirrorBindingMapText,
  commitWeightEdit,
  weightCancelStatus,
  runClearanceReviewForApp,
  clearanceRunStatus,
  planClearanceJump,
  type ClearanceRunResult,
} from './ui/appWeightClearanceIntegration'
import type { AnimatedClearanceReview } from './editor/animatedClearanceReview'
import {
  bindSpaceModeTransition, bindSpacePreviewSummary, buildBindSpaceDraftPlan,
  commitBindSpacePlan, resolveBindSpaceTarget,
} from './ui/appBindSpaceEdit'
import type { BindSpaceEditPlan, SkinEditSpaceMode } from './editor/bindSpaceEdit'
import { SkinFrameBufferCache } from './editor/skinDeformation'
import { skinNodeBlockReason } from './ui/appSkinGuards'
import { decodeProjectArchive } from './storage/projectArchive'
import { capturePose, removeSavedPose, savedPoses } from './editor/poseLibrary'
import { planPoseTrial, poseTrialKeyEdit, type PoseTrialPlan } from './editor/poseTrial'
import {
  applyPosePasteEdit,
  closeRangeLoopEdit,
  planPosePaste as planPosePasteTrial,
  type PoseClipboardEntry,
} from './editor/poseClipboardTrial'
import { bakeTargetKeysEdit } from './editor/animationTargetEdits'
import {
  applyMotionPresetEdit,
  type MotionPresetPlan,
} from './editor/motionPresetTrial'
import {
  buildTwoBoneCommitPlan,
  evaluateTwoBoneCommit,
  type TwoBoneDragCancelPayload,
  type TwoBoneDragPayload,
} from './viewport/twoBoneDrag'
import {
  closeLoopEdit,
  createClipEdit,
  deleteCameraKeyEdit,
  deleteClipEdit,
  deleteKeyEdit,
  insertCameraCutEdit,
  moveCameraKeyEdit,
  moveKeyEdit,
  removeCameraCutEdit,
  renameClipEdit,
  editMarker,
  retimeCameraCutEdit,
  setCameraKeyEdit,
  setClipLengthEdit,
  setClipLoopEdit,
  setKeyEdit,
} from './editor/animationEdits'
import {
  bindCameraToNodesEdit,
  detachCameraBindingEdit,
} from './editor/cameraBindingEdits'
import {
  applyCameraMotionPresetEdit,
  cameraMotionPresetLabel,
  planCameraMotionPreset,
  type CameraMotionPresetRequest,
} from './editor/cameraMotionPresets'
import {
  applyCameraFollowPresetEdit,
  applyCameraSplineFlythroughEdit,
  planCameraFollowPreset,
  planCameraSplineFlythrough,
  type CameraFollowPresetRequest,
  type CameraSplineFlythroughRequest,
} from './editor/cameraFlythroughs'
import { evaluateLoopClosure } from './editor/animationPose'
import { animationBranchResetIsCurrent, planAnimationBranchReset, type AnimationBranchResetPlan } from './editor/animationBranchReset'
import { sampleMotionReview } from './editor/animationMotionReview'
import { TextureKeyResolver } from './editor/textureKeys'
import { encode as encodePng } from 'fast-png'
import { cameraPoseKeyFromRecord } from './export/shotResolution'
import {
  AnimationWorkspaceController,
  effectiveDocumentForAnimationSample,
  type AnimationWorkspaceSnapshot,
  type AutoKeyGesture,
} from './ui/animationWorkspace'
import {
  createLiveEditorApi,
  inspectInstanceLinks,
  installLiveEditorApi,
  type LiveEditorSelection,
} from './scripting/liveEditorApi'
import type {
  EditCommand,
  IntersectionsInspectionResult,
  SceneInspectionIntersection,
  SocketFitPreviewResult,
} from './scripting/editDsl'
import {
  createDesktopSceneClient,
  type DesktopSceneClient,
} from './scripting/desktopSceneClient'
import {
  createAsepriteClient,
  type AsepriteClient,
  type AsepritePairingInfo,
  type AsepriteStatus,
  type AsepriteUpdate,
} from './desktop/asepriteClient'
import {
  createAsepriteLinkTarget,
  type AsepriteLinkTarget,
} from './paint/asepriteLink'
import {
  createAsepriteCoordinator,
  type AsepriteCoordinator,
  type AsepriteCoordinatorOutcome,
  type AsepriteCoordinatorPauseReason,
} from './paint/asepriteCoordinator'
import { allocateUv } from './paint/allocateUv'
import { createNormalMapSessionHandlers } from './paint/normalMap'
import {
  beginHeightStroke,
  createHeightSessionHandlers,
  drawHeightShapeInSession,
  fillHeightFaceInSession,
  sampleDocumentHeight,
  type HeightStrokeTransaction,
  type PaintSurfaceChannel,
} from './paint/heightMap'
import { createHeightSeedSessionHandlers } from './paint/heightSeed'
import { directionFromSunAngles } from './ui/sunDirection'
import { resizeProjectTexture } from './paint/resizeTexture'
import {
  TEXTURE_SIZE_PRESETS,
  projectTextureSize,
} from './paint/textureSize'
import { makeFacesPaintable } from './paint/makePaintable'
import {
  MAKE_PAINTABLE_LABEL,
  inspectFacePaintTarget,
  solidFaceIdsInSelection,
  solidFacePaintStatus,
} from './paint/paintTarget'
import {
  sampleDocumentColor,
  sampledColorToHex,
  type EyedropSample,
} from './paint/eyedropper'
import { fillFaceInSession } from './paint/fillFace'
import {
  drawShapeInSession,
  type ShapeDrawRequest,
  type ShapeKind,
} from './paint/shapes'
import {
  beginStroke,
  type StrokeSample,
  type StrokeTransaction,
} from './paint/stroke'
import {
  canUseTransformPosePreview,
  createTransformPosePreview,
  multiPartTransformBlockReason,
  setNodeLocalTransform,
  setNodeLocalTransformsEdit,
  type NodeLocalTransform,
  type TransformPosePreview,
} from './viewport/partTransform'
import { dropNodesToGround } from './viewport/dropToGround'
import { togglePartSelection } from './viewport/partSelection'
import {
  ALIGN_AXES,
  alignPartsToAnchorEdit,
  resolveAlignAnchorId,
  type AlignAxis,
} from './viewport/alignParts'
import {
  alignPreviewEdit,
  describeAlignDistributePlan,
  distributePartsEdit,
  planAlignPreview,
  planDistributePreview,
  type AlignDistributeKind,
} from './viewport/alignDistributePreview'
import {
  describeTransformField,
  readRawTransformField,
  setNodeTransformField,
  type TransformField,
} from './viewport/transformFields'
import TransformFields from './ui/TransformFields'
import TextureCanvas from './ui/TextureCanvas'
import { exportProjectGlbFile } from './ui/exportFile'
import {
  clearActiveProjectFileDesktop,
  exportProjectGlbFileDesktop,
  hasActiveProjectFileDesktop,
  openProjectFileDesktop,
  pickNormalMapPngDesktop,
  pickProjectFileBytesDesktop,
  saveActiveProjectFileDesktop,
  saveCurrentProjectDesktop,
  activateProjectFileDesktop,
  saveGifFileDesktop,
  saveApngFileDesktop,
  saveWebpFileDesktop,
  saveWebmFileDesktop,
  saveGlbFileDesktop,
  saveSpriteSheetPngDesktop,
} from './desktop/projectIo'
import {
  openProjectFile,
  saveProjectFileAsync,
  type OpenedProjectFile,
} from './ui/projectFile'
import {
  canApplyImportedModel,
  importedSelection,
  importModelFiles,
  mergeCompanionSelection,
  type ImportModelPhase,
  type ImportedModel,
} from './import/modelImport'
import {
  importedFaceCount,
  planImportedModel,
  type PlanImportedModelResult,
} from './import/simplifyImport'
import type { PackTextureSheetFailure } from './paint/packTextureSheet'
import type * as THREE from 'three'
import { createSheetPreviewTexture } from './viewport/sceneObjects'
import {
  OutputMonitorController,
  buildOutputMonitorCapture,
  cameraTargetEditBlock,
  type OutputMonitorCapture,
  type OutputMonitorPreview,
  type OutputMonitorStats,
} from './viewport/editorRenderer'
import Viewport, {
  createDefaultViewportDisplayState,
  type EditorMode,
  type PaintTool,
  type ShapeAxis,
  type TransformTool,
  type ViewportCameraHelpers,
  type ViewportCameraHelperTargetDrag,
  type ViewportHandle,
} from './viewport/Viewport'
import {
  PlaybackFrameRecorder,
  isPlaybackDiagnosticsEnabled,
} from './viewport/viewportFrameReceipt'
import { animateToolLabel, type AnimateTool } from './viewport/animateTool'
import { hasVisibleGeometry } from './viewport/frameSelection'
import type {
  ActiveCameraView,
  CameraInteractionMode,
  ViewportCameraRigSnapshot,
} from './viewport/cameraControls'
import BridgePanel from './ui/BridgePanel'
import AgentAccessPanel from './ui/AgentAccessPanel'
import AgentSessionPanel from './ui/AgentSessionPanel'
import CheckpointPanel from './ui/CheckpointPanel'
import TurntableDialog, {
  turntableLightSample,
  type TurntableDialogSnapshot,
} from './ui/TurntableDialog'
import GlbExportDialog, {
  type GlbExportDialogSnapshot,
  type GlbExportOutcome,
} from './ui/GlbExportDialog'
import FamilyDeliveryPanel from './ui/FamilyDeliveryPanel'
import type { ExportProjectGlbOptions } from './export/sharedRigExport'
import DirtyProjectDialog from './ui/DirtyProjectDialog'
import {
  downloadSpriteSheetPng,
  spriteSheetFileName,
} from './ui/spriteSheetFile'
import GifExportDialog, {
  type GifExportDialogSnapshot,
} from './ui/GifExportDialog'
import { downloadApng, downloadGif, downloadWebm, downloadWebp } from './ui/gifFile'
import { gifExportFormatFromFilename } from './ui/gifDialogModel'
import { GIF_EXPORT_PRESETS } from './export/gifPlan'
import { openGifCaptureSession } from './export/gifRenderer'
import type { ShotCameraPose } from './export/shotResolution'
import type { AnimationClip } from './editor/animationTypes'
import {
  SIDEBAR_TAB_LABELS,
  agentAttentionLabel,
  resolveSidebarTabKey,
  SIDEBAR_TABS,
  WEB_SIDEBAR_TABS,
  type SidebarTab,
} from './ui/sidebarTabs'
import {
  createInitialWorkspaceState,
  reduceWorkspace,
  resolveWorkspaceShortcut,
  workspaceEditorMode,
  workspaceShowsAnimation,
  type WorkspaceAction,
  type WorkspaceState,
  type WorkspaceTransitionResult,
} from './ui/workspaceState'
import {
  effectiveViewportDisplay,
  reduceViewportDisplay,
  type ViewportDisplayAction,
} from './ui/viewportDisplay'
import {
  DEFAULT_RIG_VIEWPORT_PREFERENCES,
  mergeRigViewportPreferences,
  resolveRigViewportMasks,
  selectedHierarchyScope,
  type RigDisplayScope,
  type RigViewportPreferences,
  type RigViewportPreferencesPatch,
} from './viewport/rigViewport'
import { buildRigDisplay } from './viewport/rigDisplayModel'
import ViewportDisplayStrip from './ui/ViewportDisplayStrip'
import {
  SOLO_BLOCK_REASONS,
  composeCaptureHiddenPartIds,
  composeViewportHiddenPartIds,
  evaluateSoloCandidate,
  reconcileSoloTarget,
  resolveStripFrameAction,
  soloDisplayName,
  workspaceAllowsSolo,
  type SoloTarget,
} from './ui/viewportSolo'
import WorkspaceShell, {
  type WorkspaceShellHandle,
} from './ui/WorkspaceShell'
import WorkspaceBar, {
  EDITOR_WORKSPACE_SHELL_LABELS,
  renderReturnDestinationLabel,
  workspaceDestinationLabel,
} from './ui/WorkspaceBar'
import { builtInProps, buildProp } from './editor/propCatalog'
import { catalogMotionDescription } from './editor/propCatalogRigs'
import { BUILT_IN_CATALOG_PREVIEW_REVISION, cachedCatalogGeometryPreview } from './editor/catalogGeometryPreview'
import { applyPropPalette, propPalettePartIds, PROP_PALETTES, type PropPaletteId } from './editor/propPalette'
import { commitPropInsert, planPropInsert, propRootFor, propSelectionTarget } from './editor/propInsert'
import PropBrowser, { type PropBrowserEntry } from './ui/PropBrowser'
import { createConfiguredWheel } from './editor/configurableWheel'
import { usePropPlacement } from './ui/usePropPlacement'
import { GUIDE_SKIP_KEY, STARTER_SKIP_KEY, StarterGuide, StarterSurface, readSavedSkip, saveSkip } from './ui/StarterExperience'
import MyProps, { useMyProps } from './ui/MyProps'
import PropPalette from './ui/PropPalette'
import WorkspaceToolRail from './ui/WorkspaceToolRail'
import WorkspaceRenderBar from './ui/WorkspaceRenderBar'
import { resolveExportSummary } from './ui/exportSummary'
import WorkspaceStatusHints from './ui/WorkspaceStatusHints'
import {
  togglePanelCollapsed,
  type WorkspacePanelChange,
  type WorkspacePanelId,
  type WorkspacePanelState,
} from './ui/workspaceLayout'
import {
  WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING,
  browserWorkspaceLayoutStorage,
  clearWorkspaceLayoutPrefs,
  defaultWorkspaceLayoutPrefs,
  loadWorkspaceLayoutPrefs,
  saveWorkspaceLayoutPrefs,
  serializeWorkspaceLayoutPrefs,
  shouldPersistWorkspaceLayoutPrefs,
} from './ui/workspaceLayoutPrefs'
import {
  activeOperationLabel,
  describeJoinWeldPanel,
  describeProjectChrome,
  operationFeedback,
  type OperationTone,
} from './ui/operationStatus'
import {
  anyPartsVisibilityFilterActive,
  expandAncestorsForNodeIds,
  filterPartsTree,
  flattenPartsTree,
  formatGroupPath,
  groupPathForNode,
  indexPartsTree,
  instanceLinkForCopy,
  instanceLinksByGroup,
  NO_PARTS_VISIBILITY_FILTERS,
  partIdsBetweenRows,
  partsTreeRowKey,
  resolvePartsTreeKey,
  revealVisibleSets,
  sourceMaterialIdsForLink,
  uniqueLinkedPlacementId,
  type PartsTreeFilterName,
  type PartsTreeRow,
  type PartsVisibilityFilters,
} from './ui/partsTree'
import {
  cameraInspectorDraftFromPose,
  cameraInspectorDraftFromRecord,
  cameraOrientationReadout,
  cameraPoseFromRecord,
  outputCameraIdOf,
  planCameraBindingDraft,
  planCameraCapture,
  planCameraInspectorSave,
  planCameraLock,
  planCameraPilotApply,
  planCameraRemove,
  planSetOutputCamera,
  planSetStartupCamera,
  referenceFocalLengthMm,
  startupCameraPose,
  type CameraInspectorDraft,
  type CameraOrientationReadout,
} from './ui/namedCameraPicker'
import {
  buildCinematicTonePatch,
  bakeContactAOForPart,
  buildContactAOPatch,
  contactAOBakeBadgesForPart,
  buildLocalFogConfigPatch,
  buildLocalFogVolumePatch,
  buildSeededParticleEmitterPatch,
  buildSeededParticlesConfigPatch,
  resolveLightingControlValues,
  type CinematicToneControlPatch,
  type ContactAOControlPatch,
  type ContactAOBakeBadges,
  type LocalFogConfigControlPatch,
  type LocalFogVolumeControlPatch,
  type SeededParticleEmitterControlPatch,
  type SeededParticlesConfigControlPatch,
} from './ui/lightingControls'
import {
  ART_PROFILES,
  detectArtProfile,
  planArtProfile,
  type ArtQualityTier,
} from './viewport/artProfiles'
import type {
  ArtProfilePanelPreview,
  ArtProfilePanelTier,
} from './ui/LightingPanel'
import {
  backgroundColorPatch,
  backgroundSelectValue,
  planBackgroundSelect,
  resolveBackgroundControlView,
} from './ui/backgroundControls'
import SunControl from './ui/SunControl'
import {
  LightGestureController,
  type LightGestureCommitResult,
} from './ui/lightGesture'
import { isDesktopRuntime } from './desktop/runtime'
import {
  isOperationCurrent,
  isProjectGenerationCurrent,
} from './desktop/projectGeneration'
import RigTree from './ui/RigTree'
import {
  buildRigTreeView,
  createRigTreeState,
  reconcileRigTreeState,
  reduceRigTreeState,
  type RigTreeAction,
  type RigTreeSelection,
  type RigTreeState,
} from './ui/rigTreeModel'
import {
  isRigNodeControlLocked,
  isRigNodeHiddenByMasks,
  nodeSelectionFromRigTreeSelection,
  revealRigTreeSelectionAncestors,
  revealTimelineRowForNode,
  rigTargetEditBlockReason,
  rigTreeSelectionFromNodeSelection,
  withRigTreeSelection,
} from './ui/animationTimelineRows'
import {
  evaluateAnimationEditPolicy,
  createAnimationEditModeState,
  reduceAnimationEditMode,
  type AnimationEditIntent,
  type AnimationEditModeContext,
  type AnimationEditModeState,
  type AnimationEditPolicyContext,
  type AnimationEditSubmode,
  type AnimationEditTargetState,
} from './ui/animationEditPolicy'
import AnimationRigPanel, {
  animationAnimateExitBlockReason,
  animationRigPanelActionReasons,
  type AnimationRigPanelActionReasons,
} from './ui/AnimationRigPanel'
import RigComponentReplacementPanel, {
  type RigComponentReplacementSource,
} from './ui/RigComponentReplacementPanel'
import {
  buildRigComponentReplacementSources,
  orderSlotsForRigReplacement,
  preferredRigSlotIdForSelection,
  rigComponentReplacementLiveContext,
  skeletalPlanSessionEdit,
} from './ui/appRigIntegration'
import type { SkeletalConversionPlan } from './editor/skeletalRig'
import {
  componentReplacementEdit,
  type ComponentReplacementPlan,
} from './editor/componentReplacement'
import TwoBoneTargetPreview, { type ChainPreview } from './ui/TwoBoneTargetPreview'
import PoseMotionAuthoringPanel from './ui/PoseMotionAuthoringPanel'
import GeometryReview from './ui/GeometryReview'
import {
  AnimationTimelineDock,
  AnimationTimelineEditGuard,
  AnimationTimelineInspector,
  createAnimationTimelineKeyActionReasonResolver,
  useAnimationTimelineController,
  type AnimationTimelineEditReasons,
  type AnimationTimelineKeyTarget,
  type AnimationTimelineProps,
} from './ui/AnimationTimeline'
import RadialAssemblyPanel from './ui/RadialAssemblyPanel'
import LinkedPaintPanel, {
  type PaintLinkedFeedback,
} from './ui/LinkedPaintPanel'
import {
  buildPaintLinkedModel,
} from './ui/linkedPaintModel'
import SocketDockingPanel from './ui/SocketDockingPanel'
import NormalBakePanel from './ui/NormalBakePanel'
import { SolidPalettePanel } from './ui/SolidPalettePanel'
import {
  draftFromRecipeTarget,
  planRecipePreview,
  recipeBakeCommand,
  recipeCommitCommand,
  resolveRecipePanelTarget,
  type RecipePanelDraft,
  type RecipePanelFeedback,
} from './ui/recipePanel'
import {
  applySocketFitPose,
  documentHasSockets,
  socketDockOffset,
  type SocketDockFeedback,
  type SocketDockOptions,
} from './ui/socketDocking'
import {
  applyPropSocketAttach,
  propSocketAttachEdit,
} from './viewport/propPlacementSockets'
import {
  applySuggestedPrecisionStep,
  defaultSnapSettings,
  resolveActiveSnapTool,
  suggestPrecisionStep,
  toolSnapStep,
  updateSnapSetting,
  type SnapSettingKey,
} from './viewport/snapSettings'
import './App.css'
import './InspectorSplit.css'
import CommandSearch, { type EditorCommand } from './ui/CommandSearch'
import ViewportContextMenu from './ui/ViewportContextMenu'
import {
  anyEscapePreviewOwnerActive,
  contextCommandsForTarget,
  isContextMenuKeyboardInvocation,
  resolveEscapeRoute,
  type ContextTarget,
} from './ui/viewportContextMenuModel'

const transformTools: ReadonlyArray<{
  id: TransformTool
  label: string
}> = [
  { id: 'move', label: 'Move' },
  { id: 'rotate', label: 'Rotate' },
  { id: 'resize', label: 'Resize' },
]

const DEFAULT_PAINT_COLOR = '#e0533d'
const MAX_BRUSH_SIZE = 16

const primitiveOptions: ReadonlyArray<{
  kind: PrimitiveKind
  label: string
}> = [
  { kind: 'box', label: 'Box' },
  { kind: 'chamfered-box', label: 'Chamfered Box' },
  { kind: 'cylinder', label: 'Cylinder' },
  { kind: 'tube', label: 'Tube' },
  { kind: 'sphere', label: 'Sphere' },
  { kind: 'plane', label: 'Plane' },
  { kind: 'wedge', label: 'Wedge' },
  { kind: 'pyramid', label: 'Pyramid' },
  { kind: 'car-body', label: 'Car Body' },
]

const mirrorAxes: ReadonlyArray<MirrorAxis> = ['x', 'y', 'z']

// vxdf.3/.7: X-Ray, grid, edge style, overlay preferences, reversible Clean
// View and the editor-only bone rig overlay are connected.
export const VIEWPORT_DISPLAY_CAPABILITIES = {
  xray: true,
  grid: true,
  edges: true,
  bones: true,
  overlays: true,
  cleanView: true,
} as const

let idSequence = 0

function createNodeId(prefix: string): string {
  idSequence += 1
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${idSequence}`
  return `${prefix}-${suffix}`
}

function createPartId(kind: PrimitiveKind): string {
  return createNodeId(`part-${kind}`)
}

function nextPartName(
  parts: ReadonlyArray<{ name: string }>,
  label: string,
): string {
  const names = new Set(parts.map((part) => part.name))

  if (!names.has(label)) {
    return label
  }

  let suffix = 2
  while (names.has(`${label} ${suffix}`)) {
    suffix += 1
  }
  return `${label} ${suffix}`
}

function nextGroupName(groups: ReadonlyArray<{ name: string }>): string {
  const names = new Set(groups.map((group) => group.name))

  if (!names.has('Group')) {
    return 'Group'
  }

  let suffix = 2
  while (names.has(`Group ${suffix}`)) {
    suffix += 1
  }
  return `Group ${suffix}`
}

/** Spread new parts over the ground grid so each one stays pickable. */
function nextPartSlot(partCount: number): { x: number; z: number } {
  return {
    x: (partCount % 3) * 1.5,
    z: Math.floor(partCount / 3) * 1.5,
  }
}

function formatVec(value: Vec3): string {
  const round = (component: number): number =>
    Math.round(component * 1000) / 1000
  return `${round(value.x)},${round(value.y)},${round(value.z)}`
}

function importFailureMessage(
  errors: readonly { message: string }[],
  missing: readonly string[],
): string {
  if (missing.length > 0) {
    return `Missing ${missing.length === 1 ? 'companion file' : 'companion files'}: ${missing.join(', ')}. Choose Import Model again and add the named files.`
  }
  return errors.length === 0
    ? 'Import failed · current project preserved'
    : `${errors.map((error) => error.message).join(' ')} The current project and history are unchanged.`
}

function nodeHasAuthoredKeys(
  document: ProjectDocument,
  nodeId: string,
): boolean {
  return document.clips.some((clip) =>
    clip.tracks.some((track) => track.nodeId === nodeId),
  )
}

const importPhaseLabels: Record<ImportModelPhase, string> = {
  validating: 'Checking files',
  loading: 'Reading model',
  converting: 'Building editable parts',
  materials: 'Preparing materials',
}

/** Parse a `#rgb` or `#rrggbb` colour input value into document RGBA bytes. */
function parseHexColor(value: string): Rgba {
  let hex = value.replace('#', '')
  if (hex.length === 3) {
    hex = hex
      .split('')
      .map((character) => character + character)
      .join('')
  }
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) {
    return [224, 83, 61, 255]
  }
  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
    255,
  ]
}

function isTextTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false
  }

  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  )
}

/**
 * A replacement paused for dirty confirmation: the prepared candidate and
 * the lifecycle confirmation scoped to the snapshot consent was requested
 * for. The candidate commits unchanged once consent (or a successful
 * dependent save that leaves the project clean) resolves it.
 */
interface PendingDirtyReplacement {
  pendingToken?: string
  prepared: PreparedProjectReplacement
  kind: 'open' | 'new'
  confirmation: DirtyReplacementConfirmation
}

/**
 * Complete editor-state snapshot captured when a saved camera enters pilot
 * drafting (FL8.5). Cancel restores every field and the exact viewport rig
 * without changing the project document or history.
 */
interface CameraPilotEditorSnapshot {
  rig: ViewportCameraRigSnapshot
  selectedNamedCameraId: string | null
  namedCameraName: string
  cameraInspectorDraft: CameraInspectorDraft | null
  interactionMode: CameraInteractionMode
  cameraView: ActiveCameraView
  editorMode: EditorMode
  transformTool: TransformTool
  animateTool: AnimateTool
  setPivotEnabled: boolean
  attachPending: boolean
  animationEditSubmode: AnimationEditSubmode
  shapePointEditing: boolean
  autoJoinOnPull: boolean
  selectedPartIds: string[]
  selectedGroupId: string | null
  selectedFaceIds: string[]
  selectedCornerIds: string[]
  paintTool: PaintTool
  selectedPointLightId: string | null
}

interface CameraPilotState {
  cameraId: string
  cameraName: string
  baselineRevision: number
  generation: number
  snapshot: CameraPilotEditorSnapshot
}

/**
 * In-flight modeling transform gesture on the A7 pose-preview fast path:
 * absolute local transforms sampled from a frozen session baseline are
 * coalesced to one animation frame, flushed through `session.preview` for
 * UI readback, and mirrored into `TransformPosePreview` so the viewport
 * keeps rendering the baseline plus pose overrides without structural sync.
 */
interface ActiveTransformPoseGesture {
  readonly baseline: ProjectDocument
  readonly revision: number
  readonly generation: number
  readonly nodeIds: string[]
  readonly tool: TransformTool
  readonly kind: 'single' | 'multi'
  readonly selectionGroupId: string | null
  readonly selectionPartIds: string[]
  readonly primaryPartId: string | null
  pendingTransforms: Map<string, NodeLocalTransform> | null
  frameHandle: number | null
}

/** Shortcuts must never steal number keys from a typed field or select. */
function isShortcutTarget(target: EventTarget | null): boolean {
  return (
    isTextTarget(target) ||
    (target instanceof HTMLElement && target.tagName === 'SELECT')
  )
}

interface OutputMonitorPanelProps {
  readonly open: boolean
  readonly onToggle: () => void
  readonly document: ProjectDocument
  readonly activeClip: AnimationClip | null
  readonly hiddenPartIds: ReadonlySet<string>
  readonly outputCameraId: string | null
  readonly viewportPose: ShotCameraPose | null
  readonly onCaptureCurrentView: () => void
  readonly revision: number
  readonly generation: number
  readonly playheadClipId: string | null
  readonly playheadFrame: number
  readonly ditheredLighting: boolean
  readonly cameraHelpersMode: boolean
  readonly onToggleCameraHelpers: () => void
}

interface OutputMonitorDisplay {
  readonly url: string
  readonly key: string
  readonly frame: number
  readonly revision: number
  readonly width: number
  readonly height: number
  readonly outputWidth: number
  readonly outputHeight: number
  readonly sourceLabel: string
}

function OutputMonitorPanel(props: OutputMonitorPanelProps) {
  const {
    open,
    onToggle,
    document: projectDocument,
    activeClip,
    hiddenPartIds,
    outputCameraId,
    viewportPose,
    onCaptureCurrentView,
    revision,
    generation,
    playheadClipId,
    playheadFrame,
    ditheredLighting,
    cameraHelpersMode,
    onToggleCameraHelpers,
  } = props
  const [gateId, setGateId] = useState('square-512')
  const gate = useMemo(() => {
    const preset =
      GIF_EXPORT_PRESETS.find((candidate) => candidate.id === gateId) ??
      GIF_EXPORT_PRESETS.find((candidate) => candidate.id === 'square-512') ??
      GIF_EXPORT_PRESETS[0]
    return { width: preset.width, height: preset.height }
  }, [gateId])
  const [preview, setPreview] = useState<OutputMonitorDisplay | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [stats, setStats] = useState<OutputMonitorStats | null>(null)
  const controllerRef = useRef<
    OutputMonitorController<{ capture: OutputMonitorCapture }> | null
  >(null)
  const previewUrlRef = useRef<string | null>(null)

  const captureResult = useMemo(
    () =>
      buildOutputMonitorCapture({
        document: projectDocument,
        activeClip,
        hiddenPartIds,
        outputCameraId,
        viewportPose,
        gate,
        revision,
        generation,
        playhead: { clipId: playheadClipId, frame: playheadFrame },
        ditheredLighting,
      }),
    [
      projectDocument,
      activeClip,
      hiddenPartIds,
      outputCameraId,
      viewportPose,
      gate,
      revision,
      generation,
      playheadClipId,
      playheadFrame,
      ditheredLighting,
    ],
  )

  const outputCameraName =
    outputCameraId === null
      ? null
      : namedCameras(projectDocument).find(
          (camera) => camera.id === outputCameraId,
        )?.name ?? outputCameraId

  // Open/close + project replacement lifecycle: one controller owns the
  // private capture session and every preview URL, releasing both on close
  // or unmount (project replacement remounts by generation key).
  useEffect(() => {
    if (!open) {
      setPreview(null)
      setError(null)
      return
    }
    const revokePreview = (): void => {
      if (previewUrlRef.current !== null) {
        URL.revokeObjectURL(previewUrlRef.current)
        previewUrlRef.current = null
      }
    }
    const controller = new OutputMonitorController<{
      capture: OutputMonitorCapture
    }>({
      openSession: async (request, signal) => {
        const session = await openGifCaptureSession(
          request.context.capture.snapshot,
          { signal },
        )
        return {
          captureFrame: (frame: number) => session.captureFrame(frame),
          dispose: () => session.dispose(),
        }
      },
      onPreview: (event: OutputMonitorPreview<{
        capture: OutputMonitorCapture
      }>) => {
        const { request, rgba } = event
        let url: string | null = null
        try {
          const png = encodePng({
            width: request.width,
            height: request.height,
            data: rgba,
            channels: 4,
            depth: 8,
          })
          if (typeof URL.createObjectURL === 'function') {
            url = URL.createObjectURL(
              new Blob([png.slice().buffer], { type: 'image/png' }),
            )
          }
        } catch {
          url = null
        }
        if (url === null) {
          setError('Could not publish the clean output monitor preview.')
          setStats(controllerRef.current?.stats ?? null)
          return
        }
        const previous = previewUrlRef.current
        previewUrlRef.current = url
        if (previous !== null && previous !== url) {
          URL.revokeObjectURL(previous)
        }
        const capture = request.context.capture
        const sourceLabel =
          capture.source.kind === 'camera'
            ? `Camera ${capture.source.cameraId}`
            : 'Current view (frozen)'
        setPreview({
          url,
          key: request.key,
          frame: request.frame,
          revision: request.revision,
          width: request.width,
          height: request.height,
          outputWidth: capture.outputGate.width,
          outputHeight: capture.outputGate.height,
          sourceLabel,
        })
        setError(null)
        setStats(controllerRef.current?.stats ?? null)
      },
      onError: (cause) => {
        if (previewUrlRef.current !== null) {
          URL.revokeObjectURL(previewUrlRef.current)
          previewUrlRef.current = null
        }
        setPreview(null)
        setError(
          cause instanceof Error
            ? cause.message
            : 'Could not render the output monitor preview.',
        )
        setStats(controllerRef.current?.stats ?? null)
      },
      onStateChange: () => {
        setStats(controllerRef.current?.stats ?? null)
      },
    })
    controllerRef.current = controller
    const onVisibilityChange = (): void => {
      controller.setVisible(window.document.visibilityState !== 'hidden')
    }
    window.document.addEventListener('visibilitychange', onVisibilityChange)
    onVisibilityChange()
    return () => {
      window.document.removeEventListener(
        'visibilitychange',
        onVisibilityChange,
      )
      controller.dispose()
      controllerRef.current = null
      revokePreview()
      setPreview(null)
      setError(null)
      setStats(controller.stats)
    }
  }, [open])

  // Request the clean monitor frame keyed by output camera, gate, revision
  // and playhead. The controller coalesces and bounds the work.
  useEffect(() => {
    const controller = controllerRef.current
    if (!open || controller === null) return
    if (!captureResult.ok) {
      controller.reset()
      if (previewUrlRef.current !== null) {
        URL.revokeObjectURL(previewUrlRef.current)
        previewUrlRef.current = null
      }
      setPreview(null)
      setError(captureResult.error)
      setStats(controller.stats)
      return
    }
    const capture = captureResult.capture
    setError(null)
    controller.request({
      key: capture.key,
      contextKey: capture.contextKey,
      context: { capture },
      frame: capture.frame,
      width: capture.renderGate.width,
      height: capture.renderGate.height,
      revision: capture.revision,
      generation: capture.generation,
    })
    setStats(controller.stats)
  }, [open, captureResult])

  const statusText = error !== null
    ? error
    : !captureResult.ok
      ? captureResult.error
      : preview !== null
        ? `${preview.sourceLabel} · ${preview.outputWidth}×${preview.outputHeight} output · ${preview.width}×${preview.height} preview · rev ${preview.revision} · frame ${preview.frame}`
        : stats?.active === true || stats?.pending === true
          ? 'Rendering clean preview…'
          : 'Waiting for the output frame…'

  return (
    <div
      className={`output-monitor-dock${open ? ' output-monitor-dock--open' : ''}`}
      data-output-monitor-panel=""
      data-output-monitor-open={open ? 'true' : 'false'}
      data-output-monitor-active={stats?.active === true ? 'true' : 'false'}
      data-output-monitor-pending={stats?.pending === true ? 'true' : 'false'}
      data-output-monitor-visible={stats?.visible === false ? 'false' : 'true'}
      data-output-monitor-starts={String(stats?.starts ?? 0)}
      data-output-monitor-frames={String(stats?.framesPublished ?? 0)}
      data-output-monitor-disposed={String(stats?.sessionsDisposed ?? 0)}
      data-output-monitor-skipped-hidden={String(stats?.skippedHidden ?? 0)}
    >
      <button
        type="button"
        className="output-monitor-toggle"
        data-output-monitor-toggle=""
        aria-expanded={open}
        title="Toggle the clean output camera monitor"
        onClick={onToggle}
      >
        {open ? 'Hide monitor' : 'Output monitor'}
      </button>
      {open && (
        <aside
          className="output-monitor-body"
          data-output-monitor=""
          aria-label="Output camera monitor"
        >
          <header className="output-monitor-header">
            <span className="output-monitor-title">Output monitor</span>
            <span className="output-monitor-source" data-output-monitor-source="">
              {outputCameraName === null
                ? 'Current view (frozen)'
                : `Output · ${outputCameraName}`}
            </span>
          </header>
          <div className="output-monitor-controls">
            <label className="output-monitor-field">
              <span>Gate</span>
              <select
                data-output-monitor-gate=""
                aria-label="Output monitor gate"
                value={gateId}
                onChange={(event) => setGateId(event.target.value)}
              >
                {GIF_EXPORT_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              data-output-monitor-camera-helpers=""
              aria-pressed={cameraHelpersMode}
              title="Show selectable frusta and editable camera target handles"
              onClick={onToggleCameraHelpers}
            >
              Camera helpers
            </button>
            {outputCameraId === null && (
              <button
                type="button"
                data-output-monitor-use-view=""
                title="Freeze the current editor view as the monitor camera"
                onClick={onCaptureCurrentView}
              >
                Use current view
              </button>
            )}
          </div>
          <div
            className="output-monitor-frame"
            data-output-monitor-frame=""
            style={{
              aspectRatio: `${gate.width} / ${gate.height}`,
            }}
          >
            {preview !== null && (
              <img
                className="output-monitor-image"
                data-output-monitor-preview=""
                data-output-monitor-key={preview.key}
                data-output-monitor-revision={String(preview.revision)}
                data-output-monitor-playhead-frame={String(preview.frame)}
                data-output-monitor-width={String(preview.width)}
                data-output-monitor-height={String(preview.height)}
                src={preview.url}
                alt="Clean output camera preview"
              />
            )}
            <div
              className="output-monitor-guides"
              data-output-monitor-guides=""
              aria-hidden="true"
            >
              <span className="output-monitor-safe" />
            </div>
            {preview === null && (
              <p className="output-monitor-empty" data-output-monitor-empty="">
                {statusText}
              </p>
            )}
          </div>
          <p
            className="output-monitor-status"
            data-output-monitor-status=""
            role="status"
            aria-live="polite"
          >
            {statusText}
          </p>
        </aside>
      )}
    </div>
  )
}

interface WorkspaceCameraManagerProps {
  readonly selectedNamedCamera: NamedCameraRecord | undefined
  readonly selectedNamedCameraId: string | null
  readonly selectedOutputCameraId: string | null
  readonly startupCameraId: string | null
  readonly namedCameraName: string
  readonly onNamedCameraNameChange: (value: string) => void
  readonly onCaptureNamedCamera: (replace: boolean) => void
  readonly onRemoveNamedCamera: () => void
  readonly onToggleStartupCamera: () => void
  readonly onToggleOutputCamera: () => void
  readonly onToggleCameraLock: () => void
  readonly cameraHelpersMode: boolean
  readonly onToggleCameraHelpers: () => void

  readonly pilotName: string | null
  readonly onStartCameraPilot: () => void
  readonly onApplyCameraPilot: () => void
  readonly onCancelCameraPilot: () => void
  readonly canFocusSelection: boolean
  readonly onFocusSelectionFromCamera: () => void
  readonly onBeginOrbitPivotPick: () => void
  readonly orbitPivotPicked: boolean
  readonly onClearOrbitPivot: () => void
  readonly cameraMoveSpeed: number
  readonly onAdjustCameraSpeed: (direction: -1 | 1) => void

  readonly cameraInspectorDraft: CameraInspectorDraft | null
  readonly onUpdateCameraInspectorDraft: (
    patch: Partial<CameraInspectorDraft>,
  ) => void
  readonly cameraInspectorOrientation: CameraOrientationReadout | null
  readonly cameraInspectorFocalMm: number | null
  readonly sessionIsEditing: boolean
  readonly onApplyCameraBinding: () => void
  readonly onDetachCameraBinding: () => void
  readonly onApplyCameraInspector: () => void
}

function WorkspaceCameraManager({
  selectedNamedCamera,
  selectedNamedCameraId,
  selectedOutputCameraId,
  startupCameraId,
  namedCameraName,
  onNamedCameraNameChange,
  onCaptureNamedCamera,
  onRemoveNamedCamera,
  onToggleStartupCamera,
  onToggleOutputCamera,
  onToggleCameraLock,
  cameraHelpersMode,
  onToggleCameraHelpers,
  pilotName,
  onStartCameraPilot,
  onApplyCameraPilot,
  onCancelCameraPilot,
  canFocusSelection,
  onFocusSelectionFromCamera,
  onBeginOrbitPivotPick,
  orbitPivotPicked,
  onClearOrbitPivot,
  cameraMoveSpeed,
  onAdjustCameraSpeed,
  cameraInspectorDraft,
  onUpdateCameraInspectorDraft,
  cameraInspectorOrientation,
  cameraInspectorFocalMm,
  sessionIsEditing,
  onApplyCameraBinding,
  onDetachCameraBinding,
  onApplyCameraInspector,
}: WorkspaceCameraManagerProps) {
  const locked = selectedNamedCamera?.locked === true
  return (
    <details
      className="toolbar-disclosure toolbar-disclosure--camera"
      data-camera-manage=""
    >
      <summary
        className="toolbar-disclosure-summary"
        data-camera-manage-toggle=""
        aria-label="Manage saved cameras"
        title="Manage saved cameras"
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            const details = event.currentTarget.closest('details')
            if (details !== null) {
              details.open = !details.open
            }
          }
        }}
      >
        Manage
      </summary>
      <div
        className="toolbar-disclosure-panel toolbar-disclosure-panel--right"
        role="group"
        aria-label="Saved camera management"
      >
        <section
          className="camera-section"
          data-cameras-section=""
          aria-label="Cameras"
        >
          <span className="camera-section-title">Cameras</span>
          <input
            className="named-camera-name"
            aria-label="Named camera name"
            placeholder="Camera name"
            value={namedCameraName}
            onChange={(event) =>
              onNamedCameraNameChange(event.target.value)
            }
          />
          <button
            type="button"
            data-named-camera-capture=""
            onClick={() => onCaptureNamedCamera(false)}
          >
            Capture
          </button>
          <button
            type="button"
            data-named-camera-replace=""
            disabled={selectedNamedCamera === undefined || locked}
            title={
              locked ? 'Unlock the camera before replacing it' : undefined
            }
            onClick={() => onCaptureNamedCamera(true)}
          >
            Replace
          </button>
          <button
            type="button"
            data-named-camera-remove=""
            disabled={selectedNamedCamera === undefined || locked}
            title={
              locked ? 'Unlock the camera before removing it' : undefined
            }
            onClick={onRemoveNamedCamera}
          >
            Remove
          </button>
          <button
            type="button"
            data-named-camera-startup=""
            aria-pressed={
              selectedNamedCameraId !== null &&
              startupCameraId === selectedNamedCameraId
            }
            disabled={selectedNamedCamera === undefined}
            onClick={onToggleStartupCamera}
          >
            Startup
          </button>
          <button
            type="button"
            data-named-camera-output=""
            aria-pressed={
              selectedNamedCameraId !== null &&
              selectedOutputCameraId === selectedNamedCameraId
            }
            disabled={selectedNamedCamera === undefined}
            title="Use this saved camera as the explicit output camera, independent of startup"
            onClick={onToggleOutputCamera}
          >
            Output
          </button>
          <button
            type="button"
            data-named-camera-lock=""
            aria-pressed={locked}
            disabled={selectedNamedCamera === undefined}
            title={
              locked
                ? 'Unlock this camera to edit, replace or remove it'
                : 'Lock this camera against edits, replacement and removal'
            }
            onClick={onToggleCameraLock}
          >
            Lock
          </button>
          <button
            type="button"
            data-camera-helpers-toggle=""
            aria-pressed={cameraHelpersMode}
            title="Show selectable camera frusta and editable target handles in the viewport"
            onClick={onToggleCameraHelpers}
          >
            Helpers
          </button>
        </section>
        <section
          className="camera-pilot-section"
          data-camera-pilot-panel=""
          aria-label="Camera pilot"
        >
          <span className="camera-section-title">Pilot</span>
          {pilotName === null ? (
            <button
              type="button"
              data-camera-pilot=""
              disabled={
                selectedNamedCamera === undefined ||
                locked ||
                sessionIsEditing
              }
              title={
                locked
                  ? 'Unlock the camera before piloting it'
                  : selectedNamedCamera === undefined
                    ? 'Select a saved camera to pilot'
                    : 'Pilot this saved camera as a draft, then Apply or Cancel'
              }
              onClick={onStartCameraPilot}
            >
              Pilot
            </button>
          ) : (
            <>
              <span
                className="camera-pilot-draft"
                data-camera-pilot-draft=""
              >
                Draft · {pilotName}
              </span>
              <button
                type="button"
                data-camera-pilot-apply=""
                disabled={sessionIsEditing}
                title="Apply the pilot draft as one undoable camera edit"
                onClick={onApplyCameraPilot}
              >
                Apply
              </button>
              <button
                type="button"
                data-camera-pilot-cancel=""
                title="Cancel and restore the exact pre-pilot view (Esc)"
                onClick={onCancelCameraPilot}
              >
                Cancel
              </button>
            </>
          )}
          <button
            type="button"
            data-camera-pilot-focus=""
            disabled={!canFocusSelection}
            title="Focus the selected part or group and make its centre the orbit pivot"
            onClick={onFocusSelectionFromCamera}
          >
            Focus
          </button>
          <button
            type="button"
            data-camera-pilot-pick-pivot=""
            title="Pick a surface point for the orbit pivot; Esc cancels"
            onClick={onBeginOrbitPivotPick}
          >
            Pick Pivot
          </button>
          {orbitPivotPicked && (
            <button
              type="button"
              data-camera-pilot-clear-pivot=""
              title="Return the orbit pivot to the look target"
              onClick={onClearOrbitPivot}
            >
              Clear Pivot
            </button>
          )}
          <button
            type="button"
            data-camera-speed-down=""
            title="Decrease fly speed ([)"
            onClick={() => onAdjustCameraSpeed(-1)}
          >
            Speed −
          </button>
          <span
            className="camera-speed-value"
            data-camera-speed-value=""
          >
            {cameraMoveSpeed.toFixed(2)}×
          </span>
          <button
            type="button"
            data-camera-speed-up=""
            title="Increase fly speed (])"
            onClick={() => onAdjustCameraSpeed(1)}
          >
            Speed +
          </button>
        </section>
        <section
          className="camera-inspector"
          data-camera-inspector=""
          aria-label="Camera inspector"
        >
          <span className="camera-section-title">Inspector</span>
          {selectedNamedCamera === undefined ||
          cameraInspectorDraft === null ? (
            <span
              className="panel-hint"
              data-camera-inspector-empty=""
            >
              Select a saved camera to inspect.
            </span>
          ) : (
            <>
              <div className="camera-inspector-group">
                {(
                  [
                    ['Name', 'name'],
                    ['Position X', 'positionX'],
                    ['Position Y', 'positionY'],
                    ['Position Z', 'positionZ'],
                    ['Target X', 'targetX'],
                    ['Target Y', 'targetY'],
                    ['Target Z', 'targetZ'],
                    ['Up X', 'upX'],
                    ['Up Y', 'upY'],
                    ['Up Z', 'upZ'],
                  ] as const
                ).map(([label, field]) => (
                  <label key={field} className="camera-inspector-field">
                    <span>{label}</span>
                    <input
                      className="camera-inspector-input"
                      data-camera-inspector-field={field}
                      aria-label={`Camera ${label}`}
                      disabled={locked}
                      value={cameraInspectorDraft[field]}
                      onChange={(event) =>
                        onUpdateCameraInspectorDraft({
                          [field]: event.target.value,
                        } as Partial<CameraInspectorDraft>)
                      }
                    />
                  </label>
                ))}
              </div>
              <div className="camera-inspector-group">
                <label className="camera-inspector-field">
                  <span>Projection</span>
                  <select
                    className="camera-inspector-input"
                    data-camera-inspector-field="projection"
                    aria-label="Camera projection"
                    disabled={locked}
                    value={cameraInspectorDraft.projection}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        projection:
                          event.target.value === 'orthographic'
                            ? 'orthographic'
                            : 'perspective',
                      })
                    }
                  >
                    <option value="perspective">Perspective</option>
                    <option value="orthographic">Orthographic</option>
                  </select>
                </label>
                <label className="camera-inspector-field">
                  <span>Vertical FOV°</span>
                  <input
                    className="camera-inspector-input"
                    data-camera-inspector-field="fovDegrees"
                    aria-label="Camera vertical FOV"
                    disabled={
                      locked ||
                      cameraInspectorDraft.projection !== 'perspective'
                    }
                    value={cameraInspectorDraft.fovDegrees}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        fovDegrees: event.target.value,
                      })
                    }
                  />
                </label>
                <label className="camera-inspector-field">
                  <span>Ortho height</span>
                  <input
                    className="camera-inspector-input"
                    data-camera-inspector-field="orthoHeight"
                    aria-label="Camera ortho height"
                    disabled={
                      locked ||
                      cameraInspectorDraft.projection !== 'orthographic'
                    }
                    value={cameraInspectorDraft.orthoHeight}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        orthoHeight: event.target.value,
                      })
                    }
                  />
                </label>
                <label className="camera-inspector-field">
                  <span>Shift X</span>
                  <input
                    className="camera-inspector-input"
                    data-camera-inspector-field="shiftX"
                    aria-label="Camera shift X"
                    disabled={locked}
                    value={cameraInspectorDraft.shiftX}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        shiftX: event.target.value,
                      })
                    }
                  />
                </label>
                <label className="camera-inspector-field">
                  <span>Shift Y</span>
                  <input
                    className="camera-inspector-input"
                    data-camera-inspector-field="shiftY"
                    aria-label="Camera shift Y"
                    disabled={locked}
                    value={cameraInspectorDraft.shiftY}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        shiftY: event.target.value,
                      })
                    }
                  />
                </label>
                <label className="camera-inspector-field">
                  <span>Near</span>
                  <input
                    className="camera-inspector-input"
                    data-camera-inspector-field="near"
                    aria-label="Camera near plane"
                    disabled={locked}
                    value={cameraInspectorDraft.near}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        near: event.target.value,
                      })
                    }
                  />
                </label>
                <label className="camera-inspector-field">
                  <span>Far</span>
                  <input
                    className="camera-inspector-input"
                    data-camera-inspector-field="far"
                    aria-label="Camera far plane"
                    disabled={locked}
                    value={cameraInspectorDraft.far}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        far: event.target.value,
                      })
                    }
                  />
                </label>
              </div>
              <div className="camera-inspector-group">
                <label className="camera-inspector-field">
                  <span>Ride node</span>
                  <input
                    className="camera-inspector-input"
                    data-camera-inspector-field="attachmentNodeId"
                    aria-label="Camera ride node"
                    placeholder="Part or group id (blank to clear)"
                    disabled={locked}
                    value={cameraInspectorDraft.attachmentNodeId}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        attachmentNodeId: event.target.value,
                      })
                    }
                  />
                </label>
                {(
                  [
                    ['Ride offset X', 'attachmentOffsetX'],
                    ['Ride offset Y', 'attachmentOffsetY'],
                    ['Ride offset Z', 'attachmentOffsetZ'],
                  ] as const
                ).map(([label, field]) => (
                  <label key={field} className="camera-inspector-field">
                    <span>{label}</span>
                    <input
                      className="camera-inspector-input"
                      data-camera-inspector-field={field}
                      aria-label={`Camera ${label}`}
                      placeholder="blank preserves pose"
                      disabled={locked}
                      value={cameraInspectorDraft[field]}
                      onChange={(event) =>
                        onUpdateCameraInspectorDraft({
                          [field]: event.target.value,
                        } as Partial<CameraInspectorDraft>)
                      }
                    />
                  </label>
                ))}
                <label className="camera-inspector-field">
                  <span>Ride space</span>
                  <select
                    className="camera-inspector-input"
                    data-camera-inspector-field="attachmentSpace"
                    aria-label="Camera ride offset space"
                    disabled={locked}
                    value={cameraInspectorDraft.attachmentSpace}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        attachmentSpace:
                          event.target.value === 'world' ? 'world' : 'local',
                      })
                    }
                  >
                    <option value="local">Local</option>
                    <option value="world">World</option>
                  </select>
                </label>
                <label className="camera-inspector-field">
                  <span>Aim node</span>
                  <input
                    className="camera-inspector-input"
                    data-camera-inspector-field="aimNodeId"
                    aria-label="Camera aim node"
                    placeholder="Part or group id (blank to clear)"
                    disabled={locked}
                    value={cameraInspectorDraft.aimNodeId}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        aimNodeId: event.target.value,
                      })
                    }
                  />
                </label>
                {(
                  [
                    ['Aim offset X', 'aimOffsetX'],
                    ['Aim offset Y', 'aimOffsetY'],
                    ['Aim offset Z', 'aimOffsetZ'],
                  ] as const
                ).map(([label, field]) => (
                  <label key={field} className="camera-inspector-field">
                    <span>{label}</span>
                    <input
                      className="camera-inspector-input"
                      data-camera-inspector-field={field}
                      aria-label={`Camera ${label}`}
                      placeholder="blank preserves pose"
                      disabled={locked}
                      value={cameraInspectorDraft[field]}
                      onChange={(event) =>
                        onUpdateCameraInspectorDraft({
                          [field]: event.target.value,
                        } as Partial<CameraInspectorDraft>)
                      }
                    />
                  </label>
                ))}
                <label className="camera-inspector-field">
                  <span>Aim space</span>
                  <select
                    className="camera-inspector-input"
                    data-camera-inspector-field="aimSpace"
                    aria-label="Camera aim offset space"
                    disabled={locked}
                    value={cameraInspectorDraft.aimSpace}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        aimSpace:
                          event.target.value === 'world' ? 'world' : 'local',
                      })
                    }
                  >
                    <option value="local">Local</option>
                    <option value="world">World</option>
                  </select>
                </label>
                <label className="camera-inspector-field">
                  <span>Aim roll°</span>
                  <input
                    className="camera-inspector-input"
                    data-camera-inspector-field="aimRollDegrees"
                    aria-label="Camera aim roll"
                    placeholder="blank preserves pose"
                    disabled={locked}
                    value={cameraInspectorDraft.aimRollDegrees}
                    onChange={(event) =>
                      onUpdateCameraInspectorDraft({
                        aimRollDegrees: event.target.value,
                      })
                    }
                  />
                </label>
                <button
                  type="button"
                  data-camera-inspector-bind=""
                  disabled={locked || sessionIsEditing}
                  title="Bind or update ride/aim offsets as one undoable edit; blank offsets preserve the current world pose"
                  onClick={onApplyCameraBinding}
                >
                  Apply binding
                </button>
                <button
                  type="button"
                  data-camera-inspector-detach=""
                  disabled={
                    locked ||
                    selectedNamedCamera.binding === undefined ||
                    sessionIsEditing
                  }
                  title="Detach at the current frame without a jump and bake world-space keys"
                  onClick={onDetachCameraBinding}
                >
                  Detach binding
                </button>
              </div>
              <div className="camera-inspector-readouts">
                <span data-camera-inspector-rotation="">
                  Rotation{' '}
                  {cameraInspectorOrientation === null
                    ? '—'
                    : `${cameraInspectorOrientation.rotationDegrees.x.toFixed(1)}, ${cameraInspectorOrientation.rotationDegrees.y.toFixed(1)}, ${cameraInspectorOrientation.rotationDegrees.z.toFixed(1)}°`}
                </span>
                <span data-camera-inspector-roll="">
                  Roll{' '}
                  {cameraInspectorOrientation === null
                    ? '—'
                    : `${cameraInspectorOrientation.rollDegrees.toFixed(1)}°`}
                </span>
                <span data-camera-inspector-focal="">
                  Focal{' '}
                  {cameraInspectorFocalMm === null
                    ? '—'
                    : `${cameraInspectorFocalMm.toFixed(1)} mm`}
                </span>
              </div>
              <button
                type="button"
                data-camera-inspector-apply=""
                disabled={locked || sessionIsEditing}
                title={
                  locked
                    ? 'Unlock the camera before editing its shot'
                    : 'Apply the inspector values as one undoable edit'
                }
                onClick={onApplyCameraInspector}
              >
                Apply camera
              </button>
            </>
          )}
        </section>
      </div>
    </details>
  )
}


/**
 * F2 live stage: subscribes the viewport + output monitor to the FULL
 * workspace snapshot so pose, T1 texture view, motion review, camera
 * animation sample (F1 receipt sequence) and the monitor playhead all
 * derive from the SAME publication, while the App shell above subscribes
 * only to the structural snapshot and does not re-render on advances.
 * Rollback: rebind the shell to `getSnapshot` and render this stage's
 * children inline again (the resolver/clock/recorder wiring is unchanged).
 */
function LiveAnimationStage(props: {
  readonly workspace: AnimationWorkspaceController
  readonly activeClip: AnimationClip | null
  readonly document: ProjectDocument
  readonly baseline: ProjectDocument | undefined
  readonly resolver: TextureKeyResolver
  readonly workspaceActive: boolean
  readonly currentPlan: ChainPreview | null
  readonly motionReviewActive: boolean
  readonly motionReviewOffset: Vec3
  readonly motionReviewCount: number
  readonly selectedNodeId: string | null
  readonly baseHiddenPartIds: ReadonlySet<string>
  readonly children: (live: {
    readonly active: boolean
    readonly frame: number
    readonly playing: boolean
    readonly activeClipId: string | null
    readonly publishSequence: number
    readonly poseOverrides: AnimationWorkspaceSnapshot['poseOverrides']
    readonly renderedDocument: ProjectDocument
    readonly propertyDocument: ProjectDocument
    readonly propertyHiddenPartIds: ReadonlySet<string>
    readonly propertyOverlay: AnimationWorkspaceSnapshot['propertyOverlay']
    readonly motionReview: ReturnType<typeof sampleMotionReview> | null
  }) => ReactNode
}): ReactNode {
  const live = useSyncExternalStore(
    props.workspace.subscribe,
    props.workspace.getSnapshot,
    props.workspace.getSnapshot,
  )
  const renderedDocument = useMemo(
    () => props.workspaceActive
      ? props.resolver.resolve(props.baseline ?? props.document, props.activeClip, live.frame)
      : (props.baseline ?? props.document),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resolver is a stable singleton prop
    [props.workspaceActive, props.baseline, props.document, props.activeClip, live.frame],
  )
  const previewOverrides = useMemo(() => {
    if (!props.currentPlan) return live.poseOverrides
    const poses = new Map(live.poseOverrides)
    for (const { nodeId, key } of props.currentPlan.keys) {
      if (key.frame === live.frame) poses.set(nodeId, key)
    }
    return poses
  }, [props.currentPlan, live.poseOverrides, live.frame])
  const motionReview = useMemo(() => {
    if (!props.motionReviewActive || props.activeClip === null || props.selectedNodeId === null) return null
    try {
      return sampleMotionReview(props.document, props.activeClip, props.selectedNodeId, live.frame,
        props.motionReviewOffset, props.motionReviewCount, props.motionReviewCount)
    } catch {
      return null
    }
  }, [props.motionReviewActive, props.activeClip, props.selectedNodeId, props.document, live.frame, props.motionReviewOffset, props.motionReviewCount])
  const propertySample = useMemo(
    () =>
      effectiveDocumentForAnimationSample(
        renderedDocument,
        live.propertyOverlay ?? { frame: live.frame, values: [] },
        props.baseHiddenPartIds,
      ),
    [renderedDocument, live.propertyOverlay, props.baseHiddenPartIds],
  )
  return props.children({
    active: live.active,
    frame: live.frame,
    playing: live.playing,
    activeClipId: live.activeClipId,
    publishSequence: live.publishSequence,
    poseOverrides: previewOverrides,
    renderedDocument,
    propertyDocument: propertySample.document,
    propertyHiddenPartIds: propertySample.hiddenPartIds,
    propertyOverlay: live.propertyOverlay,
    motionReview,
  })
}

/**
 * F2: keeps the root `data-animation-frame` / `data-animation-target-scale`
 * attributes current per publish via an imperative dataset write, so the
 * shell itself never subscribes to fractional advances.
 */
function LiveRootAnimationAttributes(props: {
  readonly workspace: AnimationWorkspaceController
  readonly rootRef: RefObject<HTMLDivElement | null>
  readonly selectedNodeId: string | null
  readonly fallbackScale: Vec3 | null
}): null {
  const live = useSyncExternalStore(
    props.workspace.subscribe,
    props.workspace.getSnapshot,
    props.workspace.getSnapshot,
  )
  useEffect(() => {
    const element = props.rootRef.current
    if (element === null) {
      return
    }
    element.dataset.animationFrame = String(Math.round(live.frame))
    const scale = props.selectedNodeId === null
      ? props.fallbackScale
      : (live.poseOverrides.get(props.selectedNodeId)?.scale ?? props.fallbackScale)
    element.dataset.animationTargetScale = scale === null ? '' : formatVec(scale)
  }, [live, props.rootRef, props.selectedNodeId, props.fallbackScale])
  return null
}

export default function App() {
  const desktopRuntime = isDesktopRuntime()
  const myProps = useMyProps()
  const [recentPropKeys, setRecentPropKeys] = useState<string[]>(() => {
    try {
      const stored = window.localStorage.getItem('lowpoly-modler.add-recent-props.v1')
      const parsed: unknown = stored === null ? [] : JSON.parse(stored)
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string').slice(0, 8) : []
    } catch { return [] }
  })
  const palettePreviewActiveRef = useRef(false)
  const rememberProp = (provider: 'built-in' | 'my-prop', id: string): void => {
    const key = `${provider}:${id}`
    setRecentPropKeys((current) => {
      const next = [key, ...current.filter((item) => item !== key)].slice(0, 8)
      try { window.localStorage.setItem('lowpoly-modler.add-recent-props.v1', JSON.stringify(next)) } catch { /* recent list remains available for this session */ }
      return next
    })
  }
  const [recoveryCache] = useState(() => new UnsavedRecoveryArchiveCache())
  const [recoveryCoordinator] = useState(
    () => new UnsavedRecoveryCoordinator({ cache: recoveryCache }),
  )
  // fpi: a dirty snapshot persisted before an unexpected renderer reload
  // (dev full-reload, manual reload, WKWebView crash) folds back into the
  // fresh session below; absent/corrupt snapshots start empty as before.
  const [recoveredProject] = useState(() =>
    loadUnsavedRecovery(browserUnsavedRecoveryStorage(), {
      cache: recoveryCache,
    }),
  )
  const [starterSurfaceOpen, setStarterSurfaceOpen] = useState(
    () => recoveredProject === null && !readSavedSkip(STARTER_SKIP_KEY),
  )
  const [skipStarterSurface, setSkipStarterSurface] = useState(
    () => readSavedSkip(STARTER_SKIP_KEY),
  )
  const [starterGuideOpen, setStarterGuideOpen] = useState(false)
  const [skipStarterGuide, setSkipStarterGuide] = useState(
    () => readSavedSkip(GUIDE_SKIP_KEY),
  )
  const [session] = useState(() => {
    if (recoveredProject === null) {
      return new EditorSession(createNewSessionDocument())
    }
    const restored = new EditorSession(recoveredProject.document)
    restored.restoreRecoveredDocument(recoveredProject.document, {
      revision: recoveredProject.revision,
      generation: recoveredProject.generation,
    })
    return restored
  })
  // Locked paint-layout guard on the session commit boundary (GUI
  // commits): geometry/UV changes to a locked sheet reject here;
  // pixel-only edits pass (digest excludes pixels), undo/redo exempt.
  useEffect(() => {
    session.setEditGuard((before, after) => {
      const violations = findLayoutViolations(before, after)
      return violations.length > 0
        ? `Locked paint layout changed · ${violations[0].textureId}: ${violations[0].reason}`
        : null
    })
    return () => session.setEditGuard(null)
  }, [session])
  // Single Open/New replacement boundary: owns the project generation and
  // file-request identity. Adapters are refreshed below once the host-app
  // callbacks they invoke are defined.
  const [projectLifecycle] = useState(() => {
    const lifecycle = new ProjectLifecycle(session)
    if (recoveredProject !== null) {
      lifecycle.restoreRecoveredProject({
        savedDocument: recoveredProject.savedDocument,
        savedRevision: recoveredProject.savedRevision,
        generation: recoveredProject.lifecycleGeneration,
      })
    }
    return lifecycle
  })
  const [viewportGesture] = useState(() => new ViewportGesture())
  const [animationWorkspace] = useState(
    () => new AnimationWorkspaceController(),
  )
  // F1: opt-in (?runwayDiagnostics=1), disabled by default, per-viewport recorder.
  const [playbackRecorder] = useState(() => new PlaybackFrameRecorder({
    enabled: typeof window !== 'undefined'
      ? isPlaybackDiagnosticsEnabled(window.location.search) : false,
  }))
  useEffect(() => {
    animationWorkspace.setDiagnosticListener((info) => {
      if (info.kind !== 'advance') playbackRecorder.clearPendingAdvance()
      playbackRecorder.publish(info.sequence, { clipId: info.clipId, frame: info.frame }, info.at, info.kind)
    })
    return () => animationWorkspace.setDiagnosticListener(null)
  }, [animationWorkspace, playbackRecorder])
  const [branchResetPlan, setBranchResetPlan] = useState<{
    plan: AnimationBranchResetPlan
    revision: number
  } | null>(null)
  // F2: the shell subscribes to the STRUCTURAL snapshot only (active/clip/
  // playing/auto-key/staged + paused frame/pose). Fractional advances do not
  // re-render App; live leaves (LiveAnimationStage, timeline transport/
  // tracks/panel attributes, LiveRootAnimationAttributes) subscribe to the
  // full snapshot, and action boundaries read `getSnapshot()` fresh.
  const animation = useSyncExternalStore(
    animationWorkspace.subscribeStructural,
    animationWorkspace.getStructuralSnapshot,
    animationWorkspace.getStructuralSnapshot,
  )
  const [document, setDocument] = useState(() => session.document)
  const [sessionCommitRevision, setSessionCommitRevision] = useState(
    () => session.revision,
  )
  const [transformPosePreview, setTransformPosePreview] =
    useState<TransformPosePreview | null>(null)
  const [recoveryBaselineTick, setRecoveryBaselineTick] = useState(0)
  const recoveredSelection =
    recoveredProject === null
      ? null
      : sanitizeUnsavedRecoverySelection(
          recoveredProject.selection,
          recoveredProject.document,
        )
  const [selectedPartIds, setSelectedPartIds] = useState<string[]>(
    () => recoveredSelection?.partIds ?? [],
  )
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(
    () => recoveredSelection?.groupIds[0] ?? null,
  )
  // X9 trial: duplicate-along-axis inputs (axis/count/spacing shown before apply).
  const [duplicateRowAxis, setDuplicateRowAxis] = useState<MirrorAxis>('x')
  const [duplicateRowCount, setDuplicateRowCount] = useState('3')
  const [duplicateRowSpacing, setDuplicateRowSpacing] = useState('1')
  // X8 trial: align/distribute preview (axis + staged plan; cancel = no commit).
  const [alignDistributeAxis, setAlignDistributeAxis] =
    useState<AlignAxis>('y')
  const [alignDistributePreviewState, setAlignDistributePreviewState] =
    useState<{
      kind: AlignDistributeKind
      axis: AlignAxis
      signature: string
    } | null>(null)
  const [alignDistributeReason, setAlignDistributeReason] = useState<
    string | null
  >(null)
  // X6 trial: last allowlisted action (duplicate / numeric move) for
  // Repeat via Find. Generation-scoped; cleared on project replacement.
  const [repeatRecord, setRepeatRecord] = useState<RepeatRecordState>(() =>
    initialRepeatState(projectLifecycle.generation),
  )
  const [joinDestinationId, setJoinDestinationId] = useState<string | null>(
    null,
  )
  const [weldDestinationId, setWeldDestinationId] = useState<string | null>(
    null,
  )
  const [weldBusy, setWeldBusy] = useState(false)
  /**
   * 15i: last Join/Weld outcome pinned to the selection+destination it ran
   * against, so its error/cancellation stays beside its action (not only in
   * the global status line) and disappears once the operator picks a new
   * selection or destination. Success outcomes are also mirrored to the
   * shared status line; failures leave the selection untouched, so they
   * remain visible at the button that produced them.
   */
  const [joinOutcome, setJoinOutcome] = useState<{
    signature: string
    tone: OperationTone
    message: string
  } | null>(null)
  const [weldOutcome, setWeldOutcome] = useState<{
    signature: string
    tone: OperationTone
    message: string
  } | null>(null)
  /** Session-only view flags; never written into the project or export. */
  const [hiddenPartIds, setHiddenPartIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  )
  const [lockedPartIds, setLockedPartIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  )
  /** X2: transient solo layer (session UI only; never persisted/dirty). */
  const [soloTarget, setSoloTarget] = useState<SoloTarget | null>(null)
  // vxdf.8: session-only rig hierarchy search/collapse/mask/collection state.
  // Selection is derived from the existing selected-node state below.
  const [rigTreeState, setRigTreeState] = useState<RigTreeState>(() =>
    createRigTreeState(),
  )
  /**
   * Session-only memory of the last multi-part hidden subset. Restore puts
   * exactly these parts back without touching the project, export or other
   * hidden parts.
   */
  const [restoreHiddenSubset, setRestoreHiddenSubset] = useState<string[]>([])
  const [interactionMode, setInteractionMode] =
    useState<CameraInteractionMode>('orbit')
  const [cameraView, setCameraView] =
    useState<ActiveCameraView>('perspective')
  /** Named-camera picker selection (R16); recall is transient, capture is persistent. */
  const [selectedNamedCameraId, setSelectedNamedCameraId] =
    useState<string | null>(null)
  const selectedNamedCameraIdRef = useRef<string | null>(selectedNamedCameraId)
  selectedNamedCameraIdRef.current = selectedNamedCameraId
  const recalledPickerStateRef = useRef<{
    generation: number
    selectedId: string | null
    orbitPivotPicked: boolean
  } | null>(null)
  const [namedCameraName, setNamedCameraName] = useState('')
  const [cameraInspectorDraft, setCameraInspectorDraft] =
    useState<CameraInspectorDraft | null>(null)
  const [cameraPilot, setCameraPilot] = useState<CameraPilotState | null>(null)
  const cameraPilotRef = useRef<CameraPilotState | null>(null)
  cameraPilotRef.current = cameraPilot
  const [cameraMoveSpeed, setCameraMoveSpeed] = useState(1)
  const [outputMonitorOpen, setOutputMonitorOpen] = useState(false)
  const [outputMonitorViewportPose, setOutputMonitorViewportPose] =
    useState<ShotCameraPose | null>(null)
  const [cameraHelpersMode, setCameraHelpersMode] = useState(false)
  const [orbitPivotPicked, setOrbitPivotPicked] = useState(false)
  const orbitPivotPickedRef = useRef(false)
  orbitPivotPickedRef.current = orbitPivotPicked
  /** FL8.13 flythrough path draft (session UI state, not a document field). */
  const [flythroughEditing, setFlythroughEditing] = useState(false)
  const [flythroughPoints, setFlythroughPoints] = useState<Vec3[]>([])
  const [flythroughClosed, setFlythroughClosed] = useState(false)
  const [flythroughSelectedPoint, setFlythroughSelectedPoint] = useState<
    number | null
  >(null)
  const [transformTool, setTransformTool] = useState<TransformTool>('move')
  const [animateTool, setAnimateTool] = useState<AnimateTool>('move')
  const [editorMode, setEditorMode] = useState<EditorMode>('object')
  // vxdf.1: session-only workspace navigation and viewport display. Neither
  // is written into the project, exports or undo history.
  const [workspaceState, setWorkspaceState] = useState<WorkspaceState>(() =>
    createInitialWorkspaceState(),
  )
  const workspaceStateRef = useRef(workspaceState)
  workspaceStateRef.current = workspaceState
  const [viewportDisplay, setViewportDisplay] = useState(() =>
    createDefaultViewportDisplayState(),
  )
  const viewportDisplayEffective = useMemo(
    () => effectiveViewportDisplay(viewportDisplay),
    [viewportDisplay],
  )
  const applyViewportDisplayAction = useCallback(
    (action: ViewportDisplayAction) => {
      setViewportDisplay((current) => reduceViewportDisplay(current, action))
    },
    [],
  )
  // vxdf.7: session-only rig overlay style/X-Ray/toggle preferences. Never
  // persisted; the Bones on/off switch stays in viewportDisplay above.
  const [rigViewportPreferences, setRigViewportPreferences] =
    useState<RigViewportPreferences>(() => ({
      ...DEFAULT_RIG_VIEWPORT_PREFERENCES,
    }))
  const applyRigViewportPreferences = useCallback(
    (patch: RigViewportPreferencesPatch) => {
      setRigViewportPreferences((current) =>
        mergeRigViewportPreferences(current, patch),
      )
    },
    [],
  )
  const [rigDisplayScope, setRigDisplayScope] = useState<RigDisplayScope>(
    () => ({ kind: 'all' }),
  )
  const workspaceAnimationActive = workspaceShowsAnimation(workspaceState)
  // vxdf.9: session-only Rig/Pose editing submode. Entering Animate and project
  // replacement default to Pose through the shared .18 reducer; pending work
  // blocks switching instead of baking or discarding implicitly.
  const [animationEditMode, setAnimationEditMode] =
    useState<AnimationEditModeState>(() => createAnimationEditModeState())
  const animationEditModeRef = useRef(animationEditMode)
  animationEditModeRef.current = animationEditMode
  const animationEditSubmode = animationEditMode.submode
  const [setPivotEnabled, setSetPivotEnabled] = useState(false)
  const [attachPending, setAttachPending] = useState(false)
  /** Rig opt-in: convert keyed motion across a static reparent frame change. */
  const [preserveMotionOnReparent, setPreserveMotionOnReparent] = useState(false)
  const [sharedRigNamespace, setSharedRigNamespace] = useState('')
  const [selectedFaceIds, setSelectedFaceIds] = useState<string[]>(
    () => recoveredSelection?.faceIds ?? [],
  )
  const [hoveredFace, setHoveredFace] = useState<{
    partId: string
    faceId: string
  } | null>(null)
  const [selectedCornerIds, setSelectedCornerIds] = useState<string[]>([])
  const [shapePointEditing, setShapePointEditing] = useState(false)
  const [edgeLengthDraft, setEdgeLengthDraft] = useState('')
  const [chainPlan, setChainPlan] = useState<ChainPreview | null>(null)
  const [motionReviewEnabled, setMotionReviewEnabled] = useState(false)
  const [motionReviewCount, setMotionReviewCount] = useState(2)
  const [motionReviewOffset, setMotionReviewOffset] = useState<Vec3>({ x: 0, y: 0, z: 0 })
  const [proportionalEnabled, setProportionalEnabled] = useState(false)
  const [proportionalRadius, setProportionalRadius] = useState('0.5')
  const [proportionalSymmetry, setProportionalSymmetry] = useState(false)
  const [cutFacePreview, setCutFacePreview] = useState<{
    partId: string
    faceId: string
    revision: number
    /** X7: when set, this preview adjusts the committed cut from its baseline. */
    postCommit?: CommittedCutAdjustment
  } | null>(null)
  // X7 trial: last committed cut that may still be adjusted at the tip.
  const [committedCutAdjust, setCommittedCutAdjust] =
    useState<CommittedCutAdjustment | null>(null)
  // X7 trial: staged Join Parts preview (discard = cancel, zero change).
  const [joinPartsPreview, setJoinPartsPreview] = useState<{
    partIds: readonly string[]
    destinationId: string
    revision: number
  } | null>(null)
  const [cutFaceDirection, setCutFaceDirection] =
    useState<CutFaceDirection>(0)
  const [cutFaceDraft, setCutFaceDraft] = useState('50')
  const [bevelPreview, setBevelPreview] = useState<{
    partId: string
    vertexIds: readonly [string, string]
    revision: number
  } | null>(null)
  const [bevelWidthDraft, setBevelWidthDraft] = useState('')
  const [bevelSegments, setBevelSegments] = useState<BevelSegments>(1)
  const [autoJoinOnPull, setAutoJoinOnPull] = useState(false)
  const [snapEnabled, setSnapEnabled] = useState(true)
  const [snapSettings, setSnapSettings] = useState(defaultSnapSettings)
  const [vertexSnapEnabled, setVertexSnapEnabled] = useState(false)
  // Session-only lighting-helper visibility (L03): drives the panel
  // Helpers toggle and the viewport sun overlay; never persisted.
  const [helpersVisible, setHelpersVisible] = useState(true)
  // vxdf.3: the Viewport overlays Helpers preference and Clean View both mask
  // light/camera helpers without forgetting the session toggle above.
  const effectiveViewportHelpersVisible =
    helpersVisible && viewportDisplayEffective.overlays.helpers
  // Session-only selected point light (L04): drives the panel Select
  // toggles and the viewport gizmo; separate from part selection.
  const [selectedPointLightId, setSelectedPointLightId] = useState<string | null>(null)
  // Saved presentation (R12/R13): display controls read/write the
  // committed presentation record; absence means legacy defaults.
  const presentation = document.presentation
  const ditheredLighting = presentation?.ditheredLighting ?? true
  // 7t3.2 temporary normal-map lit comparison (session-only): continuous
  // unbanded lighting + a movable comparison sun, both preview-only and
  // never persisted. Off = ordinary viewport appearance exactly.
  const [normalLitPreview, setNormalLitPreview] = useState(false)
  const [normalLitLight, setNormalLitLight] = useState({
    azimuthDegrees: -35,
    elevationDegrees: 35,
  })
  const presentationAntialias = presentation?.antialias ?? true
  const presentationOutlines = presentation?.outlines ?? false
  // Lighting controls (M11): authored presentation values or legacy defaults.
  const lightingValues = resolveLightingControlValues(presentation)
  const presentationBackground = presentation?.background
  const presentationBackgroundValue = backgroundSelectValue(presentationBackground)
  const selectedNamedCamera = namedCameras(document).find(
    (camera) => camera.id === selectedNamedCameraId,
  )
  const selectedNamedCameraKey =
    selectedNamedCamera === undefined ? '' : JSON.stringify(selectedNamedCamera)
  const selectedOutputCameraId = outputCameraIdOf(document)

  // X12 trial: read-only intended GIF output beside the export buttons,
  // resolved from the same selectors the GIF dialog freezes on open
  // (committed document, animationWorkspace active clip, output camera).
  // Pure derivation — it never moves the paused frame or camera, and the
  // export dialogs remain the only paths that capture or write files.
  // viewportAvailable:true assumes the bar only renders in Render, where
  // the viewport is mounted; the dialog itself freezes getShotCamera() at
  // open. (Reading viewportRef.current presence at memo time is not a
  // reliable reactive source, so this stays a documented assumption.)
  const renderExportSummary = useMemo(
    () =>
      resolveExportSummary({
        document,
        format: 'gif',
        activeClipId: animation.activeClipId,
        viewportAvailable: true,
        hiddenPartIds,
        returnDestinationLabel: renderReturnDestinationLabel(workspaceState),
      }),
    [document, animation.activeClipId, hiddenPartIds, workspaceState],
  )

  // FL8.13: reset the path draft when the selected camera or project changes.
  // Kept out of document edits so dragging/point edits survive normal undo or
  // camera inspector changes until the user resets or bakes the path.
  const flythroughSeedPoints = (
    camera: NamedCameraRecord | undefined,
  ): Vec3[] => {
    if (camera === undefined) return []
    return [
      { ...camera.position },
      {
        x: (camera.position.x + camera.target.x) / 2,
        y: (camera.position.y + camera.target.y) / 2,
        z: (camera.position.z + camera.target.z) / 2,
      },
      { ...camera.target },
    ]
  }
  useEffect(() => {
    setFlythroughEditing(false)
    setFlythroughClosed(false)
    setFlythroughSelectedPoint(null)
    const camera = namedCameras(document).find(
      (candidate) => candidate.id === selectedNamedCameraId,
    )
    setFlythroughPoints(flythroughSeedPoints(camera))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedNamedCameraId, projectLifecycle.generation])
  let cameraInspectorOrientation: CameraOrientationReadout | null = null
  let cameraInspectorFocalMm: number | null = null
  if (selectedNamedCamera !== undefined) {
    try {
      cameraInspectorOrientation = cameraOrientationReadout(
        selectedNamedCamera.position,
        selectedNamedCamera.target,
        selectedNamedCamera.up,
      )
      cameraInspectorFocalMm = referenceFocalLengthMm(selectedNamedCamera)
    } catch {
      cameraInspectorOrientation = null
      cameraInspectorFocalMm = null
    }
  }
  // Fresh Custom selection opens the picker locally until a colour commits;
  // any committed document change (colour edit, undo, open) clears it.
  const [customBackgroundPending, setCustomBackgroundPending] = useState(false)
  useEffect(() => {
    setCustomBackgroundPending(false)
  }, [document])
  const backgroundControl = resolveBackgroundControlView(
    presentationBackground,
    customBackgroundPending,
  )
  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  // Dirty is derived from the lifecycle's saved snapshot at render time:
  // session publishes and save outcomes both re-render, and the lifecycle
  // reads the committed snapshot directly, so previews never count.
  const projectIsDirty = projectLifecycle.isDirty
  const projectBaselineRevision = projectLifecycle.savedRevision
  const projectGeneration = projectLifecycle.generation
  const [savingProject, setSavingProject] = useState(false)
  const [dirtyReplacement, setDirtyReplacement] =
    useState<PendingDirtyReplacement | null>(null)
  const [dirtySaveBusy, setDirtySaveBusy] = useState(false)
  const [dirtySaveMessage, setDirtySaveMessage] = useState<string | null>(null)
  // R4: explicit rig-project source picked for a new project (never the
  // live document); controlled library-clip/reference-geometry choices.
  const [rigProjectSourceDocument, setRigProjectSourceDocument] =
    useState<ProjectDocument | null>(null)
  const [rigProjectClipIds, setRigProjectClipIds] =
    useState<readonly string[]>([])
  const [rigProjectLibraryClipIds, setRigProjectLibraryClipIds] =
    useState<readonly string[]>([])
  const [rigProjectIncludeReferenceGeometry, setRigProjectIncludeReferenceGeometry] =
    useState(false)
  // S3 bind-space editing host state: posed-preview default; plan dropped
  // on mode switch to posed, on target change, on cancel/apply/stale.
  const [editSpaceMode, setEditSpaceMode] = useState<SkinEditSpaceMode>('posed-preview')
  const [bindSpacePlan, setBindSpacePlan] = useState<BindSpaceEditPlan | null>(null)
  // W1/A2 host state (transient only): weight locks/mirror texts + last
  // clearance review (generation-pinned; cleared on clip/revision change).
  const [weightLockedText, setWeightLockedText] = useState('')
  const [weightLockedChannelsText, setWeightLockedChannelsText] = useState('')
  // W1 Animate-reachable transient vertex selection (Shape corners are
  // cleared in Animate, so this is the usable source there). Reset on
  // target-part / project-generation change below.
  const [weightTransientVertexIds, setWeightTransientVertexIds] = useState<string[]>([])
  const [weightVertexRangeText, setWeightVertexRangeText] = useState('')
  const [weightVertexIdsText, setWeightVertexIdsText] = useState('')
  const [weightMirrorPairsText, setWeightMirrorPairsText] = useState('')
  const [weightMirrorBindingText, setWeightMirrorBindingText] = useState('')
  const [animatedClearanceReview, setAnimatedClearanceReview] =
    useState<AnimatedClearanceReview | null>(null)
  const [animatedClearanceStatus, setAnimatedClearanceStatus] = useState<string | null>(null)
  const clearanceRunRef = useRef(0)
  // G3 scoped diagnostics host state (transient only): last run, its
  // request (for rerun narrowing), editor-only overlays, row selection and
  // intent annotations. Mirrors the clearance host above; cleared on
  // clip/revision change so stale rows are never shown as current.
  const [diagnosticsRun, setDiagnosticsRun] = useState<DiagnosticsExposureResult | null>(null)
  const [diagnosticsStatus, setDiagnosticsStatus] = useState<string | null>(null)
  const [diagnosticsRequest, setDiagnosticsRequest] = useState<DiagnosticsExposureRequest | null>(null)
  const [diagnosticOverlays, setDiagnosticOverlays] = useState<readonly DiagnosticOverlayDescriptor[] | null>(null)
  const [selectedDiagnosticKeys, setSelectedDiagnosticKeys] = useState<readonly string[]>([])
  const [diagnosticAnnotations, setDiagnosticAnnotations] = useState<readonly DiagnosticIntentAnnotation[]>([])
  const diagnosticsRunRef = useRef(0)
  const [diagnosticsCache] = useState(() => createDiagnosticsExposureCache())
  const [diagnosticsPosedCache] = useState(() => createPosedSurfaceEvidenceCache())
  // S2: read-only skin preview (controlled scrub frame; never writes document).
  const [skinPreviewFrame, setSkinPreviewFrame] = useState(0)
  const [skinPreviewVisible, setSkinPreviewVisible] = useState(true)
  const [skinFrameCache] = useState(() => new SkinFrameBufferCache())
  // R5: decoded My Props documents feeding the rigid component swap panel;
  // loaded lazily in Animate. `...ApplyCount` remounts the panel after a
  // successful swap so its pinned preview cannot be re-applied.
  const [rigReplacementPropSources, setRigReplacementPropSources] =
    useState<RigComponentReplacementSource[]>([])
  const [rigReplacementSourceError, setRigReplacementSourceError] =
    useState<string | null>(null)
  const [rigReplacementApplyCount, setRigReplacementApplyCount] = useState(0)
  const rigReplacementSourcesSignatureRef = useRef<string | null>(null)
  // fpi: the recovered-project banner + writer bookkeeping. The persisted
  // ref starts true only when a snapshot was just recovered; the writer
  // effect below owns every later transition.
  const [recoveredBanner, setRecoveredBanner] = useState<string | null>(
    () => recoveredProject?.projectName ?? null,
  )
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const appRootRef = useRef<HTMLDivElement | null>(null)
  // X13: bumped by syncRecoveryDiagnostics so the recovery-health indicator
  // re-reads coordinator state after writes without new snapshot writes.
  const [, setRecoveryHealthTick] = useState(0)
  const syncRecoveryDiagnostics = useCallback((): void => {
    setRecoveryHealthTick((tick) => tick + 1)
    const root = appRootRef.current
    if (root === null) return
    root.dataset.recoveryEncodes = String(
      recoveryCache.encodeCount + recoveryCoordinator.asyncEncodeCount,
    )
    root.dataset.recoverySyncEncodes = String(recoveryCache.encodeCount)
    root.dataset.recoveryAsyncEncodes = String(
      recoveryCoordinator.asyncEncodeCount,
    )
    root.dataset.recoveryReuses = String(recoveryCache.reuseCount)
    root.dataset.recoveryCachedArchives = String(recoveryCache.size)
    root.dataset.recoveryStorageWrites = String(
      recoveryCoordinator.storageWriteCount,
    )
    root.dataset.recoveryStorageFailures = String(
      recoveryCoordinator.storageFailureCount,
    )
    root.dataset.recoveryLifetimeStorageFailures = String(
      recoveryCoordinator.lifetimeStorageFailureCount,
    )
    root.dataset.recoveryPending = String(recoveryCoordinator.pendingCount)
    root.dataset.recoveryInFlight = recoveryCoordinator.inFlight
      ? 'true'
      : 'false'
    root.dataset.recoveryPersisted = recoveryCoordinator.hasPersistedState
      ? 'true'
      : 'false'
    const last = recoveryCoordinator.lastTiming
    if (last !== null) {
      root.dataset.recoveryLastDispatchMs = last.dispatchMs.toFixed(3)
      root.dataset.recoveryLastEncodeMs = last.encodeMs.toFixed(3)
      root.dataset.recoveryLastStorageMs = last.storageMs.toFixed(3)
      const optionalDatasets: Array<[string, string | undefined]> = [
        [
          'recoveryLastPngEncodes',
          last.pngEncodes === undefined ? undefined : String(last.pngEncodes),
        ],
        [
          'recoveryLastZipMs',
          last.zipMs === undefined ? undefined : last.zipMs.toFixed(3),
        ],
        [
          'recoveryLastManifestMs',
          last.manifestMs === undefined
            ? undefined
            : last.manifestMs.toFixed(3),
        ],
        [
          'recoveryLastTransferBytes',
          last.transferBytes === undefined
            ? undefined
            : String(last.transferBytes),
        ],
        [
          'recoveryLastReusedEntries',
          last.reusedEntries === undefined
            ? undefined
            : String(last.reusedEntries),
        ],
        [
          'recoveryLastRetainedBytes',
          last.retainedBytes === undefined
            ? undefined
            : String(last.retainedBytes),
        ],
        [
          'recoveryCacheBudgetBytes',
          last.cacheBudgetBytes === undefined
            ? undefined
            : String(last.cacheBudgetBytes),
        ],
        [
          'recoveryLastReseeded',
          last.reseeded === true ? 'true' : undefined,
        ],
      ]
      for (const [name, value] of optionalDatasets) {
        if (value === undefined) {
          delete root.dataset[name]
        } else {
          root.dataset[name] = value
        }
      }
    }
  }, [recoveryCache, recoveryCoordinator])
  useEffect(() => {
    const dismissMenu = (event: PointerEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return
      const open = window.document.querySelector<HTMLDetailsElement>('.toolbar-menu[open]')
      if (!open || (event instanceof PointerEvent && open.contains(event.target as Node))) return
      open.open = false
      if (event instanceof KeyboardEvent) open.querySelector('summary')?.focus()
    }
    window.addEventListener('pointerdown', dismissMenu)
    window.addEventListener('keydown', dismissMenu)
    return () => {
      window.removeEventListener('pointerdown', dismissMenu)
      window.removeEventListener('keydown', dismissMenu)
    }
  }, [])

  const [addOpen, setAddOpen] = useState(false)
  const addOpenerRef = useRef<HTMLElement | null>(null)
  const [browserQuery, setBrowserQuery] = useState('')
  const [browserCategory, setBrowserCategory] = useState('All')
  const [browserFocusKey, setBrowserFocusKey] = useState<string | null>(null)
  const [browserGridScrollTop, setBrowserGridScrollTop] = useState(0)
  const [keepAddBrowserOpen, setKeepAddBrowserOpen] = useState(false)
  const [recentlyAddedPropName, setRecentlyAddedPropName] = useState<string | null>(null)
  const restoreBrowserAfterPlacementRef = useRef(false)
  const placementBrowserActiveRef = useRef(false)
  const [browserBrowseSelection, setBrowserBrowseSelection] = useState<Pick<PropBrowserEntry, 'id' | 'provider'> & { generation: number } | null>(null)
  const [browserTransitionActive, setBrowserTransitionActive] = useState(false)
  const pendingBrowserSwitchRef = useRef<(Pick<PropBrowserEntry, 'id' | 'provider'> & { generation: number }) | null>(null)
  const [addSegments, setAddSegments] =
    useState<RoundPrimitiveSegments>(DEFAULT_ROUND_PRIMITIVE_SEGMENTS)
  const [addSmoothShading, setAddSmoothShading] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [status, setStatus] = useState<string | null>(null)
  const [intersectionFeedback, setIntersectionFeedback] =
    useState<IntersectionFeedback | null>(null)
  const [focusedIntersectionPairId, setFocusedIntersectionPairId] = useState<
    string | null
  >(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [glbExportSnapshot, setGlbExportSnapshot] =
    useState<GlbExportDialogSnapshot | null>(null)
  const [familyDeliveryOpen, setFamilyDeliveryOpen] = useState(false)
  const [turntableOpen, setTurntableOpen] = useState(false)
  const [turntableSnapshot, setTurntableSnapshot] =
    useState<TurntableDialogSnapshot | null>(null)
  const [gifOpen, setGifOpen] = useState(false)
  const [gifSnapshot, setGifSnapshot] =
    useState<GifExportDialogSnapshot | null>(null)
  const [importing, setImporting] = useState(false)
  const [importPhase, setImportPhase] = useState<ImportModelPhase | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  /** Session-only; never saved, never enabled unless the user opts in. */
  const [simplifyOnImport, setSimplifyOnImport] = useState(false)
  /**
   * A candidate that failed Simplify on Import preflight. Keeping the decoded
   * model lets the user retry the pack or commit the same import unsimplified
   * without reopening the files; the project is still untouched.
   */
  const [pendingSimplifyImport, setPendingSimplifyImport] = useState<{
    model: ImportedModel
    failure: PackTextureSheetFailure
  } | null>(null)
  const [simplifyOverflow, setSimplifyOverflow] = useState<
    SimplifyModelActionResult['failure']
  >(null)
  const [simplifyPreview, setSimplifyPreview] =
    useState<SimplifyModelPreview | null>(null)
  const [missingImportFiles, setMissingImportFiles] = useState<string[]>([])
  const [paintTool, setPaintTool] = useState<PaintTool>('pencil')
  const [surfaceChannel, setSurfaceChannel] =
    useState<PaintSurfaceChannel>('color')
  const [heightValue, setHeightValue] = useState(128)
  const [paintColor, setPaintColor] = useState(DEFAULT_PAINT_COLOR)
  const [paintBrushSize, setPaintBrushSize] = useState(1)
  const [asepriteTextureId, setAsepriteTextureId] = useState<string | null>(
    null,
  )
  // Transient alternate-PNG preview overrides for the viewport only.
  const [sheetPreviewOverrides, setSheetPreviewOverrides] =
    useState<ReadonlyMap<string, THREE.Texture>>(new Map())
  const sheetPreviewOverridesRef = useRef<ReadonlyMap<string, THREE.Texture>>(
    new Map(),
  )
  const [asepriteStatus, setAsepriteStatus] = useState<AsepriteStatus>({
    state: 'idle',
  })
  const [asepritePairing, setAsepritePairing] =
    useState<AsepritePairingInfo | null>(null)
  const [asepriteBusy, setAsepriteBusy] = useState(false)
  const [asepritePinnedTarget, setAsepritePinnedTarget] =
    useState<AsepriteLinkTarget | null>(null)
  const [asepriteLastApply, setAsepriteLastApply] = useState<{
    seq: number
    changedBytes: number
    latencyMs: number
  } | null>(null)
  /** Re-runs the settle effect when a frame is deferred during a gesture. */
  const [asepriteSettleTick, setAsepriteSettleTick] = useState(0)
  const asepriteClientRef = useRef<AsepriteClient | null>(null)
  const asepriteTargetRef = useRef<AsepriteLinkTarget | null>(null)
  const asepriteCoordinatorRef = useRef<AsepriteCoordinator | null>(null)
  const asepriteHiddenPartIdsRef = useRef(hiddenPartIds)
  const asepriteLockedPartIdsRef = useRef(lockedPartIds)
  asepriteHiddenPartIdsRef.current = hiddenPartIds
  asepriteLockedPartIdsRef.current = lockedPartIds
  /** Live selection mirror read by the async Weld currency check. */
  const weldSelectedPartIdsRef = useRef<string[]>([])
  weldSelectedPartIdsRef.current = selectedPartIds
  const weldOperationIdRef = useRef(0)
  const weldHandleRef = useRef<WeldPartsActionHandle | null>(null)
  const asepriteApplyRef = useRef<(update: AsepriteUpdate) => void>(() => {})
  const asepritePauseRef = useRef<
    (reason: AsepriteCoordinatorPauseReason, message?: string) => void
  >(() => {})
  const sidebarTabs = desktopRuntime ? SIDEBAR_TABS : WEB_SIDEBAR_TABS
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('parts')
  const [bonePreview,setBonePreview] = useState<ProjectDocument | null>(null)
  const [animatePane, setAnimatePane] = useState('Rig tree')
  const animateScroll = useRef(new Map<string, number>())
  useLayoutEffect(() => {
    if (editorMode !== 'animate') return
    const pane = sidebarRef.current?.querySelector<HTMLElement>('.inspector-properties-pane')
    if (pane && animatePane !== 'Scene') {
      const last = animateScroll.current.get(animatePane)
      pane.scrollTop = last ?? 0
      if (last === undefined && animatePane === 'Cameras') {
        pane.querySelector('[data-animation-cut-lane]')?.scrollIntoView({ block: 'start' })
      }
    }
  }, [animatePane, editorMode])
  const [inspectorSceneHeight, setInspectorSceneHeight] = useState(280)
  const inspectorDividerDrag = useRef<{ startY: number; startHeight: number } | null>(null)
  const sidebarTabRefs = useRef<Record<SidebarTab, HTMLButtonElement | null>>({
    parts: null,
    agent: null,
  })
  const sidebarRef = useRef<HTMLElement | null>(null)
  const sidebarScroll = useRef<Record<SidebarTab, number>>({ parts: 0, agent: 0 })

  useLayoutEffect(() => {
    if (sidebarRef.current) sidebarRef.current.scrollTop = sidebarScroll.current[sidebarTab]
  }, [sidebarTab])

  // Keep sticky inspector controls offset below the actual wrapped heading
  // height so Animate jump buttons and pinned key actions never overlap.
  useLayoutEffect(() => {
    const sidebar = sidebarRef.current
    if (sidebar === null) return
    const heading = sidebar.querySelector<HTMLElement>('.panel-heading')
    if (heading === null) return
    const syncHeadingHeight = (): void => {
      const height = heading.getBoundingClientRect().height
      if (height > 0) {
        sidebar.style.setProperty(
          '--panel-heading-height',
          `${Math.ceil(height)}px`,
        )
      }
    }
    syncHeadingHeight()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(syncHeadingHeight)
      observer.observe(heading)
      return () => {
        observer.disconnect()
        sidebar.style.removeProperty('--panel-heading-height')
      }
    }
    window.addEventListener('resize', syncHeadingHeight)
    return () => {
      window.removeEventListener('resize', syncHeadingHeight)
      sidebar.style.removeProperty('--panel-heading-height')
    }
  }, [])

  /**
   * vxdf.4/.5: shared workspace shell owns left tool rail, inspector and dock
   * sizing. The lower dock is the Animate timeline; its requested height and
   * collapse preference survive workspace switches while non-Animate
   * workspaces mask it collapsed so the viewport keeps its space.
   */
  // X3: versioned local panel-layout prefs (never in the project document).
  // Loaded once; corrupt/unavailable storage falls back to the defaults.
  // The whole load result is retained: a newer unsupported envelope sets
  // canPersist=false and must never be overwritten or cleared (M1).
  const [initialLayoutLoad] = useState(() =>
    loadWorkspaceLayoutPrefs(browserWorkspaceLayoutStorage()),
  )
  const layoutCanPersist = initialLayoutLoad.canPersist
  const [panelPreferences, setPanelPreferences] = useState(initialLayoutLoad.prefs.workspaces)
  const [lightingDialOpen, setLightingDialOpen] = useState(initialLayoutLoad.prefs.lightingDialOpen)
  // Last serialized string known to match storage (loaded prefs at mount;
  // defaults after a Reset clear). The persist effect writes only on a
  // real change, so StrictMode effect replay and mount never write.
  const lastWrittenLayoutRef = useRef<string | null>(
    serializeWorkspaceLayoutPrefs(initialLayoutLoad.prefs),
  )
  useEffect(() => {
    const serialized = serializeWorkspaceLayoutPrefs({
      workspaces: panelPreferences,
      lightingDialOpen,
    })
    if (!shouldPersistWorkspaceLayoutPrefs(lastWrittenLayoutRef.current, serialized)) {
      return
    }
    const result = saveWorkspaceLayoutPrefs(
      browserWorkspaceLayoutStorage(),
      { workspaces: panelPreferences, lightingDialOpen },
      layoutCanPersist,
    )
    if (result.ok) lastWrittenLayoutRef.current = serialized
  }, [panelPreferences, lightingDialOpen, layoutCanPersist])
  const handleResetWorkspaceLayout = (): void => {
    if (!layoutCanPersist) {
      setStatus(WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING)
      return
    }
    const defaults = defaultWorkspaceLayoutPrefs()
    clearWorkspaceLayoutPrefs(browserWorkspaceLayoutStorage(), layoutCanPersist)
    // Storage is now empty; pre-record the defaults serialization so the
    // defaults-installing effect run is a skip, not an immediate rewrite.
    // The next genuine change differs and persists normally.
    lastWrittenLayoutRef.current = serializeWorkspaceLayoutPrefs(defaults)
    setPanelPreferences(defaults.workspaces)
    setLightingDialOpen(defaults.lightingDialOpen)
  }
  const workspacePanelState = panelPreferences[workspaceState.workspace]
  const setWorkspacePanelState = (update: (state: WorkspacePanelState) => WorkspacePanelState) => {
    const key = workspaceState.workspace
    setPanelPreferences(current => ({ ...current, [key]: update(current[key]) }))
  }
  const workspaceShellRef = useRef<WorkspaceShellHandle | null>(null)
  const shellResizeDragRef = useRef<{
    panel: WorkspacePanelId
  } | null>(null)
  /** Kept as the drag guard name used by existing keyboard/gesture checks. */
  const sidebarDragRef = shellResizeDragRef
  const [acpPermissionPending, setAcpAttention] = useState(false)
  const agentPendingCount = acpPermissionPending ? 1 : 0
  const [partsSearch, setPartsSearch] = useState('')
  /** Selected/hidden/locked visibility filters layered on the name search. */
  const [partsVisibilityFilters, setPartsVisibilityFilters] =
    useState<PartsVisibilityFilters>(NO_PARTS_VISIBILITY_FILTERS)
  /**
   * Temporary Reveal allowance: target + ancestors shown even when the
   * active search/filter excludes them. Cleared when search/filters change.
   */
  const [partsRevealOverride, setPartsRevealOverride] = useState<{
    kind: 'part' | 'group'
    id: string
  } | null>(null)
  /** Range-selection anchor (`kind:id`); plain clicks/moves reset it. */
  const partsRangeAnchorRef = useRef<string | null>(null)
  /** Latest flattened visible rows, for keyboard/range handlers. */
  const partsVisibleRowsRef = useRef<readonly PartsTreeRow[]>([])
  /** Empty means every group is open, matching the original Parts tree. */
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<
    ReadonlySet<string>
  >(() => new Set<string>())
  /** Linked-instance override picker selections (I09). */
  const [instanceOverrideSourceId, setInstanceOverrideSourceId] = useState('')
  const [instanceOverrideReplacementId, setInstanceOverrideReplacementId] =
    useState('')
  /** Saved when a search begins so clearing it restores the user's tree. */
  const preSearchCollapsedRef = useRef<ReadonlySet<string> | null>(null)
  const partRowRefs = useRef(new Map<string, HTMLButtonElement>())
  const groupLabelRefs = useRef(new Map<string, HTMLButtonElement>())
  const pendingRevealRef = useRef<{
    kind: 'part' | 'group'
    id: string
  } | null>(null)
  /** Reveal targets already retried once behind a temporary override. */
  const revealOverrideAttemptRef = useRef<string | null>(null)
  const [revealRequest, setRevealRequest] = useState(0)
  const viewportRef = useRef<ViewportHandle>(null)
  // 7t3.2 lit comparison: preview-only rig pushing. Enabling/move previews
  // the comparison sun; disabling (or any committed change while off)
  // restores the committed presentation rig. Never writes the document.
  // vxdf.3: Clean View masks editor shading overrides until restored, so a
  // masked preview pushes the committed rig instead of the comparison sun.
  useEffect(() => {
    if (!normalLitPreview || !viewportDisplayEffective.editorOverrides) {
      viewportRef.current?.previewLighting(document.presentation)
      return
    }
    const direction = directionFromSunAngles(
      normalLitLight.azimuthDegrees,
      normalLitLight.elevationDegrees,
    )
    if (direction === null) {
      return
    }
    const committed = document.presentation
    viewportRef.current?.previewLighting({
      ...committed,
      directional: {
        color: committed?.directional?.color ?? [255, 255, 255],
        intensity: committed?.directional?.intensity ?? 1,
        direction,
      },
    })
  }, [
    normalLitPreview,
    viewportDisplayEffective.editorOverrides,
    normalLitLight,
    document.presentation,
  ])
  // w7v: exiting the temporary lit comparison only flips session-only
  // preview state; the effect above then restores the committed rig
  // through the uniform-only preview path. Never touches the document,
  // so project revision and dirty state are untouched.
  const exitLightingPreview = useCallback((): void => {
    setNormalLitPreview(false)
    setStatus('Lighting preview off · saved lighting restored')
  }, [])
  // w7v: the preview is scoped to Paint. Leaving Paint by any path
  // (mode buttons, Digit shortcuts, transform tools, import, project
  // replacement) restores the saved rig instead of leaving temporary
  // lighting active with its controls unmounted.
  useEffect(() => {
    if (editorMode !== 'paint' && normalLitPreview) {
      setNormalLitPreview(false)
    }
  }, [editorMode, normalLitPreview])
  const exportSpriteButtonRef = useRef<HTMLButtonElement>(null)
  const exportGifButtonRef = useRef<HTMLButtonElement>(null)
  const gifOpenIdRef = useRef(0)
  const closeGifExportDialog = useCallback((): void => {
    gifOpenIdRef.current += 1
    setGifOpen(false)
    setGifSnapshot(null)
    requestAnimationFrame(() => {
      exportGifButtonRef.current?.focus()
    })
  }, [])
  const exportGlbButtonRef = useRef<HTMLButtonElement>(null)
  const closeTurntableDialog = useCallback((): void => {
    // Invalidate the closing operation so a late export callback from it cannot
    // publish status or close a dialog reopened for the same project.
    turntableOpenIdRef.current += 1
    setTurntableOpen(false)
    setTurntableSnapshot(null)
    requestAnimationFrame(() => {
      exportSpriteButtonRef.current?.focus()
    })
  }, [])
  const closeGlbExportDialog = useCallback((): void => {
    setGlbExportSnapshot(null)
    requestAnimationFrame(() => {
      exportGlbButtonRef.current?.focus()
    })
  }, [])
  const liveSelectionRef = useRef<LiveEditorSelection>({
    partIds: [],
    groupIds: [],
    faceIds: [],
  })
  const desktopSceneRef = useRef<DesktopSceneClient | null>(null)
  const [desktopSceneClient, setDesktopSceneClient] =
    useState<DesktopSceneClient | null>(null)
  const turntableOpenIdRef = useRef(0)
  const paintStrokeRef =
    useRef<StrokeTransaction | HeightStrokeTransaction | null>(null)
  const projectFileInputRef = useRef<HTMLInputElement>(null)
  const importFileInputRef = useRef<HTMLInputElement>(null)
  // Pending MCP import_model picker: when set, the shared file input's
  // next selection resolves this instead of the manual import flow.
  const mcpImportPickRef = useRef<((files: File[]) => void) | null>(null)
  const retainedImportFilesRef = useRef<File[]>([])
  const importFrameRef = useRef<string[] | null>(null)
  const addMenuRef = useRef<HTMLDivElement>(null)
  const renameSettledRef = useRef(false)
  const renameCancelledRef = useRef(false)
  const shapeDragBaselineRef = useRef<ProjectDocument | null>(null)
  const shapePullResultRef = useRef<PullFaceWithUvResult | null>(null)
  const shapeDragKindRef = useRef<'corners' | 'pull' | null>(null)
  const edgeLengthFieldFocusedRef = useRef(false)
  /**
   * Ordered members and tool of the in-flight shared transform gesture,
   * or null outside one. The tool is frozen at drag start so status wording
   * and mid-drag cancellation follow the originating tool.
   */
  const multiMoveGestureRef = useRef<{
    partIds: string[]
    tool: TransformTool
  } | null>(null)
  const fastTransformPoseGestureRef =
    useRef<ActiveTransformPoseGesture | null>(null)
  /**
   * Captured Animate transform gesture for Auto Key, with the animate tool
   * frozen at drag start. The workspace owns the commit decision; this ref
   * carries the gesture identity and tool so a late release can be matched
   * and a mid-drag selection/tool/lock change can supersede it.
   */
  const autoKeyGestureRef = useRef<{
    gesture: AutoKeyGesture
    tool: AnimateTool
  } | null>(null)
  const destinationReady = useRef(Promise.resolve())
  const setDesktopDestination = (pendingToken?: string): void => {
    const generation = projectLifecycle.generation
    const change = pendingToken
      ? activateProjectFileDesktop(pendingToken)
      : clearActiveProjectFileDesktop()
    destinationReady.current = change.catch(async () => {
      if (projectLifecycle.isGenerationCurrent(generation)) {
        setFileError('Save destination unavailable. Choose a file on next Save.')
        await clearActiveProjectFileDesktop()
      }
    })
    // A failed clear must block subsequent saves to the old project.
    void destinationReady.current.catch(() => undefined)
  }
  const projectGenerationRef = useRef(projectLifecycle.generation)
  /** Generation whose startup camera (R08) was already applied; -1 = none yet. */
  const startupCameraGenerationRef = useRef(-1)

  const liveApi = useMemo(
    () =>
      createLiveEditorApi({
        session,
        getSelection: () => liveSelectionRef.current,
        // The refs above mirror the latest hidden/locked sets on every
        // render, so automation consults the same session-only lock
        // state as the toolbar delete below.
        getPartViewState: () => ({
          hiddenPartIds: asepriteHiddenPartIdsRef.current,
          lockedPartIds: asepriteLockedPartIdsRef.current,
        }),
        // Weld batches capture this generation and reject a replacement
        // that lands while the worker union is in flight.
        getProjectGeneration: () => projectLifecycle.generation,
        // Desktop-local view actions (frameNodes/restoreView): the viewport
        // component owns the camera rig behind this ref.
        getCameraState: () => viewportRef.current?.getCameraState() ?? null,
        setCameraState: (state) => viewportRef.current?.setCameraState(state),
        onCameraView: (cameraId) => {
          if (cameraId !== null) {
            if (recalledPickerStateRef.current?.generation !== projectLifecycle.generation) {
              recalledPickerStateRef.current = {
                generation: projectLifecycle.generation,
                selectedId: selectedNamedCameraIdRef.current,
                orbitPivotPicked: orbitPivotPickedRef.current,
              }
            }
            setSelectedNamedCameraId(cameraId)
            setOrbitPivotPicked(false)
          } else {
            const previous = recalledPickerStateRef.current
            recalledPickerStateRef.current = null
            if (previous?.generation === projectLifecycle.generation) {
              setSelectedNamedCameraId(previous.selectedId)
              setOrbitPivotPicked(previous.orbitPivotPicked)
            }
          }
        },
        // Live viewport frame receipt for the read-only viewport-stats query;
        // null while the viewport host/runtime is unavailable (headless).
        getViewportStats: () =>
          viewportRef.current?.getViewportStats() ?? null,
        // MCP save_project: write the pinned snapshot to the active
        // authorized destination (opened or last dialog-saved file, owned
        // Rust-side) with no dialog, through the lifecycle's one pending
        // save so edits during the write stay dirty and a replacement
        // reports stale. The browser host has no in-place destination.
        saveActiveProject: async (pinned) => {
          if (!desktopRuntime) {
            return { outcome: 'unsupported-host' }
          }
          // Pin the generation before any await so a replacement during the
          // destination check or async archive encode never receives this
          // old project's write.
          const generation = projectLifecycle.generation
          await destinationReady.current
          if (!(await hasActiveProjectFileDesktop())) {
            return { outcome: 'unsaved' }
          }
          if (!projectLifecycle.isGenerationCurrent(generation)) {
            return { outcome: 'stale' }
          }
          // Explicit save takes precedence over background recovery work.
          recoveryCoordinator.yieldToExplicitSave()
          const outcome = await projectLifecycle.saveProject(
            async (document, context) => {
              if (
                !projectLifecycle.isGenerationCurrent(generation) ||
                !context.isCurrent()
              ) {
                return null
              }
              const saved = await saveActiveProjectFileDesktop(document, {
                canDispatch: () =>
                  projectLifecycle.isGenerationCurrent(generation) &&
                  context.isCurrent(),
              })
              return saved?.filename ?? null
            },
            { document: pinned.document, revision: pinned.revision },
          )
          // fpi: MCP save-to-active-file ends recovery when it cleans the
          // project (the UI save path clears in runProjectSave). A save with
          // an intervening edit advances only the baseline: schedule a new
          // recovery pass from that transition even though the document
          // identity may not change.
          if (outcome.status === 'saved') {
            if (!outcome.isDirty) {
              recoveryCoordinator.clear(browserUnsavedRecoveryStorage())
              setRecoveredBanner(null)
              syncRecoveryDiagnostics()
            } else {
              setRecoveryBaselineTick((tick) => tick + 1)
            }
          } else if (projectLifecycle.isDirty) {
            setRecoveryBaselineTick((tick) => tick + 1)
          }
          switch (outcome.status) {
            case 'saved':
              return { outcome: 'saved' }
            case 'cancelled':
              return { outcome: 'canceled' }
            case 'already-pending':
              return { outcome: 'busy' }
            case 'stale':
              return { outcome: 'stale' }
            case 'failed':
              return { outcome: 'failed' }
          }
        },
        getSaveBaseline: () => ({
          savedRevision: projectLifecycle.savedRevision,
          dirty: projectLifecycle.isDirty,
        }),
        // MCP new_project: guarded template replacement through the same
        // lifecycle boundary as the UI New command (validate → dirty
        // gate → commit; pending save and active gestures report busy,
        // dirty reports confirmation-required with no mutation). The
        // prior active destination is forgotten only after a successful
        // commit, exactly like commitPreparedReplacement for kind 'new'.
        replaceActiveProject: async (template) => {
          if (paintStrokeRef.current !== null) {
            return { outcome: 'busy' }
          }
          const outcome = projectLifecycle.replaceWithTemplate(() =>
            createTemplateDocument(template),
          )
          switch (outcome.status) {
            case 'replaced':
              // fpi: the replacement project is clean; any snapshot of the
              // replaced project must not resurrect on the next reload.
              recoveryCoordinator.clear(browserUnsavedRecoveryStorage())
              syncRecoveryDiagnostics()
              if (desktopRuntime) {
                setDesktopDestination()
              }
              return { outcome: 'created' }
            case 'busy':
              return { outcome: 'busy' }
            case 'confirmation-required':
              return { outcome: 'confirmation-required' }
            case 'failed':
              return { outcome: 'failed' }
          }
        },
        // MCP open_project (desktop only; the browser host has no native
        // picker, so the hooks are omitted there and the api reports
        // unsupported-host). The picker stages the destination until commit.
        ...(desktopRuntime
          ? {
              openProjectFile: async () =>
                pickProjectFileBytesDesktop(),
              commitOpenedProject: (document, pendingToken) => {
                try {
                  const prepared = projectLifecycle.prepareReplacement({
                    filename: '',
                    document,
                  })
                  const gate = projectLifecycle.gateReplacement()
                  if (gate.status === 'confirmation-required') {
                    projectLifecycle.cancelDirtyConfirmation(gate.confirmation)
                    return { outcome: 'confirmation-required' as const }
                  }
                  projectLifecycle.commitPreparedReplacement(prepared)
                  setDesktopDestination(pendingToken)
                  return { outcome: 'opened' as const }
                } catch {
                  return { outcome: 'failed' as const }
                }
              },
              // MCP import_model: reuse the manual importer's file input
              // verbatim (same dialog, same multi-select companions). The
              // next selection resolves this hook instead of the manual
              // flow via mcpImportPickRef in handleImportFileChange.
              // MCP insert_component: same native dialog invoke as
              // open_project, raw bytes only (decode happens in the api
              // through production archive validation).
              insertComponentFile: async () => {
                const picked = await pickProjectFileBytesDesktop(false)
                return picked === null ? null : picked.bytes
              },
              // MCP assign_normal_map: native PNG picker, display name
              // and raw bytes only (the picked file never becomes the
              // active project destination).
              assignNormalMapFile: async () => pickNormalMapPngDesktop(),
              importModelFile: async () => {
                const files = await new Promise<File[]>((resolve) => {
                  mcpImportPickRef.current = resolve
                  importFileInputRef.current?.click()
                })
                if (files.length === 0) {
                  return null
                }
                const picked = await Promise.all(
                  files.map(async (file) => ({
                    name: file.name,
                    bytes: new Uint8Array(await file.arrayBuffer()),
                  })),
                )
                return { files: picked }
              },
              // MCP export_scene delivery for an asset above the inline cap:
              // write the already-encoded bytes through the native save
              // dialog. No project destination or saved baseline is touched;
              // the Rust write is atomic so cancel/failure leaves no partial
              // file. Only the saved display name crosses back.
              exportGlbFile: async ({ filename, bytes }) => {
                const saved = await saveGlbFileDesktop(filename, bytes)
                return saved === null ? null : { filename: saved.filename }
              },
            }
          : {}),
        isSavePending: () => projectLifecycle.isSavePending,
      }),
    [session],
  )

  useEffect(
    () =>
      session.subscribe((next) => {
        setDocument(next)
        setCanUndo(session.canUndo)
        setCanRedo(session.canRedo)
        // A gesture commit can publish the same snapshot object as its last
        // preview; the revision transition still schedules recovery.
        setSessionCommitRevision(session.revision)
      }),
    [session],
  )

  useEffect(() => {
    const generation = projectLifecycle.generation
    const projectReplaced = generation !== projectGenerationRef.current
    projectGenerationRef.current = generation
    if (projectReplaced) {
      setRepeatRecord((record) => syncRepeatGeneration(record, generation))
    }
    animationWorkspace.syncDocument(document, session.revision, {
      projectReplaced,
    })
  }, [animationWorkspace, document, projectLifecycle, session])

  // FL8.4: keep the inspector draft synced to the selected record whenever
  // selection, committed record content or project identity changes (typing
  // an unrelated draft does not alter the record, so it is never clobbered).
  useEffect(() => {
    setCameraInspectorDraft(
      selectedNamedCamera === undefined
        ? null
        : cameraInspectorDraftFromRecord(selectedNamedCamera),
    )
  }, [selectedNamedCameraId, selectedNamedCameraKey, projectGeneration])

  // R08: apply the startup (default) camera once per project generation on
  // open; afterward the rig is free. Legacy projects resolve to null and
  // keep the default rig pose byte-identical.
  useEffect(() => {
    const generation = projectLifecycle.generation
    if (startupCameraGenerationRef.current === generation) return
    const pose = startupCameraPose(document)
    if (pose === null) {
      startupCameraGenerationRef.current = generation
      return
    }
    const viewport = viewportRef.current
    if (viewport === null || viewport.getCameraState() === null) return
    viewport.setCameraState(pose)
    startupCameraGenerationRef.current = generation
    setSelectedNamedCameraId(document.presentation?.defaultCameraId ?? null)
  }, [document, projectLifecycle])

  // A project replacement invalidates the frozen turntable snapshot. Opening
  // a project closes the dialog before the new identity is published.
  useEffect(() => {
    if (
      turntableOpen &&
      turntableSnapshot !== null &&
      turntableSnapshot.document !== document
    ) {
      closeTurntableDialog()
    }
  }, [document, turntableOpen, turntableSnapshot, closeTurntableDialog])

  // Same frozen-snapshot rule for the GIF dialog (document identity covers
  // both edits and project replacement).
  useEffect(() => {
    if (
      gifOpen &&
      gifSnapshot !== null &&
      gifSnapshot.document !== document
    ) {
      closeGifExportDialog()
    }
  }, [document, gifOpen, gifSnapshot, closeGifExportDialog])

  // Same frozen-snapshot rule for the GLB choices dialog: any committed
  // change (scripting edit or project replacement) closes it rather than
  // exporting a snapshot the user is no longer looking at.
  useEffect(() => {
    if (
      glbExportSnapshot !== null &&
      glbExportSnapshot.document !== document
    ) {
      closeGlbExportDialog()
    }
  }, [document, glbExportSnapshot, closeGlbExportDialog])

  useEffect(() => {
    animationWorkspace.setActive(workspaceAnimationActive)
  }, [animationWorkspace, workspaceAnimationActive])

  useEffect(() => {
    // The modal runs its own preview clock. Suspend the editor clock without
    // snapping the frame or losing playback intent, then resume with a fresh timestamp.
    if (!animation.playing || gifOpen) {
      return
    }

    let handle = 0
    let last = performance.now()
    const tick = (now: number): void => {
      // 1.12 RAF policy: pass full absolute wall-clock elapsed seconds to
      // `animationWorkspace.advance`. No clamp — a clamp silently discards
      // playback time on hidden-tab resumption and accumulates cadence drift.
      // The shared clock (`advancePlaybackFrame`) wraps looping clips into
      // `[0, endFrame)` and holds the terminal frame for play-once clips, so
      // a suspension-sized interval lands at the absolute position while
      // `PreviewCadenceTracker` reports the skipped presentations separately.
      const elapsed = Math.max((now - last) / 1000, 0)
      last = now
      playbackRecorder.markAdvance(now)
      animationWorkspace.advance(elapsed)
      if (animationWorkspace.getSnapshot().playing) {
        handle = requestAnimationFrame(tick)
      }
    }

    handle = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(handle)
  }, [animationWorkspace, animation.playing, gifOpen])

  useEffect(() => {
    liveSelectionRef.current = {
      partIds: selectedPartIds,
      groupIds: selectedGroupId === null ? [] : [selectedGroupId],
      faceIds: selectedFaceIds,
    }
  }, [selectedPartIds, selectedGroupId, selectedFaceIds])

  // A6: recovery write listeners/diagnostics and recovered-state stamp.
  useEffect(() => {
    recoveryCoordinator.setListeners({
      onWrite: () => syncRecoveryDiagnostics(),
      onTiming: (timing: UnsavedRecoveryWriteTiming) => {
        syncRecoveryDiagnostics()
        if (
          typeof performance !== 'undefined' &&
          typeof performance.measure === 'function'
        ) {
          const now =
            typeof performance.now === 'function' ? performance.now() : 0
          const phases: Array<[string, number]> = [
            ['dispatch', timing.dispatchMs],
            ['encode', timing.encodeMs],
            ['serialize', timing.serializeMs],
            ['storage', timing.storageMs],
            ['total', timing.totalMs],
          ]
          for (const [phase, duration] of phases) {
            if (!Number.isFinite(duration) || duration < 0) continue
            try {
              performance.measure(`lowpoly-recovery-${phase}`, {
                start: Math.max(0, now - duration),
                duration,
              })
            } catch {
              // Performance measurement is diagnostic only.
            }
          }
        }
      },
    })
    if (recoveredProject !== null) {
      const capture = captureUnsavedRecoveryState(
        session,
        projectLifecycle,
        liveSelectionRef.current,
        { committedWhileEditing: true },
      )
      if (capture.status === 'dirty') {
        recoveryCoordinator.markPersisted(capture.input)
      }
    }
    syncRecoveryDiagnostics()
    return () => {
      recoveryCoordinator.setListeners({})
    }
  }, [
    projectLifecycle,
    recoveredProject,
    recoveryCoordinator,
    session,
    syncRecoveryDiagnostics,
  ])

  // fpi/A6: persist the dirty committed state after the debounce so a forced
  // reload recovers it; clear the snapshot the moment the project is clean
  // (save, undo-to-baseline, replacement). Gesture previews never snapshot:
  // the commit publish re-runs this effect with editing finished. Explicit
  // saves take precedence over autosave work.
  const queueUnsavedRecovery = useCallback((): void => {
    const capture = captureUnsavedRecoveryState(
      session,
      projectLifecycle,
      liveSelectionRef.current,
    )
    if (capture.status === 'editing') return
    const storage = browserUnsavedRecoveryStorage()
    if (capture.status === 'clean') {
      recoveryCoordinator.clear(storage)
      syncRecoveryDiagnostics()
      return
    }
    if (projectLifecycle.isSavePending) return
    void recoveryCoordinator
      .schedule(capture.input, { storage })
      .then(() => syncRecoveryDiagnostics())
  }, [
    session,
    projectLifecycle,
    recoveryCoordinator,
    syncRecoveryDiagnostics,
  ])

  useEffect(() => {
    if (session.isEditing) return
    if (!projectLifecycle.isDirty) {
      recoveryCoordinator.clear(browserUnsavedRecoveryStorage())
      syncRecoveryDiagnostics()
      return
    }
    recoveryTimerRef.current = setTimeout(() => {
      recoveryTimerRef.current = null
      queueUnsavedRecovery()
    }, 400)
    return () => {
      if (recoveryTimerRef.current !== null) {
        clearTimeout(recoveryTimerRef.current)
        recoveryTimerRef.current = null
      }
    }
  }, [
    document,
    projectIsDirty,
    projectBaselineRevision,
    projectGeneration,
    sessionCommitRevision,
    recoveryBaselineTick,
    selectedPartIds,
    selectedGroupId,
    selectedFaceIds,
    session,
    projectLifecycle,
    recoveryCoordinator,
    queueUnsavedRecovery,
    syncRecoveryDiagnostics,
  ])

  // Invalidate outstanding work and retained archive encodings on teardown;
  // the stored snapshot itself stays for reload recovery and is owned by the
  // flush effects.
  useEffect(() => {
    syncRecoveryDiagnostics()
    return () => {
      if (recoveryTimerRef.current !== null) {
        clearTimeout(recoveryTimerRef.current)
        recoveryTimerRef.current = null
      }
      recoveryCoordinator.dispose()
    }
  }, [recoveryCoordinator, syncRecoveryDiagnostics])

  /**
   * Synchronous lifecycle-boundary flush (hidden/pagehide/beforeunload):
   * never relies on an async worker completion. Previews are not persisted;
   * the latest committed snapshot is used while a gesture is active, so a
   * dirty unload still recovers or warns.
   */
  const flushUnsavedRecoverySync = useCallback((): boolean => {
    const storage = browserUnsavedRecoveryStorage()
    const capture = captureUnsavedRecoveryState(
      session,
      projectLifecycle,
      liveSelectionRef.current,
      { committedWhileEditing: true },
    )
    if (capture.status === 'clean') {
      recoveryCoordinator.clear(storage)
      syncRecoveryDiagnostics()
      return true
    }
    if (capture.status === 'editing') {
      const persisted = recoveryCoordinator.hasPersistedState
      syncRecoveryDiagnostics()
      return persisted
    }
    const persisted = recoveryCoordinator.flushSync(capture.input, {
      storage,
    })
    syncRecoveryDiagnostics()
    return persisted
  }, [
    session,
    projectLifecycle,
    recoveryCoordinator,
    syncRecoveryDiagnostics,
  ])

  // Flush synchronously on unload; block the unload with a confirmation
  // only when dirty work could not be persisted (oversized project or
  // refused storage). A persisted snapshot reloads silently and recovers.
  useEffect(() => {
    const flushBeforeBoundary = (): boolean => {
      if (recoveryTimerRef.current !== null) {
        clearTimeout(recoveryTimerRef.current)
        recoveryTimerRef.current = null
      }
      return flushUnsavedRecoverySync()
    }
    const onVisibilityChange = (): void => {
      if (window.document.visibilityState === 'hidden') {
        flushBeforeBoundary()
      }
    }
    const onPageHide = (): void => {
      flushBeforeBoundary()
    }
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      const persisted = flushBeforeBoundary()
      if (shouldBlockUnloadWhileDirty(projectLifecycle.isDirty, persisted)) {
        event.preventDefault()
        event.returnValue = ''
      }
    }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('beforeunload', onBeforeUnload)
    window.document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('beforeunload', onBeforeUnload)
      window.document.removeEventListener(
        'visibilitychange',
        onVisibilityChange,
      )
    }
  }, [flushUnsavedRecoverySync, projectLifecycle])

  // Frame an import only after its documents reach the viewport scene.
  useEffect(() => {
    const pending = importFrameRef.current
    if (pending === null) {
      return
    }
    importFrameRef.current = null
    const frame = (): void => {
      if (pending.length > 0) {
        viewportRef.current?.framePartIds(pending)
      } else {
        viewportRef.current?.frameSelection()
      }
    }
    const handle = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(handle)
  }, [document])

  useEffect(() => installLiveEditorApi(liveApi), [liveApi])

  useEffect(() => {
    if (!desktopRuntime) {
      return
    }
    const client = createDesktopSceneClient({
      api: liveApi,
      getGeneration: () => projectLifecycle.generation,
    })
    desktopSceneRef.current = client
    setDesktopSceneClient(client)
    void client.subscribeScene(session.document.name).catch(() => {
      // Offline or incompatible desktop shell: browser editing stays usable.
    })
    return () => {
      desktopSceneRef.current = null
      setDesktopSceneClient(null)
      void client.unsubscribeScene()
    }
  }, [desktopRuntime, liveApi, session])

  useEffect(() => {
    const client = desktopSceneRef.current
    if (client === null) {
      return
    }
    void client.projectNameChanged(document.name).catch(() => {
      // Rename notifications are best-effort; the grant is unchanged.
    })
  }, [document.name])

  useEffect(() => {
    if (!addOpen) {
      return
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setAddOpen(false)
      }
    }

    const onPointerDown = (event: PointerEvent): void => {
      if (
        addMenuRef.current !== null &&
        !addMenuRef.current.contains(event.target as Node) &&
        !(event.target instanceof Element && event.target.closest('[data-open-add-browser]'))
      ) {
        setAddOpen(false)
      }
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown)

    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown)
      addOpenerRef.current?.focus()
    }
  }, [addOpen])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        turntableOpen ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.defaultPrevented ||
        isTextTarget(event.target) ||
        event.key.toLowerCase() !== 'z'
      ) {
        return
      }

      event.preventDefault()
      if (event.shiftKey) {
        if (session.redo()) {
          setCommittedCutAdjust(null)
          setStatus('Redo')
        } else {
          setStatus('Nothing to redo')
        }
        return
      }
      if (paintStrokeRef.current !== null) {
        const stroke = paintStrokeRef.current
        paintStrokeRef.current = null
        stroke.cancel()
        setStatus('Paint cancelled')
        return
      }
      if (session.undo()) {
        setCommittedCutAdjust(null)
        setStatus('Undo')
      } else {
        setStatus('Nothing to undo')
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [session, turntableOpen])

  const primaryPartId =
    selectedPartIds.length > 0
      ? selectedPartIds[selectedPartIds.length - 1]
      : null
  const primaryPart =
    document.parts.find((part) => part.id === primaryPartId) ?? null
  const primaryPartParentGroup =
    primaryPart === null || primaryPart.parentGroupId === null
      ? null
      : document.groups.find(
          (group) => group.id === primaryPart.parentGroupId,
        ) ?? null
  const partViewState = useMemo<PartViewState>(
    () => ({ hiddenPartIds, lockedPartIds }),
    [hiddenPartIds, lockedPartIds],
  )
  const partViewStateRef = useRef(partViewState)
  partViewStateRef.current = partViewState
  const primaryPartEditable =
    primaryPartId !== null && isPartEditable(primaryPartId, partViewState)
  const primaryPartBlockReason =
    primaryPartId === null
      ? null
      : editableBlockReason(primaryPartId, partViewState)
  const currentTextureSize = projectTextureSize(document)
  const restorableHiddenCount = restorableSubsetCount(
    hiddenPartIds,
    restoreHiddenSubset,
  )
  const asepriteTexture =
    asepriteTextureId === null
      ? null
      : document.textures.find(
          (texture) => texture.id === asepriteTextureId,
        ) ?? null
  const asepriteTargetPreview =
    asepriteTexture === null
      ? null
      : createAsepriteLinkTarget(
          document,
          asepriteTexture,
          projectLifecycle.generation,
        )
  const selectedNodeId = selectedGroupId ?? primaryPartId
  const activeProp = useMemo(() => selectedNodeId && editorMode === 'object'
    ? propRootFor(document, selectedNodeId) : null, [document, selectedNodeId, editorMode])
  const selectedNode =
    selectedNodeId === null
      ? null
      : document.parts.find((part) => part.id === selectedNodeId) ??
        document.groups.find((group) => group.id === selectedNodeId) ??
        null
  // X5 trial: viewport context menu (shared EditorCommands), double-click
  // drill-down into Edit parts, and the Escape cascade below.
  const [contextMenu, setContextMenu] = useState<
    { target: ContextTarget; x: number; y: number } | null
  >(null)
  const contextMenuTriggerRef = useRef<Element | null>(null)
  const closeContextMenu = useCallback((): void => {
    setContextMenu(null)
    const trigger = contextMenuTriggerRef.current
    contextMenuTriggerRef.current = null
    requestAnimationFrame(() => {
      // MED-4b: body/no-op triggers fall back to the viewport host.
      if (
        trigger instanceof HTMLElement &&
        trigger.isConnected &&
        trigger !== window.document.body
      ) trigger.focus()
      else window.document.querySelector<HTMLElement>('.viewport-host')?.focus()
    })
  }, [])
  const openContextMenu = (target: ContextTarget, x: number, y: number): void => {
    contextMenuTriggerRef.current =
      window.document.activeElement ?? window.document.querySelector('.viewport-host')
    // MED-3: a target already inside the (multi-)selection keeps that
    // selection — the menu acts on it (e.g. Group). Otherwise route through
    // the SAME plain-select entry as a left click (prop-child clicks select
    // the whole prop first), never a raw selectOnly.
    if (target.kind === 'part' && target.id !== null) {
      if (!selectedPartIds.includes(target.id)) handleViewportSelectPart(target.id, false)
    } else if (target.kind === 'joint' && target.id !== null) {
      if (selectedGroupId !== target.id && primaryPartId !== target.id)
        handleSelectRigJoint(target.id, false)
    } else if (target.kind === 'face' && target.partId && target.id !== null) {
      // MED-2b: preserve an existing face selection containing this face;
      // otherwise select the clicked face (never collapse to part select).
      if (!effectiveFaceIds.includes(target.id))
        handlePickShape(target.partId, target.id, false)
    }
    setContextMenu({ target, x, y })
  }
  const handleDoubleActivatePart = (partId: string): void => {
    const root = propRootFor(document, partId)
    if (root === null) return
    selectOnly(partId)
    revealNodeInPartsTree('part', partId)
    setStatus('Edit parts · Escape returns to the whole prop')
  }
  // LOW: subgroup scope (group inside the prop selected, no parts) also
  // counts as component scope — Escape exits to the whole prop.
  const contextComponentScope =
    activeProp !== null &&
    selectedGroupId !== activeProp &&
    ((primaryPartId !== null && propRootFor(document, primaryPartId) === activeProp) ||
      (selectedGroupId !== null && propRootFor(document, selectedGroupId) === activeProp))
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        // HIGH-1: enumerate every App-known Escape owner. When any is
        // active the router returns 'preview' and does NOTHING (no
        // preventDefault/stopPropagation) — existing bubble-phase owners
        // (gizmo, two-bone, point-light, placement capture, shape drag,
        // TextureCanvas, in-panel drafts) consume exactly once. Viewport-
        // internal owners are reported via isEscapePreviewActive().
        const targetEl =
          event.target instanceof Element ? event.target : null
        const inPanelDraft =
          targetEl?.closest('[data-socket-dock-panel], [data-recipe-panel]') !== null &&
          targetEl !== null
        const previewActive = anyEscapePreviewOwnerActive({
          sessionEditing: session.isEditing,
          stagedGeometryPreview:
            bevelPreview !== null ||
            cutFacePreview !== null ||
            simplifyPreview !== null ||
            transformPosePreview !== null,
          lightGesture: lightGesture.activeOwner !== null,
          cameraPilot: cameraPilot !== null,
          lightingPreview: normalLitPreview,
          sidebarResize: sidebarDragRef.current !== null,
          paintStroke: paintStrokeRef.current !== null,
          propPlacementDraft: propPlacement.placementActive,
          viewportInternal: viewportRef.current?.isEscapePreviewActive() ?? false,
          shapePreview2d:
            window.document.querySelector('[data-shape-preview]') !== null,
          inPanelDraft,
        })
        const route = resolveEscapeRoute({
          textFocused: isTextTarget(event.target),
          overlayOpen:
            addOpen ||
            turntableOpen ||
            gifOpen ||
            glbExportSnapshot !== null ||
            dirtyReplacement !== null ||
            window.document.querySelector('.toolbar-menu[open]') !== null ||
            window.document.querySelector('dialog[open]') !== null ||
            window.document.querySelector('.command-search__popover') !== null,
          menuOpen: contextMenu !== null,
          previewActive,
          componentScope: contextComponentScope,
          hasSelection:
            selectedGroupId !== null ||
            selectedPartIds.length > 0 ||
            selectedFaceIds.length > 0,
        })
        // 'preview' delegates to existing gizmo/shape/session Escape
        // handlers (bubble phase, they check defaultPrevented). 'none'
        // (text field / overlay) keeps native/existing owners untouched.
        if (route === 'menu') {
          event.preventDefault(); event.stopPropagation(); closeContextMenu()
        } else if (route === 'scope' && activeProp !== null) {
          event.preventDefault(); event.stopPropagation(); selectGroupOnly(activeProp)
        } else if (route === 'selection') {
          event.preventDefault(); event.stopPropagation(); selectOnly(null)
        }
        return
      }
      if (
        isContextMenuKeyboardInvocation(event) &&
        !isTextTarget(event.target) &&
        !(
          event.target instanceof Element &&
          event.target.closest('dialog[open], [role="dialog"]') !== null
        )
      ) {
        event.preventDefault()
        const rect =
          window.document.querySelector('.viewport-host')?.getBoundingClientRect()
        const target: ContextTarget =
          selectedGroupId !== null
            ? { kind: 'group', id: selectedGroupId }
            : effectiveFaceId !== null && primaryPartId !== null
              ? { kind: 'face', id: effectiveFaceId, partId: primaryPartId }
              : primaryPartId !== null
                ? { kind: 'part', id: primaryPartId }
                : { kind: 'empty', id: null }
        openContextMenu(
          target,
          (rect?.left ?? 0) + (rect?.width ?? 0) / 2,
          (rect?.top ?? 0) + (rect?.height ?? 0) / 2,
        )
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  })
  // vxdf.8: derive the rig display projection and session tree view from
  // the live document. Selection stays owned by selectedGroupId/selectedPartIds.
  const rigDisplayModel = useMemo(
    () => buildRigDisplay(document),
    [document],
  )
  const selectedRigScope = useMemo(
    () => selectedHierarchyScope(rigDisplayModel, selectedGroupId, primaryPartId),
    [rigDisplayModel, selectedGroupId, primaryPartId],
  )
  const rigDisplayScopeGenerationRef = useRef(projectLifecycle.generation)
  useEffect(() => {
    const generation = projectLifecycle.generation
    const replaced = generation !== rigDisplayScopeGenerationRef.current
    rigDisplayScopeGenerationRef.current = generation
    const validJointIds = new Set(rigDisplayModel.jointIds)
    setRigDisplayScope((current) =>
      replaced ||
      (current.kind === 'hierarchy' &&
        !validJointIds.has(current.rootJointId))
        ? { kind: 'all' }
        : current,
    )
  }, [projectLifecycle.generation, rigDisplayModel])
  const rigSelection = useMemo(
    () => rigTreeSelectionFromNodeSelection(selectedGroupId, selectedPartIds),
    [selectedGroupId, selectedPartIds],
  )
  const rigTreeDisplayState = useMemo(
    () => withRigTreeSelection(rigTreeState, rigSelection),
    [rigTreeState, rigSelection],
  )
  const rigTreeView = useMemo(
    () =>
      buildRigTreeView(rigDisplayModel, rigTreeDisplayState, { document }),
    [rigDisplayModel, rigTreeDisplayState, document],
  )
  const rigControlsMask = rigTreeView.masks.controls
  const rigMeshMask = rigTreeView.masks.mesh
  const rigControlTargetLocked = useCallback(
    (nodeId: string | null): boolean =>
      nodeId !== null &&
      isRigNodeControlLocked(rigDisplayModel, rigControlsMask.lockedIds, nodeId),
    [rigDisplayModel, rigControlsMask.lockedIds],
  )
  // A branch lock in either visible tree mask protects its targets from drag
  // and key edits; masks stay independent (controls locks never leak to mesh
  // resolution and vice versa).
  const rigTargetLocked = useCallback(
    (nodeId: string | null): boolean =>
      nodeId !== null &&
      (rigControlTargetLocked(nodeId) || rigMeshMask.lockedIds.has(nodeId)),
    [rigControlTargetLocked, rigMeshMask.lockedIds],
  )
  const rigTargetHidden = useCallback(
    (nodeId: string | null): boolean =>
      nodeId !== null &&
      isRigNodeHiddenByMasks(rigControlsMask, rigMeshMask, nodeId),
    [rigControlsMask, rigMeshMask],
  )
  const rigProjectGenerationRef = useRef(projectLifecycle.generation)
  useEffect(() => {
    const generation = projectLifecycle.generation
    const replaced = generation !== rigProjectGenerationRef.current
    rigProjectGenerationRef.current = generation
    setRigTreeState((current) => {
      const reset = replaced
        ? reduceRigTreeState(current, { type: 'project-replaced' })
        : current
      return reconcileRigTreeState(rigDisplayModel, reset, { document })
    })
  }, [projectLifecycle.generation, rigDisplayModel, document])
  const rigSelectionRevealKey =
    rigSelection.selectedIds.join('\u0000') +
    '|' +
    (rigSelection.primaryTargetId ?? '')
  useEffect(() => {
    setRigTreeState((current) => {
      const selected = withRigTreeSelection(current, rigSelection)
      return revealRigTreeSelectionAncestors(
        rigDisplayModel,
        selected,
        rigSelection.selectedIds,
        { document },
      )
    })
    // Selection changes reveal the ancestor path without touching search,
    // collapse choices of unrelated branches, frame or timeline drafts.
    // Re-running only on the selection key keeps a manual collapse intact
    // across unrelated document edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rigSelectionRevealKey])
  const rigIsolationAllowlistHasExtras =
    rigControlsMask.isolatedIds !== null &&
    [...rigControlsMask.visibleIds].some(
      (id) => !rigControlsMask.isolatedIds!.has(id),
    )
  const rigViewportMasks = useMemo(
    () =>
      resolveRigViewportMasks({
        document,
        model: rigDisplayModel,
        hiddenPartIds,
        lockedPartIds,
        hiddenJointIds: rigControlsMask.hiddenIds,
        displayScope: rigDisplayScope,
        ...(rigIsolationAllowlistHasExtras
          ? { visibleJointIds: rigControlsMask.visibleIds }
          : { isolatedJointId: rigControlsMask.isolationRootId }),
        lockedJointIds: rigControlsMask.lockedIds,
      }),
    [
      document,
      rigDisplayModel,
      hiddenPartIds,
      lockedPartIds,
      rigControlsMask,
      rigIsolationAllowlistHasExtras,
      rigDisplayScope,
    ],
  )
  const rigViewportIsolatedJointId = rigIsolationAllowlistHasExtras
    ? null
    : rigControlsMask.isolationRootId
  // X2: a deleted solo target (or emptied subtree) auto-clears the layer.
  const effectiveSoloTarget = useMemo(
    () => reconcileSoloTarget(document, soloTarget),
    [document, soloTarget],
  )
  useEffect(() => {
    if (soloTarget !== null && effectiveSoloTarget === null) {
      setSoloTarget(null)
    }
  }, [soloTarget, effectiveSoloTarget])
  // F1 defense-in-depth: solo never survives in Render, however entered.
  useEffect(() => {
    if (workspaceState.workspace === 'render') {
      setSoloTarget(null)
    }
  }, [workspaceState.workspace])
  const effectiveHiddenPartIds = useMemo(
    () =>
      composeViewportHiddenPartIds({
        document,
        explicitHiddenPartIds: hiddenPartIds,
        rigMeshHiddenPartIds: rigMeshMask.hiddenIds,
        soloTarget: effectiveSoloTarget,
      }),
    [document, hiddenPartIds, rigMeshMask.hiddenIds, effectiveSoloTarget],
  )
  const sceneHasVisibleGeometry = hasVisibleGeometry(document, effectiveHiddenPartIds)
  // F5: solo eligibility against the pre-solo visible set (explicit ∪ rig).
  const soloCandidate = useMemo(() => {
    const visiblePartIds = new Set<string>()
    for (const part of document.parts) {
      if (!hiddenPartIds.has(part.id) && !rigMeshMask.hiddenIds.has(part.id)) {
        visiblePartIds.add(part.id)
      }
    }
    return evaluateSoloCandidate({
      document,
      nodeId: selectedNodeId,
      workspace: workspaceState.workspace,
      visiblePartIds,
    })
  }, [document, hiddenPartIds, rigMeshMask.hiddenIds, selectedNodeId, workspaceState.workspace])
  const handleToggleStripSolo = (): void => {
    if (effectiveSoloTarget !== null) {
      setSoloTarget(null)
      setStatus('Solo off · previous visible set restored')
      return
    }
    // F1: enabling solo is refused in Render regardless of strip state.
    if (!workspaceAllowsSolo(workspaceState.workspace)) {
      setStatus(SOLO_BLOCK_REASONS.render)
      return
    }
    if (!soloCandidate.ok) {
      setStatus(SOLO_BLOCK_REASONS[soloCandidate.reason])
      return
    }
    setSoloTarget(soloCandidate.target)
    setStatus(
      `Solo · showing only ${soloDisplayName(document, soloCandidate.target)} · ` +
        'viewport mask only — masked parts stay editable from the tree/fields',
    )
  }
  // F3: the strip frame button derives from resolveStripFrameAction, fed by
  // live selection bounds (hidden/empty selections report none → scene).
  const stripFrameAction = resolveStripFrameAction({
    hasSelectionBounds: viewportRef.current?.getSelectionBounds?.() != null,
    hasSceneGeometry: sceneHasVisibleGeometry,
  })
  const handleStripFrameSelection = (): void => {
    const action = resolveStripFrameAction({
      hasSelectionBounds: viewportRef.current?.getSelectionBounds?.() != null,
      hasSceneGeometry: hasVisibleGeometry(document, effectiveHiddenPartIds),
    })
    if (action === 'selection') {
      viewportRef.current?.frameSelection()
    } else if (action === 'scene') {
      viewportRef.current?.frameScene()
      if (primaryPartId !== null || selectedGroupId !== null) {
        setStatus('Selection has no visible geometry — framed scene')
      }
    }
  }
  const selectedNodeRigLocked = rigTargetLocked(selectedNodeId)
  const selectedNodeRigHidden = rigTargetHidden(selectedNodeId)
  const selectedNodeRigReason = selectedNodeRigLocked
    ? 'Locked branch · unlock it before transforming or keying.'
    : selectedNodeRigHidden
      ? 'Hidden target · show it before transforming or keying.'
      : null
  const selectedNodeTransformable =
    selectedNodeId !== null &&
    canTransformNode(document, selectedNodeId, partViewState) &&
    !selectedNodeRigLocked &&
    !selectedNodeRigHidden
  const selectedNodeBlockReason =
    selectedNodeId === null
      ? null
      : selectedNodeRigReason ??
        (selectedGroupId !== null
          ? groupHasLockedPart(document, selectedGroupId, partViewState)
            ? 'Group contains a locked part · unlock it before moving'
            : null
          : primaryPartBlockReason)
  const activeClip =
    animation.activeClipId === null
      ? null
      : document.clips.find((clip) => clip.id === animation.activeClipId) ??
        null
  // F2: motion review, the T1 rendered document and preview overrides are
  // derived inside LiveAnimationStage from the same live publication as the
  // viewport pose (see its definition). The shell keeps only the stable
  // resolver instance to hand down.
  // T1: one stable resolver shared by the viewport and other animated
  // consumers, so a held texture variant keeps document identity across
  // fractional ticks (pose syncs only). Keyed by source document / clip /
  // effective pages, so edits, undo and project replacement miss naturally;
  // leaving animation clears it.
  const textureKeyResolverRef = useRef<TextureKeyResolver | null>(null)
  textureKeyResolverRef.current ??= new TextureKeyResolver()
  useEffect(() => {
    if (!workspaceAnimationActive) textureKeyResolverRef.current?.invalidate()
  }, [workspaceAnimationActive])
  const selectedAnimationScale =
    editorMode === 'animate' && activeClip !== null && selectedNodeId !== null
      ? (animation.poseOverrides.get(selectedNodeId)?.scale ??
        selectedNode?.scale ??
        null)
      : null
  const animationStaged = animation.stagedNodeIds.length > 0
  const canSolve = editorMode === 'animate' && !animation.playing && !animationStaged && !session.isEditing
  const currentPlan = canSolve && chainPlan && chainPlan.clipId === activeClip?.id &&
    chainPlan.baseRevision === session.revision ? chainPlan : null
  useEffect(() => { setChainPlan(null) }, [projectLifecycle.generation, activeClip?.id, session.revision, canSolve])
  // vxdf.7: joints driven by the staged IK preview use the distinct IK state.
  const rigIkJointIds = useMemo(
    () => (currentPlan === null ? undefined : currentPlan.affectedNodeIds),
    [currentPlan],
  )
  // vxdf.8: one .18 policy evaluation over the shared selection state so
  // rig-tree branch locks and hidden selections block drag/key paths with a
  // consistent user-facing reason.
  const animationEditTargetForNode = useCallback(
    (nodeId: string | null): AnimationEditTargetState => {
      if (nodeId === null) {
        return { kind: 'none' }
      }
      const group = document.groups.find((candidate) => candidate.id === nodeId)
      const part =
        group === undefined
          ? document.parts.find((candidate) => candidate.id === nodeId)
          : undefined
      if (group === undefined && part === undefined) {
        return { kind: 'none' }
      }
      const lockedByParts =
        group !== undefined
          ? groupHasLockedPart(document, group.id, partViewState)
          : part !== undefined && isPartLocked(part.id, partViewState)
      const hiddenByParts =
        part !== undefined && isPartHidden(part.id, partViewState)
      const node = group ?? part
      return {
        kind: 'node',
        id: nodeId,
        locked: lockedByParts || rigTargetLocked(nodeId),
        hidden: hiddenByParts || rigTargetHidden(nodeId),
        hasAuthoredKeys: nodeHasAuthoredKeys(document, nodeId),
        atRoot: node !== undefined && node.parentGroupId === null,
        isTopLevelGroup: group !== undefined && group.parentGroupId === null,
      }
    },
    [document, partViewState, rigTargetLocked, rigTargetHidden],
  )
  const animationPolicyContextBase = useMemo<
    Omit<AnimationEditPolicyContext, 'intent' | 'target'>
  >(
    () => ({
      submode: animationEditSubmode,
      activeClip: activeClip !== null,
      playing: animation.playing,
      activeGesture: session.isEditing,
      stagedPose: animationStaged,
      stagedPreview: currentPlan !== null,
      pivotEnabled: setPivotEnabled,
      attachPending,
      autoKey: animation.autoKey,
      sharedRig: document.sharedRig !== undefined,
    }),
    [
      activeClip,
      animation.autoKey,
      animation.playing,
      animationEditSubmode,
      animationStaged,
      attachPending,
      currentPlan,
      document.sharedRig,
      session.isEditing,
      setPivotEnabled,
    ],
  )
  const animationEditModeContext = useMemo<AnimationEditModeContext>(
    () => ({
      activeGesture:
        session.isEditing ||
        fastTransformPoseGestureRef.current !== null ||
        autoKeyGestureRef.current !== null,
      activeEdit: session.isEditing,
      stagedPose: animationStaged,
      stagedPreview: currentPlan !== null,
      pivotEnabled: setPivotEnabled,
      attachPending,
      autoKey: animation.autoKey,
    }),
    [
      animation.autoKey,
      animationStaged,
      attachPending,
      currentPlan,
      session.isEditing,
      setPivotEnabled,
    ],
  )
  const animationEditModeContextRef = useRef(animationEditModeContext)
  animationEditModeContextRef.current = animationEditModeContext
  const applyAnimationEditMode = useCallback(
    (next: AnimationEditModeState) => {
      animationEditModeRef.current = next
      setAnimationEditMode(next)
    },
    [],
  )
  const animationEditSwitchReason = useMemo(() => {
    const nextSubmode: AnimationEditSubmode =
      animationEditSubmode === 'pose' ? 'rig' : 'pose'
    const result = reduceAnimationEditMode(
      animationEditMode,
      { type: 'select-submode', submode: nextSubmode },
      animationEditModeContext,
    )
    return result.ok ? null : result.reason
  }, [animationEditMode, animationEditModeContext, animationEditSubmode])
  const selectAnimationEditSubmode = useCallback(
    (submode: AnimationEditSubmode): void => {
      const liveAnimation = animationWorkspace.getSnapshot()
      const liveContext: AnimationEditModeContext = {
        ...animationEditModeContextRef.current,
        activeGesture:
          session.isEditing ||
          animationEditModeContextRef.current.activeGesture === true,
        stagedPose: liveAnimation.stagedNodeIds.length > 0,
        autoKey: liveAnimation.autoKey,
      }
      const result = reduceAnimationEditMode(
        animationEditModeRef.current,
        { type: 'select-submode', submode },
        liveContext,
      )
      if (!result.ok) {
        setStatus(result.reason)
        return
      }
      if (!result.changed) {
        return
      }
      applyAnimationEditMode(result.state)
      setStatus(
        result.state.submode === 'rig'
          ? 'Rig editing · pivots, attachment and shared rig edits'
          : 'Pose editing · transform, reusable poses and keyframes',
      )
    },
    [animationWorkspace, applyAnimationEditMode, session.isEditing],
  )
  const evaluateAnimationPolicy = useCallback(
    (
      intent: AnimationEditIntent,
      target: AnimationEditTargetState,
      overrides: Partial<AnimationEditPolicyContext> = {},
    ) =>
      evaluateAnimationEditPolicy({
        ...animationPolicyContextBase,
        ...overrides,
        intent,
        target,
      }),
    [animationPolicyContextBase],
  )
  const rigEditBlockReason = useCallback(
    (intent: AnimationEditIntent, nodeIds: readonly string[]) =>
      rigTargetEditBlockReason(
        intent,
        nodeIds,
        animationEditTargetForNode,
        animationPolicyContextBase,
      ),
    [animationEditTargetForNode, animationPolicyContextBase],
  )
  const animationActionBlockReason = useCallback(
    (intent: AnimationEditIntent): string | null => {
      const decision = evaluateAnimationPolicy(
        intent,
        animationEditTargetForNode(selectedNodeId),
      )
      return decision.allowed ? null : decision.reason
    },
    [animationEditTargetForNode, evaluateAnimationPolicy, selectedNodeId],
  )
  const animationPanelActionReasons = useMemo<
    AnimationRigPanelActionReasons
  >(
    () =>
      animationRigPanelActionReasons(
        animationPolicyContextBase,
        animationEditTargetForNode(selectedNodeId),
      ),
    [
      animationEditTargetForNode,
      animationPolicyContextBase,
      selectedNodeId,
    ],
  )
  const timelineRevealNodeId = selectedNodeId
  useEffect(() => {
    if (editorMode !== 'animate' || timelineRevealNodeId === null) {
      return
    }
    // Selection from the RigTree, viewport or timeline reveals the matching
    // timeline row without changing the frame, keys or clip.
    revealTimelineRowForNode(window.document, timelineRevealNodeId)
  }, [activeClip?.id, editorMode, timelineRevealNodeId])
  const vertexSnapActive =
    vertexSnapEnabled && editorMode === 'animate' && activeClip !== null
  // vxdf.3: temporary editor shading overrides (normal-lit comparison and
  // Vertex Snap) are desired preferences that Clean View masks while active.
  useEffect(() => {
    const overridesActive = normalLitPreview || vertexSnapActive
    setViewportDisplay((current) =>
      reduceViewportDisplay(current, {
        type: 'set-editor-overrides',
        enabled: overridesActive,
      }),
    )
  }, [normalLitPreview, vertexSnapActive])
  const effectiveFaceIds =
    primaryPart === null
      ? []
      : selectedFaceIds.filter((faceId) =>
          primaryPart.mesh.faces.some((face) => face.id === faceId),
        )
  const effectiveFaceId =
    effectiveFaceIds.length === 0
      ? null
      : effectiveFaceIds[effectiveFaceIds.length - 1]
  const selectedSolidFaceIds = solidFaceIdsInSelection(
    primaryPart,
    effectiveFaceIds,
  )
  const canMakePaintable =
    primaryPartEditable && selectedSolidFaceIds.length > 0
  const effectiveCornerIds =
    primaryPart === null
      ? []
      : selectedCornerIds.filter((vertexId) =>
          primaryPart.mesh.vertices.some(
            (vertex) => vertex.id === vertexId,
          ),
        )
  // Stale point ids must not survive a part change or leaving Edit Points.
  // A normal corner toggle does not change these keys, so it keeps its state.
  useEffect(() => {
    setSelectedCornerIds((current) => (current.length === 0 ? current : []))
  }, [primaryPartId, editorMode, shapePointEditing])
  useEffect(() => {
    if (
      selectedGroupId !== null &&
      !document.groups.some((group) => group.id === selectedGroupId)
    ) {
      setSelectedGroupId(null)
    }
  }, [document.groups, selectedGroupId])
  useEffect(() => {
    const target = pendingRevealRef.current
    if (target === null) {
      return
    }
    pendingRevealRef.current = null
    const element =
      target.kind === 'part'
        ? partRowRefs.current.get(target.id)
        : groupLabelRefs.current.get(target.id)
    if (element === undefined) {
      // The active search/filter excludes the target (e.g. a Join/Weld
      // reveal while a visibility filter is on). Temporarily force-show
      // its path once, preserving the filter, then retry the scroll.
      const attemptKey = `${target.kind}:${target.id}`
      if (revealOverrideAttemptRef.current === attemptKey) {
        revealOverrideAttemptRef.current = null
        return
      }
      revealOverrideAttemptRef.current = attemptKey
      pendingRevealRef.current = target
      setPartsRevealOverride(target)
      setRevealRequest((current) => current + 1)
      return
    }
    revealOverrideAttemptRef.current = null
    element.scrollIntoView({ block: 'nearest' })
  }, [revealRequest])
  useEffect(() => {
    // Default the join destination to the primary (last-selected) part. The
    // explicit destination picker can still choose another selected part until
    // the selection itself changes.
    setJoinDestinationId(
      selectedPartIds.length === 0
        ? null
        : selectedPartIds[selectedPartIds.length - 1],
    )
  }, [selectedPartIds])
  useEffect(() => {
    // Weld reuses the Join destination convention: default to the primary
    // (last-selected) part, reset whenever the selection itself changes.
    setWeldDestinationId(
      selectedPartIds.length === 0
        ? null
        : selectedPartIds[selectedPartIds.length - 1],
    )
  }, [selectedPartIds])
  // Intersection feedback is pinned to the committed revision that produced
  // it; any document change invalidates the outline and pair rows.
  useEffect(() => {
    setIntersectionFeedback(null)
    setFocusedIntersectionPairId(null)
  }, [document])
  const intersectionSelectionKey = selectedPartIds.join('\u0000')
  const previousIntersectionSelectionKeyRef = useRef(
    intersectionSelectionKey,
  )
  useEffect(() => {
    if (previousIntersectionSelectionKeyRef.current === intersectionSelectionKey) {
      return
    }
    previousIntersectionSelectionKeyRef.current = intersectionSelectionKey
    if (intersectionFeedback?.scope === 'selection') {
      setIntersectionFeedback(null)
      setFocusedIntersectionPairId(null)
    }
  }, [intersectionSelectionKey, intersectionFeedback?.scope])
  const selectedParts = document.parts.filter((part) =>
    selectedPartIds.includes(part.id),
  )
  const focusedIntersectionPair =
    intersectionFeedback?.pairs.find(
      (pair) => pair.pairId === focusedIntersectionPairId,
    ) ?? null
  const joinDestinationPart =
    selectedParts.find((part) => part.id === joinDestinationId) ??
    primaryPart ??
    selectedParts[0] ??
    null
  const weldDestinationPart =
    selectedParts.find((part) => part.id === weldDestinationId) ??
    primaryPart ??
    selectedParts[0] ??
    null
  const groupParentId =
    selectedParts.length > 0 ? selectedParts[0].parentGroupId : null
  const canGroup =
    selectedParts.length >= 2 &&
    selectedParts.length === selectedPartIds.length &&
    selectedParts.every((part) => part.parentGroupId === groupParentId)
  const groupBlockReason =
    selectedPartIds.length < 2
      ? 'Select two or more parts to group'
      : selectedParts.length !== selectedPartIds.length
        ? 'A selected part is missing · reselect parts to group'
        : selectedParts.some((part) => part.parentGroupId !== groupParentId)
          ? 'Different parents · select siblings to group'
          : null
  const joinPartsBlockReason =
    editorMode !== 'object'
      ? 'Join Parts is available in Build mode'
      : selectedGroupId !== null
        ? 'Select parts, not a group, to join'
        : describeJoinPartsSelection({
            document,
            partIds: selectedPartIds,
            destinationId: joinDestinationPart?.id ?? null,
            viewState: partViewState,
          })
  const weldPartsBlockReason = weldBusy
    ? 'Welding parts…'
    : editorMode !== 'object'
      ? 'Weld is available in Build mode'
      : selectedGroupId !== null
        ? 'Select parts, not a group, to weld'
        : describeWeldPartsSelection({
            document,
            partIds: selectedPartIds,
            destinationId: weldDestinationPart?.id ?? null,
            viewState: partViewState,
          })
  // 15i: persistent chrome + combined Join/Weld copy. The project chip and
  // operation feedback render in the titlebar and the sticky sidebar footer
  // (both outside the tab bodies), so unsaved/busy/failure/cancelled states
  // stay visible with Parts scrolled or Agent active.
  const projectChrome = describeProjectChrome({
    projectName: document.name,
    isDirty: projectIsDirty,
    savingProject,
  })
  const currentOperation = operationFeedback({
    status,
    fileError,
    exportError,
    importError,
    savingProject,
    importing,
    exporting,
    weldBusy,
  })
  const currentActiveOperation = activeOperationLabel({
    savingProject,
    importing,
    exporting,
    weldBusy,
  })
  const joinWeldCopy = describeJoinWeldPanel({
    selectedCount: selectedPartIds.length,
    joinDestinationName: joinDestinationPart?.name ?? null,
    weldDestinationName: weldDestinationPart?.name ?? null,
  })
  const visibleJoinOutcome =
    joinOutcome !== null &&
    joinOutcome.signature ===
      `${selectedPartIds.join('\u0000')}|${joinDestinationPart?.id ?? ''}`
      ? joinOutcome
      : null
  const visibleWeldOutcome =
    weldOutcome !== null &&
    weldOutcome.signature ===
      `${selectedPartIds.join('\u0000')}|${weldDestinationPart?.id ?? ''}`
      ? weldOutcome
      : null
  const alignAnchorId = resolveAlignAnchorId(document, selectedPartIds)
  const alignAnchor =
    alignAnchorId === null
      ? null
      : document.parts.find((part) => part.id === alignAnchorId) ?? null
  const canAlign =
    editorMode === 'object' && selectedGroupId === null && alignAnchor !== null
  // X8 trial: a staged preview is only shown while selection/revision match
  // the signature captured when it was taken; any drift discards it silently.
  const alignDistributeSignature = `${selectedPartIds.join('\u0000')}|${session.revision}`
  const alignDistributePlan = useMemo(() => {
    if (
      alignDistributePreviewState === null ||
      alignDistributePreviewState.signature !== alignDistributeSignature
    ) {
      return null
    }
    return alignDistributePreviewState.kind === 'align'
      ? planAlignPreview(
          document,
          selectedPartIds,
          alignDistributePreviewState.axis,
          partViewState,
        )
      : planDistributePreview(
          document,
          selectedPartIds,
          alignDistributePreviewState.axis,
          partViewState,
        )
  }, [
    alignDistributePreviewState,
    alignDistributeSignature,
    document,
    selectedPartIds,
    partViewState,
  ])
  // X8 trial: a refusal reason belongs to the selection/revision it was
  // computed for; clear it as soon as that context drifts.
  useEffect(() => {
    setAlignDistributeReason(null)
  }, [alignDistributeSignature])
  const toolLabel =
    editorMode === 'animate'
      ? animationEditSubmode === 'rig' || setPivotEnabled
        ? 'Rig'
        : activeClip === null
          ? 'Rig'
          : animateToolLabel(animateTool)
      : selectedGroupId !== null && editorMode === 'object'
        ? 'Group Move'
        : editorMode === 'shape'
          ? 'Shape'
          : editorMode === 'paint'
            ? 'Paint'
            : transformTools.find((tool) => tool.id === transformTool)?.label ??
              'Move'

  const selectedPartLocked =
    primaryPartId !== null && isPartLocked(primaryPartId, partViewState)
  const insetControl = insetFaceControlState({
    selectedFaceCount: effectiveFaceIds.length,
    pointEditing: shapePointEditing,
    partLocked: selectedPartLocked,
  })
  const faceShadingControl = faceShadingControlState({
    pointEditing: shapePointEditing,
    partLocked: selectedPartLocked,
    isEditing: session.isEditing,
    hasPart: primaryPart !== null,
    hasFaceSelection: effectiveFaceIds.length > 0,
    hasFaces: (primaryPart?.mesh.faces.length ?? 0) > 0,
  })
  const edgeLengthProbe =
    shapePointEditing && primaryPartId !== null
      ? probeSelectedEdgeLength(document, primaryPartId, effectiveCornerIds)
      : null
  const edgeLengthControl = edgeLengthControlState({
    pointEditing: shapePointEditing,
    partLocked: selectedPartLocked,
    isEditing: session.isEditing,
    edgeFormed: edgeLengthProbe?.ok ?? false,
    currentLength:
      edgeLengthProbe?.ok ? edgeLengthProbe.currentLength : null,
    requestedLength: parseEdgeLengthValue(edgeLengthDraft),
  })
  const edgeLengthDraftSeed =
    edgeLengthProbe?.ok ? (edgeLengthControl.draftLength ?? '') : ''
  const edgeSelectionKey = edgeLengthProbe?.ok
    ? edgeLengthProbe.vertexIds.join('\u0000')
    : ''
  useEffect(() => {
    if (!edgeLengthFieldFocusedRef.current) {
      setEdgeLengthDraft(edgeLengthDraftSeed)
    }
  }, [edgeLengthDraftSeed, edgeSelectionKey, primaryPartId, shapePointEditing])
  const cutFaceControl = cutFaceControlState({
    selectedFaceCount: effectiveFaceIds.length,
    pointEditing: shapePointEditing,
    partLocked: selectedPartLocked,
    isEditing: session.isEditing,
  })
  const cutFaceFraction = parseCutFacePercent(cutFaceDraft)
  // X7: post-commit adjustment re-probes the ORIGINAL pre-cut baseline, so
  // repeated parameter changes never stack on the previous preview/result.
  const cutFaceProbeDocument =
    cutFacePreview?.postCommit?.baselineDocument ?? document
  const cutFaceProbe = useMemo(
    () =>
      cutFacePreview !== null && cutFaceFraction !== null
        ? probeCutFace(
            cutFaceProbeDocument,
            cutFacePreview.partId,
            cutFacePreview.faceId,
            cutFaceDirection,
            cutFaceFraction,
          )
        : null,
    [cutFaceProbeDocument, cutFacePreview, cutFaceDirection, cutFaceFraction],
  )
  const cutFacePreviewLineKey =
    cutFaceProbe?.ok === true
      ? `${cutFaceProbe.preview.partId}|${cutFaceProbe.preview.newVertexPositions
          .map((position) => `${position.x},${position.y},${position.z}`)
          .join('|')}`
      : ''
  const cutFacePreviewLine = useMemo(
    () =>
      cutFaceProbe?.ok === true
        ? {
            partId: cutFaceProbe.preview.partId,
            positions: cutFaceProbe.preview.newVertexPositions,
          }
        : null,
    // Memoized by the serialized segment so the viewport only resyncs when
    // the candidate line itself moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cutFacePreviewLineKey],
  )
  const bevelEdgeControl = bevelEdgeControlState({
    pointEditing: shapePointEditing,
    partLocked: selectedPartLocked,
    isEditing: session.isEditing,
    edgeFormed: edgeLengthProbe?.ok ?? false,
  })
  const bevelWidth = parseBevelWidthValue(bevelWidthDraft)
  const bevelProbe = useMemo(
    () =>
      bevelPreview !== null && bevelWidth !== null
        ? probeBevelEdge(
            document,
            bevelPreview.partId,
            bevelPreview.vertexIds,
            bevelWidth,
            bevelSegments,
          )
        : null,
    [document, bevelPreview, bevelWidth, bevelSegments],
  )
  const bevelPreviewKey =
    bevelProbe?.ok === true
      ? `${bevelProbe.preview.partId}|${bevelProbe.preview.newVertexPositionsAtA
          .map((position) => `${position.x},${position.y},${position.z}`)
          .join('|')}|${bevelProbe.preview.newVertexPositionsAtB
          .map((position) => `${position.x},${position.y},${position.z}`)
          .join('|')}`
      : ''
  const bevelPreviewOverlay = useMemo(
    () =>
      bevelProbe?.ok === true
        ? {
            partId: bevelProbe.preview.partId,
            rails: bevelProbe.preview.newVertexPositionsAtA.map((position, index) => [
              position,
              bevelProbe.preview.newVertexPositionsAtB[index],
            ]),
            arcs: [
              bevelProbe.preview.newVertexPositionsAtA,
              bevelProbe.preview.newVertexPositionsAtB,
            ],
          }
        : null,
    // Memoized by the serialized rails/arcs so the viewport only resyncs when
    // the candidate bevel itself moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bevelPreviewKey],
  )
  const cornerSelectionKey = [...effectiveCornerIds].sort().join('\u0000')
  // A bevel preview is captured against one committed revision and target:
  // mode, point-editing, selection, lock, undo or any competing edit cancels it.
  useEffect(() => {
    if (bevelPreview === null) {
      return
    }
    if (
      editorMode !== 'shape' ||
      !shapePointEditing ||
      primaryPartId !== bevelPreview.partId ||
      cornerSelectionKey !== bevelPreview.vertexIds.join('\u0000') ||
      session.revision !== bevelPreview.revision ||
      selectedPartLocked
    ) {
      setBevelPreview(null)
    }
  }, [
    bevelPreview,
    editorMode,
    shapePointEditing,
    primaryPartId,
    cornerSelectionKey,
    session.revision,
    selectedPartLocked,
  ])
  // X7: project replacement (and recovery restore, which swaps generation)
  // clears adjust/join staging; the tip proof would refuse anyway.
  useEffect(() => {
    setCommittedCutAdjust(null)
    setJoinPartsPreview(null)
  }, [session.generation])
  // A cut preview is captured against one committed revision and target:
  // mode, point-editing, selection, lock, undo or any competing edit cancels it.
  useEffect(() => {
    if (cutFacePreview === null) {
      return
    }
    if (
      editorMode !== 'shape' ||
      shapePointEditing ||
      primaryPartId !== cutFacePreview.partId ||
      effectiveFaceId !== cutFacePreview.faceId ||
      session.revision !== cutFacePreview.revision ||
      selectedPartLocked
    ) {
      setCutFacePreview(null)
    }
  }, [
    cutFacePreview,
    editorMode,
    shapePointEditing,
    primaryPartId,
    effectiveFaceId,
    session.revision,
    selectedPartLocked,
  ])
  const shapeStatus =
    primaryPartId === null
      ? 'Select a part, then click a face'
      : selectedPartLocked
        ? 'Locked part · unlock it to reshape'
        : shapePointEditing
          ? effectiveCornerIds.length > 0
            ? `${effectiveCornerIds.length} corner${
                effectiveCornerIds.length === 1 ? '' : 's'
              } selected · drag X/Y/Z`
            : 'Edit Points · click corners to select'
          : effectiveFaceIds.length > 1
            ? `${effectiveFaceIds.length} faces selected · click Join Faces to merge them`
            : effectiveFaceId !== null
              ? 'Face selected · Shift-click another face to join, or drag the Pull arrow'
              : 'Hover a face to preview · click to select · Shift-click adds faces'
  const canSimplifyModel = document.parts.some(
    (part) => !hiddenPartIds.has(part.id) && !lockedPartIds.has(part.id),
  )
  const simplifyModelControl = simplifyModelControlState({
    mode: editorMode,
    isEditing: session.isEditing,
    hasEditableParts: canSimplifyModel,
    busy: importing || exporting,
  })

  const applyAction = (action: () => void, historyLabel?: string): void => {
    try {
      // Scoped label (X13): nested calls shield/restore the outer label.
      session.withHistoryLabel(historyLabel, action)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Action failed')
    }
  }

  const patchPresentation = (patch: ProjectPresentationPatch): void => {
    applyAction(() => {
      session.apply((current) => patchProjectPresentation(current, patch))
    }, 'Change appearance')
  }

  // R04: typed-lamp panel host wiring. Sampled rows/header counts use
  // the SAME workspace sample seam as viewport playback (active clip +
  // structural frame via buildLampInspection); callbacks commit through
  // lampAuthoring transitions (preset split host-side), pinned to the
  // render-time revision, errors surface as status text.
  const lampInspection = useMemo(() => {
    if ((document.lights?.length ?? 0) === 0) return null
    try {
      return buildLampInspection(
        document,
        activeClip !== null
          ? { clipId: activeClip.id, frame: animation.frame }
          : {},
      )
    } catch {
      return null
    }
  }, [document, activeClip?.id, animation.frame])
  const lampHandlers = createLampPanelHandlers(session, {
    expectedRevision: session.revision,
    swallowErrors: true,
    getSampleFrame: () => {
      const snapshot = animationWorkspace.getSnapshot()
      return snapshot.activeClipId === null
        ? null
        : {
            clipId: snapshot.activeClipId,
            frame: Math.round(snapshot.frame),
          }
    },
    onError: (message) => setStatus(message),
  })

  // R07 local-fog panel host wiring (3.21): field changes recompute
  // the whole-config patch from the CURRENT document inside one
  // session.apply (one undo step), so a render-time snapshot can
  // never clobber a concurrent edit and a stale generation/editing
  // session rejects through the same path as `patchPresentation`.
  const localFogHandlers = {
    onPatchLocalFogVolume: (
      volumeId: string,
      patch: LocalFogVolumeControlPatch,
    ): void => {
      applyAction(() => {
        session.apply((current) => {
          const built = buildLocalFogVolumePatch(
            current.presentation?.localFogVolumes ?? null,
            volumeId,
            patch,
          )
          return built === null
            ? current
            : patchProjectPresentation(current, built)
        })
      }, 'Change appearance')
    },
    onPatchLocalFogConfig: (patch: LocalFogConfigControlPatch): void => {
      applyAction(() => {
        session.apply((current) => {
          const built = buildLocalFogConfigPatch(
            current.presentation?.localFogVolumes ?? null,
            patch,
          )
          return built === null
            ? current
            : patchProjectPresentation(current, built)
        })
      }, 'Change appearance')
    },
  }

  // R05 cinematic-tone panel host wiring (3.14): field changes
  // recompute the whole-record patch from the CURRENT document inside
  // one session.apply (one undo step), so a render-time snapshot can
  // never clobber a concurrent edit; `null` clears the record back to
  // the legacy shading path. Invalid changes (builder null) are
  // no-ops returning the current document unchanged.
  const cinematicToneHandlers = {
    onPatchCinematicTone: (
      patch: CinematicToneControlPatch | null,
    ): void => {
      applyAction(() => {
        session.apply((current) => {
          if (patch === null) {
            return patchProjectPresentation(current, {
              cinematicTone: null,
            })
          }
          const built = buildCinematicTonePatch(
            current.presentation?.cinematicTone ?? null,
            patch,
          )
          return built === null
            ? current
            : patchProjectPresentation(current, built)
        })
      }, 'Change appearance')
    },
  }

  // R10 seeded-particles panel host wiring (3.24): field changes
  // recompute the whole-config patch from the CURRENT document inside
  // one session.apply (one undo step), so a render-time snapshot can
  // never clobber a concurrent edit and a stale generation/editing
  // session rejects through the same path as `patchPresentation`.
  // Invalid changes (builder null) are no-ops returning the current
  // document unchanged. Emitter creation remains DSL-only.
  const seededParticlesHandlers = {
    onPatchSeededParticleEmitter: (
      emitterId: string,
      patch: SeededParticleEmitterControlPatch,
    ): void => {
      applyAction(() => {
        session.apply((current) => {
          const built = buildSeededParticleEmitterPatch(
            current.presentation?.seededParticles ?? null,
            emitterId,
            patch,
          )
          return built === null
            ? current
            : patchProjectPresentation(current, built)
        })
      }, 'Change appearance')
    },
    onPatchSeededParticlesConfig: (
      patch: SeededParticlesConfigControlPatch,
    ): void => {
      applyAction(() => {
        session.apply((current) => {
          const built = buildSeededParticlesConfigPatch(
            current.presentation?.seededParticles ?? null,
            patch,
          )
          return built === null
            ? current
            : patchProjectPresentation(current, built)
        })
      }, 'Change appearance')
    },
  }

  // R09 contact-AO panel host wiring (3.27): field changes recompute the
  // whole-record patch from the CURRENT document inside one session.apply
  // (one undo step), stale-safe against concurrent edits/gestures; null
  // clears the record back to the legacy shading path.
  const contactAOHandlers = {
    onPatchContactAO: (
      patch: ContactAOControlPatch | null,
    ): void => {
      applyAction(() => {
        session.apply((current) => {
          if (patch === null) {
            return patchProjectPresentation(current, { contactAO: null })
          }
          const built = buildContactAOPatch(
            current.presentation?.contactAO ?? null,
            patch,
          )
          return built === null
            ? current
            : patchProjectPresentation(current, built)
        })
      }, 'Change appearance')
    },
  }

  // R09 derived crevice-occlusion bake (3.27): computed from the current
  // selected part's geometry + authored contact-AO record, validated at
  // consume time through validateVertexOcclusionBake (version key +
  // static-only diagnostics). Bakes stay derived runtime data at format
  // 42 (never persisted), so the action produces status/badges only.
  const contactAOBake: ContactAOBakeBadges | null =
    primaryPartId === null
      ? null
      : contactAOBakeBadgesForPart(document, primaryPartId)
  const handleBakeContactAO = (): void => {
    if (primaryPartId === null) {
      setStatus('Select a part to bake crevice occlusion')
      return
    }
    const baked = bakeContactAOForPart(document, primaryPartId, presentation?.contactAO)
    if (baked === null) {
      setStatus('Select a part to bake crevice occlusion')
      return
    }
    const { validity, bake, badges } = baked
    if (!validity.valid) {
      setStatus(`Crevice bake refused · ${validity.diagnostics.join(', ')}`)
      return
    }
    let minFactor = 1
    for (let i = 0; i < bake.factors.length; i += 1) {
      minFactor = Math.min(minFactor, bake.factors[i]!)
    }
    setStatus(
      `Crevice occlusion baked · ${bake.vertexCount} vertices · min factor ${minFactor.toFixed(3)} · version ${badges.versionKey} · static-only`,
    )
  }

  // R11 art-profile panel host wiring (3.28): the active profile marker
  // is derived from the committed presentation via detectArtProfile, so
  // undo/redo/save/load need no extra persisted field. Preview and apply
  // both recompute against the current document inside one session.apply
  // (one undo step, stale-safe).
  const [artProfileTier, setArtProfileTier] = useState<ArtProfilePanelTier>('full')
  const detectedArtProfileId =
    detectArtProfile(session.committedDocument.presentation)?.profileId ?? null
  const [selectedArtProfileId, setSelectedArtProfileId] = useState<string | null>(
    detectedArtProfileId,
  )
  const activeArtProfileId = selectedArtProfileId ?? detectedArtProfileId
  const artProfilePreviewPlan = planArtProfile(
    session.committedDocument,
    activeArtProfileId,
    { tier: artProfileTier as ArtQualityTier, output: 'interactive' },
  )
  const artProfilePreview: ArtProfilePanelPreview = {
    profileId: artProfilePreviewPlan.profileId,
    diffFields: artProfilePreviewPlan.diff.map((entry) => entry.field),
    downgrades: artProfilePreviewPlan.downgrades.map(
      (entry) => `${entry.diagnostic} (${entry.source}): ${entry.detail}`,
    ),
    refusals: [...artProfilePreviewPlan.refusals],
    diagnostics: [...artProfilePreviewPlan.diagnostics],
  }
  const artProfileHandlers = {
    onSelectArtProfile: (profileId: string | null): void => {
      setSelectedArtProfileId(profileId)
    },
    onSelectArtProfileTier: (tier: ArtProfilePanelTier): void => {
      setArtProfileTier(tier)
    },
    onApplyArtProfile: (): void => {
      applyAction(() => {
        const chosen = activeArtProfileId
        const tier = artProfileTier as ArtQualityTier
        if (!artProfilePreviewPlan.ok) {
          setStatus(`Art profile refused · ${artProfilePreviewPlan.refusals.join('; ')}`)
          return
        }
        const applied = session.apply((current) => {
          const plan = planArtProfile(current, chosen, {
            tier,
            output: 'interactive',
          })
          return plan.ok && plan.nextDocument !== null ? plan.nextDocument : current
        }, 'Apply art profile')
        setStatus(
          applied
            ? `Applied art profile ${chosen ?? 'legacy'} · Cmd/Ctrl+Z to undo`
            : 'Art profile unchanged',
        )
      }, 'Apply art profile')
    },
  }

  // P03 continuous-light gestures: one controller snapshots the committed
  // presentation + session revision/generation per gesture. Samples stage
  // outside the document and preview through uniform-only viewport calls
  // (requestAnimationFrame coalescing inside the controller); release
  // commits exactly one session.apply patch (one undo step). Committed
  // reads go through `session.committedDocument` so an in-flight foreign
  // transaction never leaks its baseline into a preview restore.
  const [lightGesture] = useState(
    () =>
      new LightGestureController({
        getState: () => ({
          revision: session.revision,
          generation: session.generation,
          isEditing: session.isEditing,
        }),
        getCommittedPresentation: () =>
          session.committedDocument.presentation,
        onPreview: (presentation) =>
          viewportRef.current?.previewLighting(presentation),
        onCommit: (patch): LightGestureCommitResult => {
          try {
            const applied = session.apply(
              (current) => patchProjectPresentation(current, patch),
              'Adjust lighting',
            )
            return applied ? 'applied' : 'no-op'
          } catch (error) {
            setStatus(
              error instanceof Error ? error.message : 'Action failed',
            )
            return 'rejected'
          }
        },
      }),
  )

  // Any committed document change that did not come from the gesture's
  // own release (undo/redo, discrete edits, project replacement) makes
  // its snapshot stale: abort and restore the now-committed rig preview.
  useEffect(() => {
    lightGesture.invalidateIfStale()
  }, [document, lightGesture])

  useEffect(
    () => () => {
      lightGesture.dispose()
    },
    [lightGesture],
  )

  /**
   * vxdf.1: single guarded entry point for workspace navigation. The pure
   * reducer owns the workspace/Model-submode/Render-return state and refuses
   * unsafe switches with an actionable reason. App applies only transient
   * effects (pausing playback at the current frame); nothing here touches the
   * document, staged pose, selection history or project dirty state.
   */
  const applyWorkspaceAction = useCallback(
    (action: WorkspaceAction): WorkspaceTransitionResult => {
      const dialog =
        turntableOpen
          ? 'turntable export dialog'
          : gifOpen
            ? 'GIF export dialog'
            : glbExportSnapshot !== null
              ? 'GLB export dialog'
              : dirtyReplacement !== null
                ? 'unsaved changes dialog'
                : addOpen
                  ? 'Add menu'
                  : null
      const animationSnapshot = animationWorkspace.getSnapshot()
      const activeGesture =
        session.isEditing ||
        paintStrokeRef.current !== null ||
        lightGesture.activeOwner !== null ||
        sidebarDragRef.current !== null ||
        cameraPilot !== null ||
        viewportRef.current?.isCameraInteractionActive() === true
      const result = reduceWorkspace(workspaceStateRef.current, action, {
        activeGesture,
        stagedPose: animationSnapshot.stagedNodeIds.length > 0,
        playing: animationSnapshot.playing,
        modalDialog: dialog,
        projectDirty: projectLifecycle.isDirty,
      })
      if (!result.ok) {
        setStatus(result.reason)
        return result
      }
      const leavingAnimate =
        workspaceStateRef.current.workspace === 'animate' &&
        result.changed &&
        result.state.workspace !== 'animate'
      if (
        leavingAnimate &&
        action.type !== 'restore-editor-mode' &&
        action.type !== 'project-replaced'
      ) {
        const exitBlock = animationAnimateExitBlockReason({
          ...animationEditModeContextRef.current,
          activeGesture:
            activeGesture ||
            animationEditModeContextRef.current.activeGesture === true,
          stagedPose: animationSnapshot.stagedNodeIds.length > 0,
          stagedPreview: currentPlan !== null,
          pivotEnabled: setPivotEnabled,
          attachPending,
          autoKey: animationSnapshot.autoKey,
        })
        if (exitBlock !== null) {
          setStatus(exitBlock.reason)
          return {
            ok: false,
            changed: false,
            state: workspaceStateRef.current,
            effects: [],
            reason: exitBlock.reason,
          }
        }
      }
      if (result.effects.includes('pause-playback')) {
        animationWorkspace.pause()
      }
      if (action.type === 'project-replaced') {
        const reset = reduceAnimationEditMode(
          animationEditModeRef.current,
          { type: 'project-replaced' },
        )
        if (reset.changed) {
          applyAnimationEditMode(reset.state)
        }
      }
      if (result.changed) {
        const previousWorkspace = workspaceStateRef.current.workspace
        // F1 (central): any transition into or out of Render clears solo,
        // covering exits that bypass returnFromRender (Build/Shape/etc.).
        if (
          previousWorkspace === 'render' ||
          result.state.workspace === 'render'
        ) {
          setSoloTarget(null)
        }
        workspaceStateRef.current = result.state
        setWorkspaceState(result.state)
        setEditorMode(workspaceEditorMode(result.state))
        if (
          previousWorkspace !== 'animate' &&
          result.state.workspace === 'animate'
        ) {
          const entered = reduceAnimationEditMode(
            animationEditModeRef.current,
            { type: 'enter-animate' },
          )
          if (entered.changed) {
            applyAnimationEditMode(entered.state)
          }
        }
      }
      return result
    },
    [
      addOpen,
      animationWorkspace,
      applyAnimationEditMode,
      attachPending,
      cameraPilot,
      currentPlan,
      dirtyReplacement,
      gifOpen,
      glbExportSnapshot,
      lightGesture,
      projectLifecycle,
      session,
      setPivotEnabled,
      turntableOpen,
    ],
  )

  // w7v: Escape exits the temporary lighting preview only when no more
  // specific editor action owns Escape: an open dialog/menu, an in-flight
  // session or paint gesture, an active light-gesture drag, a text-like
  // field (rename, search, numeric drafts), the Light panel itself, or a
  // staged 2D shape preview each keep their existing Escape behaviour.
  // Range sliders and buttons do not own Escape, so pressing it there
  // (including on the Paint Lit toggle) exits the preview. Exiting only
  // flips session-only state; revision and dirty state are untouched.
  useEffect(() => {
    if (!normalLitPreview) {
      return
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return
      }
      if (
        turntableOpen ||
        gifOpen ||
        glbExportSnapshot !== null ||
        addOpen ||
        dirtyReplacement !== null ||
        simplifyPreview !== null ||
        cutFacePreview !== null ||
        bevelPreview !== null ||
        renamingId !== null ||
        session.isEditing ||
        paintStrokeRef.current !== null ||
        sidebarDragRef.current !== null ||
        lightGesture.activeOwner !== null
      ) {
        return
      }
      const target = event.target
      if (target instanceof HTMLElement) {
        if (target.closest('[data-lighting-panel]') !== null) {
          return
        }
        const tag = target.tagName
        if (
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.isContentEditable ||
          (tag === 'INPUT' &&
            !['range', 'checkbox', 'radio', 'button', 'submit'].includes(
              (target.getAttribute('type') ?? '').toLowerCase(),
            ))
        ) {
          return
        }
      }
      if (window.document.querySelector('[data-shape-preview]') !== null) {
        return
      }
      event.preventDefault()
      exitLightingPreview()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    normalLitPreview,
    exitLightingPreview,
    turntableOpen,
    gifOpen,
    glbExportSnapshot,
    addOpen,
    dirtyReplacement,
    simplifyPreview,
    cutFacePreview,
    bevelPreview,
    renamingId,
    session,
    lightGesture,
  ])

  const handleAdd = (kind: PrimitiveKind, label: string): void => {
    applyAction(() => {
      const partId = createPartId(kind)
      const basePart = createPrimitivePart({
        id: partId,
        name: nextPartName(document.parts, label),
        kind,
        segments: isRoundPrimitiveKind(kind) ? addSegments : undefined,
        smoothShading:
          isRoundPrimitiveKind(kind) && addSmoothShading ? true : undefined,
      })
      const slot = nextPartSlot(document.parts.length)
      const part = {
        ...basePart,
        position: {
          x: basePart.position.x + slot.x,
          y: basePart.position.y,
          z: basePart.position.z + slot.z,
        },
      }

      let paintReady = false
      const applied = session.apply((current) => {
        const withPart: ProjectDocument = {
          ...current,
          parts: [...current.parts, part],
        }

        try {
          const allocated = allocateUv(
            withPart,
            partId,
            part.mesh.faces.map((face) => face.id),
          )
          paintReady = true
          return allocated.document
        } catch {
          return withPart
        }
      })

      setAddOpen((open) => open && keepAddBrowserOpen)
      if (applied) {
        selectOnly(partId)
        setStatus(
          paintReady
            ? `Added ${part.name} · paint-ready texture`
            : `Added ${part.name} · UV allocation unavailable`,
        )
      }
    }, `Add ${label}`)
  }

  const selectOnly = (partId: string | null): void => {
    setSelectedGroupId(null)
    setSelectedPartIds(partId === null ? [] : [partId])
    if (partId !== primaryPartId) {
      setSelectedFaceIds([])
      setSelectedCornerIds([])
      setHoveredFace(null)
    }
  }

  const attachSelectedNodeToGroup = (groupId: string): void => {
    if (selectedNodeId === null) {
      setStatus('Select a part or pivot to attach')
      return
    }
    const target = document.groups.find((group) => group.id === groupId)
    if (target === undefined) {
      setStatus('Attach target is no longer available')
      return
    }
    const decision = evaluateAnimationPolicy(
      'rig-attach',
      animationEditTargetForNode(selectedNodeId),
    )
    if (!decision.allowed) {
      setStatus(decision.reason)
      return
    }

    applyAction(() => {
      const applied = session.apply(
        attachNodeEdit(selectedNodeId, groupId, {
          preserveMotion: preserveMotionOnReparent,
        }),
      )
      setAttachPending(false)
      setStatus(
        applied
          ? `Attached ${selectedNode?.name ?? 'node'} to ${target.name} · Cmd/Ctrl+Z to undo`
          : 'Attach unchanged · node is already in that pivot',
      )
    }, 'Attach node')
  }

  const selectGroupOnly = (groupId: string): void => {
    if (editorMode === 'animate' && attachPending) {
      attachSelectedNodeToGroup(groupId)
      return
    }

    setSelectedGroupId(groupId)
    setSelectedPartIds([])
    setSelectedFaceIds([])
    setSelectedCornerIds([])
    setHoveredFace(null)
    const group = document.groups.find((candidate) => candidate.id === groupId)
    setStatus(
      group === undefined
        ? null
        : `${group.name} selected · Move moves every part inside`,
    )
  }

  const revealNodeInPartsTree = (
    kind: 'part' | 'group',
    id: string,
  ): void => {
    if (sidebarTab !== 'parts') return
    setCollapsedGroupIds((current) =>
      expandAncestorsForNodeIds(current, document, [id]),
    )
    pendingRevealRef.current = { kind, id }
    setRevealRequest((current) => current + 1)
  }

  /**
   * vxdf.8: route rig-tree selection through the existing selected node state.
   * Multi-part selections keep order with the primary target last; a group
   * stays single-select and no frame/clip/key is touched.
   */
  const applyRigTreeSelectionToEditor = (selection: RigTreeSelection): void => {
    const next = nodeSelectionFromRigTreeSelection(document, selection)
    setSelectedGroupId(next.selectedGroupId)
    setSelectedPartIds([...next.selectedPartIds])
    setSelectedFaceIds([])
    setSelectedCornerIds([])
    setHoveredFace(null)
    const primary =
      next.selectedGroupId ??
      next.selectedPartIds[next.selectedPartIds.length - 1] ??
      null
    if (primary === null) {
      setStatus('Primary target cleared · select a part or pivot to key')
      return
    }
    const group = document.groups.find((candidate) => candidate.id === primary)
    const part = document.parts.find((candidate) => candidate.id === primary)
    revealNodeInPartsTree(group !== undefined ? 'group' : 'part', primary)
    const count =
      next.selectedGroupId !== null ? 1 : next.selectedPartIds.length
    setStatus(
      count > 1
        ? `${count} targets selected · primary ${part?.name ?? group?.name ?? primary}`
        : `${part?.name ?? group?.name ?? primary} selected · key target ready`,
    )
  }

  const handleClearRigPrimaryTarget = (): void => {
    setSelectedGroupId(null)
    setSelectedPartIds([])
    setSelectedFaceIds([])
    setSelectedCornerIds([])
    setHoveredFace(null)
    setStatus('Primary target cleared · select a part or pivot to key')
  }

  const rigNodeName = (nodeId: string): string =>
    document.groups.find((group) => group.id === nodeId)?.name ??
    document.parts.find((part) => part.id === nodeId)?.name ??
    nodeId

  const handleRigTreeAction = (action: RigTreeAction): void => {
    if (action.type === 'set-selection') {
      applyRigTreeSelectionToEditor({
        selectedIds: action.selectedIds,
        primaryTargetId: action.primaryTargetId,
      })
      return
    }
    if (action.type === 'select-node') {
      applyRigTreeSelectionToEditor({
        selectedIds: [action.nodeId],
        primaryTargetId: action.nodeId,
      })
      return
    }
    if (action.type === 'clear-selection') {
      handleClearRigPrimaryTarget()
      return
    }
    setRigTreeState((current) => reduceRigTreeState(current, action))
    switch (action.type) {
      case 'hide-node':
      case 'hide-branch':
        setStatus(`${rigNodeName(action.nodeId)} hidden · still saved and exported`)
        break
      case 'show-node':
      case 'show-branch':
        setStatus(`${rigNodeName(action.nodeId)} visible`)
        break
      case 'toggle-hide-node':
      case 'toggle-branch-hide':
        setStatus(
          rigTreeDisplayState.masks[action.mask].hiddenIds.has(action.nodeId)
            ? `${rigNodeName(action.nodeId)} visible`
            : `${rigNodeName(action.nodeId)} hidden · still saved and exported`,
        )
        break
      case 'set-locked':
      case 'toggle-lock': {
        const nextLocked =
          action.type === 'set-locked'
            ? action.locked
            : !rigTreeDisplayState.masks[action.mask].lockedIds.has(action.nodeId)
        setStatus(
          nextLocked
            ? `${rigNodeName(action.nodeId)} locked · cannot be manipulated or keyed`
            : `${rigNodeName(action.nodeId)} unlocked`,
        )
        break
      }
      case 'isolate':
        setStatus(
          `${rigNodeName(action.nodeId)} isolated · restore brings back previous visibility`,
        )
        break
      case 'restore-isolation':
        setStatus('Isolation restored · previous visibility preserved')
        break
      case 'create-collection':
        setStatus(`Created visibility collection ${action.name.trim() || 'Collection'}`)
        break
      case 'delete-collection':
        setStatus('Deleted visibility collection')
        break
      case 'toggle-collection':
      case 'set-collection-enabled':
        setStatus('Updated visibility collection')
        break
      default:
        break
    }
  }

  const handleToggleHidden = (partId: string): void => {
    const part = document.parts.find((candidate) => candidate.id === partId)
    if (part === undefined) {
      return
    }

    const hide = !hiddenPartIds.has(partId)
    setHiddenPartIds((current) => {
      const next = new Set(current)
      if (hide) {
        next.add(partId)
      } else {
        next.delete(partId)
      }
      return next
    })

    if (hide) {
      setSelectedPartIds((current) =>
        current.filter((candidate) => candidate !== partId),
      )
      if (primaryPartId === partId) {
        setSelectedFaceIds([])
        setSelectedCornerIds([])
        setHoveredFace(null)
      }
    }

    setStatus(
      hide
        ? `${part.name} hidden · still saved and exported`
        : `${part.name} visible · back in the same place`,
    )
  }

  /**
   * Hide the whole multi-part selection in one session-only step and remember
   * exactly that subset for Restore.
   */
  const handleHideSelectedParts = (): void => {
    const existing = new Set(document.parts.map((part) => part.id))
    const ids = [...new Set(selectedPartIds)].filter((partId) =>
      existing.has(partId),
    )
    if (ids.length === 0) {
      return
    }
    const result = hidePartSubset(hiddenPartIds, ids)
    if (result.addedPartIds.length === 0) {
      setStatus('Selected parts are already hidden · use Restore to show them')
      return
    }
    const added = new Set(result.addedPartIds)
    setHiddenPartIds(result.hiddenPartIds)
    setRestoreHiddenSubset(result.restoreSubset)
    setSelectedPartIds((current) =>
      current.filter((partId) => !added.has(partId)),
    )
    if (primaryPartId !== null && added.has(primaryPartId)) {
      setSelectedFaceIds([])
      setSelectedCornerIds([])
      setHoveredFace(null)
    }
    setStatus(
      result.addedPartIds.length === 1
        ? '1 selected part hidden · still saved and exported'
        : `${result.addedPartIds.length} selected parts hidden · still saved and exported`,
    )
  }

  /** Restore exactly the remembered hidden subset, leaving others hidden. */
  const handleRestoreHiddenSubset = (): void => {
    const result = restorePartSubset(hiddenPartIds, restoreHiddenSubset)
    if (result.restoredPartIds.length === 0) {
      return
    }
    setHiddenPartIds(result.hiddenPartIds)
    setStatus(
      result.restoredPartIds.length === 1
        ? '1 hidden part restored · same place'
        : `${result.restoredPartIds.length} hidden parts restored · same place`,
    )
  }

  const handleToggleLocked = (partId: string): void => {
    const part = document.parts.find((candidate) => candidate.id === partId)
    if (part === undefined) {
      return
    }

    const lock = !lockedPartIds.has(partId)
    setLockedPartIds((current) => {
      const next = new Set(current)
      if (lock) {
        next.add(partId)
      } else {
        next.delete(partId)
      }
      return next
    })

    if (lock) {
      setSelectedCornerIds([])
      setStatus(`${part.name} locked · visible but cannot be edited or painted`)
    } else {
      setStatus(`${part.name} unlocked · edits and paint available again`)
    }
  }

  const handlePickShape = (
    partId: string | null,
    faceId: string | null,
    additive: boolean,
  ): void => {
    const result = applyShapeFacePick(
      { partId: primaryPartId, faceIds: effectiveFaceIds },
      { partId, faceId, additive },
    )

    if (result.kind === 'blocked') {
      setStatus(result.reason)
      return
    }

    setSelectedGroupId(null)
    setSelectedPartIds(
      result.selection.partId === null ? [] : [result.selection.partId],
    )
    setSelectedFaceIds(result.selection.faceIds)
    setSelectedCornerIds([])

    if (result.kind === 'clear') {
      setStatus(null)
    } else if (result.kind === 'toggle' && result.selection.faceIds.length > 1) {
      setStatus(
        `${result.selection.faceIds.length} faces selected · click Join Faces to merge them`,
      )
    } else if (result.kind === 'toggle') {
      setStatus(
        result.selection.faceIds.length === 0
          ? 'No face selected · click a face'
          : 'Face selected · Shift-click to add another face',
      )
    }
  }

  const handleHoverFace = (
    face: { partId: string; faceId: string } | null,
  ): void => {
    setHoveredFace((current) =>
      current?.partId === face?.partId && current?.faceId === face?.faceId
        ? current
        : face,
    )
  }

  const handleInspectFace = (partId: string, faceId: string): void => {
    setSelectedGroupId(null)
    setSelectedPartIds([partId])
    setSelectedFaceIds([faceId])
    setSelectedCornerIds([])
    setHoveredFace({ partId, faceId })
    setStatus('Inspecting face · click the canvas to paint when ready')
  }

  const handleToggleCorner = (vertexId: string): void => {
    setSelectedCornerIds((current) =>
      current.includes(vertexId)
        ? current.filter((candidate) => candidate !== vertexId)
        : [...current, vertexId],
    )
  }

  const toggleSelected = (partId: string): void => {
    setSelectedGroupId(null)
    setSelectedPartIds((current) => togglePartSelection(current, partId))
  }

  /** Replace the part selection with a flattened-order range (target last). */
  const selectPartRange = (rangePartIds: readonly string[]): boolean => {
    if (rangePartIds.length === 0) return false
    const targetId = rangePartIds[rangePartIds.length - 1]
    setSelectedGroupId(null)
    setSelectedPartIds([...rangePartIds])
    if (targetId !== primaryPartId) {
      setSelectedFaceIds([])
      setSelectedCornerIds([])
      setHoveredFace(null)
    }
    return true
  }

  const rangeAnchorPartIds = (
    targetKey: string,
  ): string[] => {
    const anchor =
      partsRangeAnchorRef.current ??
      (primaryPartId !== null
        ? partsTreeRowKey('part', primaryPartId)
        : selectedGroupId !== null
          ? partsTreeRowKey('group', selectedGroupId)
          : targetKey)
    return partIdsBetweenRows(partsVisibleRowsRef.current, anchor, targetKey)
  }

  const handleSelectRow = (
    event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean },
    partId: string,
  ): void => {
    const targetKey = partsTreeRowKey('part', partId)
    if (event.shiftKey && !event.metaKey && !event.ctrlKey) {
      // Shift+click extends the range from the last plain-click anchor;
      // with no usable anchor it falls back to the old toggle behaviour.
      if (
        !selectPartRange(rangeAnchorPartIds(targetKey)) &&
        partsRangeAnchorRef.current === null
      ) {
        toggleSelected(partId)
      }
      return
    }
    partsRangeAnchorRef.current = targetKey
    if (event.metaKey || event.ctrlKey) {
      toggleSelected(partId)
    } else {
      selectOnly(partId)
    }
  }

  const handleSelectGroupRow = (
    event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean },
    groupId: string,
  ): void => {
    const targetKey = partsTreeRowKey('group', groupId)
    if (event.shiftKey && !event.metaKey && !event.ctrlKey) {
      // Groups stay single-select (existing semantics); a Shift range that
      // spans parts selects those parts instead.
      if (selectPartRange(rangeAnchorPartIds(targetKey))) {
        return
      }
    }
    partsRangeAnchorRef.current = targetKey
    selectGroupOnly(groupId)
  }

  const focusPartsTreeRow = (key: string): void => {
    const separator = key.indexOf(':')
    const kind = key.slice(0, separator)
    const id = key.slice(separator + 1)
    const element =
      kind === 'part'
        ? partRowRefs.current.get(id)
        : groupLabelRefs.current.get(id)
    element?.focus()
    element?.scrollIntoView({ block: 'nearest' })
  }

  /** Plain keyboard move: focus + single selection, anchor follows. */
  const movePartsTreeSelectionTo = (key: string): void => {
    const separator = key.indexOf(':')
    const kind = key.slice(0, separator)
    const id = key.slice(separator + 1)
    partsRangeAnchorRef.current = key
    if (kind === 'group') {
      selectGroupOnly(id)
    } else {
      selectOnly(id)
    }
    focusPartsTreeRow(key)
  }

  const handlePartsTreeKeyDown = (
    event: {
      key: string
      shiftKey: boolean
      metaKey: boolean
      ctrlKey: boolean
      preventDefault: () => void
    },
    kind: 'part' | 'group',
    id: string,
  ): void => {
    const currentKey = partsTreeRowKey(kind, id)
    if (
      event.key === ' ' &&
      (event.metaKey || event.ctrlKey) &&
      kind === 'part'
    ) {
      event.preventDefault()
      partsRangeAnchorRef.current = currentKey
      toggleSelected(id)
      return
    }
    const action = resolvePartsTreeKey(
      partsVisibleRowsRef.current,
      currentKey,
      event.key,
    )
    if (action.type === 'none') return
    event.preventDefault()
    if (action.type === 'expand' || action.type === 'collapse') {
      setCollapsedGroupIds((current) => {
        const next = new Set(current)
        if (action.type === 'expand') {
          next.delete(action.groupId)
        } else {
          next.add(action.groupId)
        }
        return next
      })
      if (action.type === 'expand') {
        // Keep the newly opened branch reachable for the children rows.
        partsRangeAnchorRef.current = currentKey
      }
      return
    }
    if (event.shiftKey) {
      const range = rangeAnchorPartIds(action.key)
      if (range.length > 0) {
        selectPartRange(range)
        focusPartsTreeRow(action.key)
        return
      }
    }
    movePartsTreeSelectionTo(action.key)
  }

  const timelinePoseMode =
    editorMode === 'animate' &&
    activeClip !== null &&
    !setPivotEnabled &&
    animationEditSubmode === 'pose'

  /** Ordered ids of the temporary selection eligible for one shared transform. */
  const sharedMovePartIds = [...new Set(selectedPartIds)]
  const sharedTransformContext =
    editorMode === 'object' &&
    !timelinePoseMode &&
    selectedGroupId === null &&
    (transformTool === 'move' ||
      transformTool === 'rotate' ||
      transformTool === 'resize') &&
    sharedMovePartIds.length >= 2

  const sharedGestureVerb = (tool: TransformTool): string =>
    tool === 'move' ? 'Move' : tool === 'rotate' ? 'Rotate' : 'Resize'
  const sharedGesturePastVerb = (tool: TransformTool): string =>
    tool === 'move' ? 'Moved' : tool === 'rotate' ? 'Rotated' : 'Resized'

  const cancelFastPoseFrame = (gesture: ActiveTransformPoseGesture): void => {
    if (gesture.frameHandle !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(gesture.frameHandle)
    }
    gesture.frameHandle = null
  }

  const cancelFastTransformPoseGesture = (): void => {
    const gesture = fastTransformPoseGestureRef.current
    if (gesture !== null) {
      cancelFastPoseFrame(gesture)
      gesture.pendingTransforms = null
    }
    fastTransformPoseGestureRef.current = null
    setTransformPosePreview(null)
  }

  /**
   * Flush one coalesced absolute sample: the session preview carries the
   * baseline-relative edit for UI readback, while the viewport receives the
   * same sample as explicit baseline + pose overrides so DocumentScene keeps
   * its baseline and applies only pose matrices (no structural sync).
   */
  const applyFastPosePreviewSample = (
    gesture: ActiveTransformPoseGesture,
  ): void => {
    const transforms = gesture.pendingTransforms
    if (transforms === null) {
      return
    }
    gesture.pendingTransforms = null
    if (fastTransformPoseGestureRef.current !== gesture || !session.isEditing) {
      return
    }
    try {
      session.preview(setNodeLocalTransformsEdit(transforms))
    } catch (error) {
      if (gesture.kind === 'multi') {
        multiMoveGestureRef.current = null
      }
      cancelFastTransformPoseGesture()
      if (session.isEditing) {
        session.cancel()
      }
      setStatus(
        error instanceof Error
          ? error.message
          : 'Transform rejected · nothing changed',
      )
      return
    }
    setTransformPosePreview(
      createTransformPosePreview(gesture.baseline, transforms),
    )
  }

  const scheduleFastPosePreviewFlush = (
    gesture: ActiveTransformPoseGesture,
  ): void => {
    if (gesture.frameHandle !== null) {
      return
    }
    if (
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      applyFastPosePreviewSample(gesture)
      return
    }
    gesture.frameHandle = window.requestAnimationFrame(() => {
      gesture.frameHandle = null
      if (fastTransformPoseGestureRef.current !== gesture) {
        return
      }
      applyFastPosePreviewSample(gesture)
    })
  }

  const queueFastTransformPoseSample = (
    gesture: ActiveTransformPoseGesture,
    transforms: ReadonlyMap<string, NodeLocalTransform>,
  ): void => {
    gesture.pendingTransforms = new Map(transforms)
    scheduleFastPosePreviewFlush(gesture)
  }

  const startFastTransformPoseGesture = (
    kind: 'single' | 'multi',
    nodeIds: readonly string[],
  ): void => {
    const prior = fastTransformPoseGestureRef.current
    if (prior !== null) {
      cancelFastPoseFrame(prior)
    }
    fastTransformPoseGestureRef.current = null
    setTransformPosePreview(null)

    const baseline = session.committedDocument
    const eligible = canUseTransformPosePreview({
      baseline,
      nodeIds,
      viewState: partViewState,
      editorMode,
      timelinePoseMode,
      pivotMode: setPivotEnabled,
      // F2 event-time read: the gesture starts against the live snapshot.
      animationActive: animationWorkspace.getSnapshot().active,
      animationPlaying: animationWorkspace.getSnapshot().playing,
      animationPoseCount: animationWorkspace.getSnapshot().poseOverrides.size,
    })
    if (!eligible) {
      return
    }
    fastTransformPoseGestureRef.current = {
      baseline,
      revision: session.revision,
      generation: projectLifecycle.generation,
      nodeIds: [...nodeIds],
      tool: transformTool,
      kind,
      selectionGroupId: selectedGroupId,
      selectionPartIds: [...selectedPartIds],
      primaryPartId,
      pendingTransforms: null,
      frameHandle: null,
    }
  }

  const handleTransformStart = (): void => {
    if (editorMode === 'animate') {
      const decision = evaluateAnimationPolicy(
        'transform',
        animationEditTargetForNode(selectedNodeId),
      )
      if (!decision.allowed) {
        setStatus(decision.reason)
        return
      }
    }
    if (timelinePoseMode) {
      animationWorkspace.pause()
      // Capture before clearing staging: the starting pose is the effective
      // pose the gizmo drags from, including any earlier staged preview.
      const gesture = animationWorkspace.beginAutoKeyGesture(selectedNodeId)
      autoKeyGestureRef.current =
        gesture === null ? null : { gesture, tool: animateTool }
      animationWorkspace.clearStaging()
      setStatus(
        gesture?.autoKey === true
          ? 'Auto Key armed · drag to pose · release writes one key'
          : 'Staging pose in memory · release, then Add Keyframe to save',
      )
      return
    }

    if (session.isEditing) {
      return
    }
    if (sharedTransformContext) {
      const rigBlockedPartId = sharedMovePartIds.find(
        (partId) => rigTargetLocked(partId) || rigTargetHidden(partId),
      )
      if (rigBlockedPartId !== undefined) {
        setStatus(
          rigTargetLocked(rigBlockedPartId)
            ? 'Locked branch · unlock it before moving'
            : 'Hidden target · show it before moving',
        )
        return
      }
      const blockReason = multiPartTransformBlockReason(
        document,
        sharedMovePartIds,
        partViewState,
      )
      if (blockReason !== null) {
        setStatus(blockReason)
        return
      }
      const skinReason = skinNodeBlockReason(document, sharedMovePartIds, 'rest-move')
      if (skinReason !== null) {
        setStatus(skinReason)
        return
      }
      session.begin(
        transformTool === 'rotate'
          ? 'Rotate parts'
          : transformTool === 'resize'
            ? 'Resize parts'
            : 'Move parts',
      )
      startFastTransformPoseGesture('multi', sharedMovePartIds)
      multiMoveGestureRef.current = {
        partIds: [...sharedMovePartIds],
        tool: transformTool,
      }
      setStatus(
        transformTool === 'move'
          ? `Moving ${sharedMovePartIds.length} parts together · release to keep · Esc to cancel`
          : transformTool === 'rotate'
            ? `Rotating ${sharedMovePartIds.length} parts about their shared centre · release to keep · Esc to cancel`
            : `Resizing ${sharedMovePartIds.length} parts about their shared centre · release to keep · Esc to cancel`,
      )
      return
    }
    if (!selectedNodeTransformable) {
      setStatus(
        selectedNodeBlockReason ??
          'Select an editable part to transform',
      )
      return
    }
    if (selectedNodeId !== null) {
      const skinReason = skinNodeBlockReason(document, [selectedNodeId], 'rest-move')
      if (skinReason !== null) {
        setStatus(skinReason)
        return
      }
    }
    session.begin(
      transformTool === 'rotate'
        ? 'Rotate part'
        : transformTool === 'resize'
          ? 'Resize part'
          : 'Move part',
    )
    startFastTransformPoseGesture(
      'single',
      selectedNodeId === null ? [] : [selectedNodeId],
    )
    setStatus('Transform in progress')
  }

  const handleTransformPreview = (
    nodeId: string,
    transform: NodeLocalTransform,
  ): void => {
    if (editorMode === 'animate' && !timelinePoseMode) {
      return
    }
    if (timelinePoseMode) {
      if (
        !canTransformNode(document, nodeId, partViewState) ||
        rigTargetLocked(nodeId) ||
        rigTargetHidden(nodeId)
      ) {
        return
      }
      animationWorkspace.stageTransform(nodeId, transform)
      return
    }
    if (!session.isEditing) {
      return
    }
    if (multiMoveGestureRef.current !== null) {
      return
    }
    if (
      !canTransformNode(session.document, nodeId, partViewState) ||
      rigTargetLocked(nodeId) ||
      rigTargetHidden(nodeId)
    ) {
      return
    }
    const fastGesture = fastTransformPoseGestureRef.current
    if (fastGesture !== null) {
      if (
        fastGesture.kind !== 'single' ||
        fastGesture.nodeIds.length !== 1 ||
        fastGesture.nodeIds[0] !== nodeId
      ) {
        cancelFastTransformPoseGesture()
        if (session.isEditing) {
          session.cancel()
        }
        setStatus('Transform cancelled · selection restored')
        return
      }
      queueFastTransformPoseSample(
        fastGesture,
        new Map([[nodeId, transform]]),
      )
      return
    }
    session.preview((current) =>
      setNodeLocalTransform(current, nodeId, transform),
    )
  }

  /**
   * Preview one shared-move map. The map must name exactly the gesture's
   * ordered members, each still editable; anything else cancels the whole
   * gesture rather than committing a subset.
   */
  const handleTransformMultiPreview = (
    transforms: ReadonlyMap<string, NodeLocalTransform>,
  ): void => {
    if (editorMode === 'animate' || timelinePoseMode) {
      return
    }
    const gesture = multiMoveGestureRef.current
    if (gesture === null || !session.isEditing) {
      return
    }
    const fastGesture = fastTransformPoseGestureRef.current
    const idsMatch =
      transforms.size === gesture.partIds.length &&
      gesture.partIds.every(
        (partId) =>
          transforms.has(partId) &&
          canTransformNode(session.document, partId, partViewState) &&
          !rigTargetLocked(partId) &&
          !rigTargetHidden(partId),
      )
    if (!idsMatch) {
      const verb = sharedGestureVerb(gesture.tool)
      multiMoveGestureRef.current = null
      cancelFastTransformPoseGesture()
      session.cancel()
      setStatus(`${verb} cancelled · selection changed`)
      return
    }
    try {
      if (fastGesture !== null) {
        if (
          fastGesture.kind !== 'multi' ||
          fastGesture.nodeIds.length !== gesture.partIds.length ||
          !gesture.partIds.every(
            (partId, index) => fastGesture.nodeIds[index] === partId,
          )
        ) {
          cancelFastTransformPoseGesture()
          multiMoveGestureRef.current = null
          if (session.isEditing) {
            session.cancel()
          }
          setStatus('Transform cancelled · selection restored')
          return
        }
        queueFastTransformPoseSample(fastGesture, transforms)
        return
      }
      session.preview(setNodeLocalTransformsEdit(transforms))
    } catch (error) {
      const verb = sharedGestureVerb(gesture.tool)
      multiMoveGestureRef.current = null
      cancelFastTransformPoseGesture()
      if (session.isEditing) {
        session.cancel()
      }
      setStatus(
        error instanceof Error
          ? error.message
          : `${verb} rejected · nothing changed`,
      )
    }
  }

  const handleTransformCancel = (reason?: string): void => {
    cancelFastTransformPoseGesture()
    if (animationWorkspace.cancelAutoKeyGesture()) {
      autoKeyGestureRef.current = null
      setStatus(reason ?? 'Transform cancelled · staged pose discarded')
      return
    }
    const gesture = multiMoveGestureRef.current
    if (gesture === null) {
      if (session.isEditing) {
        session.cancel()
        setStatus(reason ?? 'Transform cancelled · selection restored')
      }
      return
    }
    multiMoveGestureRef.current = null
    if (!session.isEditing) {
      return
    }
    session.cancel()
    setStatus(
      reason ?? `${sharedGestureVerb(gesture.tool)} cancelled · selection restored`,
    )
  }

  const handleTransformBlocked = (reason: string): void => {
    setStatus(reason)
  }

  const handleTransformEnd = (): void => {
    if (timelinePoseMode) {
      const captured = autoKeyGestureRef.current
      autoKeyGestureRef.current = null
      if (captured === null) {
        setStatus('Pose staged · Add Keyframe saves one edit · scrubbing discards it')
        return
      }
      const outcome = animationWorkspace.endAutoKeyGesture(captured.gesture.id)
      if (outcome.status === 'commit') {
        // Recheck the live editor context the workspace cannot see (tool,
        // selection, lock, pivot mode, session revision) before writing.
        // The workspace has already consumed the gesture and its staging,
        // so a superseded release here still commits zero changes.
        const liveAnimation = animationWorkspace.getSnapshot()
        const contextApplies =
          editorMode === 'animate' &&
          animationEditModeRef.current.submode === 'pose' &&
          !setPivotEnabled &&
          liveAnimation.autoKey &&
          selectedNodeId === outcome.nodeId &&
          animateTool === captured.tool &&
          selectedNodeTransformable &&
          !liveAnimation.playing &&
          Math.round(liveAnimation.frame) === outcome.frame &&
          activeClip?.id === outcome.clipId &&
          session.revision === captured.gesture.revision
        if (!contextApplies) {
          setStatus('Auto Key gesture superseded · no key written')
          return
        }
        applyAction(() => {
          const applied = session.apply(
            setKeyEdit(outcome.clipId, outcome.nodeId, {
              frame: outcome.frame,
              position: { ...outcome.pose.position },
              rotation: { ...outcome.pose.rotation },
              ...(outcome.pose.scale === undefined
                ? {}
                : { scale: { ...outcome.pose.scale } }),
            }),
          )
          setStatus(
            applied
              ? `Auto Key set key for ${selectedNode?.name ?? 'target'} at frame ${outcome.frame} · Cmd/Ctrl+Z to undo`
              : 'Auto Key pose unchanged · no key written',
          )
        }, 'Set keyframe')
        return
      }
      if (outcome.status === 'unchanged') {
        setStatus('Pose unchanged · no key written')
      } else if (outcome.status === 'stale') {
        setStatus('Auto Key gesture superseded · no key written')
      } else {
        setStatus('Pose staged · Add Keyframe saves one edit · scrubbing discards it')
      }
      return
    }
    const sharedGesture = multiMoveGestureRef.current
    multiMoveGestureRef.current = null
    const fastGesture = fastTransformPoseGestureRef.current
    if (fastGesture !== null) {
      cancelFastPoseFrame(fastGesture)
      const pendingTransforms = fastGesture.pendingTransforms
      fastGesture.pendingTransforms = null
      fastTransformPoseGestureRef.current = null
      setTransformPosePreview(null)
      if (!session.isEditing) {
        return
      }
      if (pendingTransforms !== null) {
        try {
          session.preview(setNodeLocalTransformsEdit(pendingTransforms))
        } catch (error) {
          if (session.isEditing) {
            session.cancel()
          }
          setStatus(
            error instanceof Error
              ? error.message
              : 'Transform rejected · nothing changed',
          )
          return
        }
      }
    } else if (!session.isEditing) {
      return
    }
    const recorded = session.commit()
    setStatus(
      recorded
        ? sharedGesture !== null
          ? `${sharedGesturePastVerb(sharedGesture.tool)} ${sharedGesture.partIds.length} parts · Cmd/Ctrl+Z to undo`
          : 'Transform committed · Cmd/Ctrl+Z to undo'
        : 'Transform unchanged',
    )
  }

  // A selection, tool, mode or lock change mid-drag discards the shared
  // preview instead of committing it under changed membership.
  useEffect(() => {
    const gesture = multiMoveGestureRef.current
    if (gesture === null) {
      return
    }
    const idsMatch =
      gesture.partIds.length === selectedPartIds.length &&
      gesture.partIds.every((partId, index) => selectedPartIds[index] === partId)
    const stillEligible =
      editorMode === 'object' &&
      transformTool === gesture.tool &&
      selectedGroupId === null &&
      idsMatch &&
      gesture.partIds.every(
        (partId) =>
          canTransformNode(document, partId, partViewState) &&
          !rigTargetLocked(partId) &&
          !rigTargetHidden(partId),
      )
    if (stillEligible) {
      return
    }
    multiMoveGestureRef.current = null
    cancelFastTransformPoseGesture()
    if (session.isEditing) {
      session.cancel()
    }
    setStatus(`${sharedGestureVerb(gesture.tool)} cancelled · selection restored`)
  }, [
    document,
    editorMode,
    selectedGroupId,
    selectedPartIds,
    session,
    partViewState,
    rigTargetHidden,
    rigTargetLocked,
    transformTool,
  ])

  // A7 fast transform gestures follow the same discard rule as the shared
  // structural gesture: selection or membership changes, lock/hidden state,
  // tool/mode switches, animation activation, baseline replacement or a
  // revision change abandon the pose preview and restore the baseline.
  useEffect(() => {
    const gesture = fastTransformPoseGestureRef.current
    if (gesture === null) {
      return
    }
    const selectionMatches =
      gesture.selectionGroupId === selectedGroupId &&
      gesture.primaryPartId === primaryPartId &&
      gesture.selectionPartIds.length === selectedPartIds.length &&
      gesture.selectionPartIds.every(
        (partId, index) => selectedPartIds[index] === partId,
      )
    const liveAnimation = animationWorkspace.getSnapshot()
    const stillEligible =
      editorMode === 'object' &&
      !timelinePoseMode &&
      transformTool === gesture.tool &&
      projectLifecycle.generation === gesture.generation &&
      session.revision === gesture.revision &&
      session.committedDocument === gesture.baseline &&
      selectionMatches &&
      !liveAnimation.active &&
      !liveAnimation.playing &&
      liveAnimation.poseOverrides.size === 0 &&
      gesture.nodeIds.every(
        (nodeId) =>
          canTransformNode(gesture.baseline, nodeId, partViewState) &&
          !rigTargetLocked(nodeId) &&
          !rigTargetHidden(nodeId),
      )
    if (stillEligible) {
      return
    }
    cancelFastTransformPoseGesture()
    if (gesture.kind === 'multi') {
      multiMoveGestureRef.current = null
      if (session.isEditing) {
        session.cancel()
      }
      setStatus(
        `${sharedGestureVerb(gesture.tool)} cancelled · selection restored`,
      )
    } else {
      if (session.isEditing) {
        session.cancel()
      }
      setStatus('Transform cancelled · selection restored')
    }
  }, [
    animation.active,
    animation.playing,
    animation.poseOverrides,
    document,
    editorMode,
    partViewState,
    primaryPartId,
    projectLifecycle.generation,
    rigTargetHidden,
    rigTargetLocked,
    selectedGroupId,
    selectedPartIds,
    session,
    timelinePoseMode,
    transformTool,
  ])

  // Safety net: a pose preview never outlives its gesture (for example a
  // commit/cancel path outside the transform handlers).
  useEffect(() => {
    if (
      fastTransformPoseGestureRef.current === null &&
      transformPosePreview !== null
    ) {
      setTransformPosePreview(null)
    }
  }, [transformPosePreview])

  useEffect(
    () => () => {
      const gesture = fastTransformPoseGestureRef.current
      if (gesture !== null) {
        cancelFastPoseFrame(gesture)
      }
      fastTransformPoseGestureRef.current = null
    },
    [],
  )

  // Animate Auto Key gestures freeze their clip, frame, target, tool and
  // revision at drag start. A selection, tool, lock, pivot-mode, frame,
  // clip or document change mid-drag supersedes the capture: its release
  // writes nothing and the preview returns to the sampled pose. Workspace
  // owned changes (scrub, clip switch, playback, revision) invalidate
  // there directly; this effect covers the editor context it cannot see.
  useEffect(() => {
    const captured = autoKeyGestureRef.current
    if (captured === null) {
      return
    }
    const gesture = captured.gesture
    const liveAnimation = animationWorkspace.getSnapshot()
    const stillApplies =
      editorMode === 'animate' &&
      animationEditSubmode === 'pose' &&
      !setPivotEnabled &&
      selectedNodeId === gesture.nodeId &&
      animateTool === captured.tool &&
      selectedNodeTransformable &&
      !liveAnimation.playing &&
      activeClip?.id === gesture.clipId &&
      Math.round(liveAnimation.frame) === gesture.frame &&
      session.revision === gesture.revision
    if (stillApplies) {
      return
    }
    autoKeyGestureRef.current = null
    animationWorkspace.invalidateAutoKeyGesture()
    setStatus('Auto Key gesture superseded · no key written')
  }, [
    activeClip,
    animateTool,
    animation.frame,
    animation.playing,
    animationWorkspace,
    animationEditSubmode,
    document,
    editorMode,
    selectedNodeId,
    selectedNodeTransformable,
    session,
    setPivotEnabled,
  ])

  const handlePivotStart = (): void => {
    if (editorMode === 'animate' || setPivotEnabled) {
      const decision = evaluateAnimationPolicy(
        'rig-move-pivot',
        animationEditTargetForNode(selectedNodeId),
      )
      if (!decision.allowed) {
        setStatus(decision.reason)
        return
      }
    }
    if (session.isEditing) {
      return
    }
    if (selectedNodeId === null || !selectedNodeTransformable) {
      setStatus(
        selectedNodeBlockReason ??
          (selectedGroupId !== null
            ? 'Group contains a locked part · unlock it before moving the pivot'
            : 'Select an editable part or group'),
      )
      return
    }
    const pivotSkinReason = skinNodeBlockReason(document, [selectedNodeId], 'rest-move')
    if (pivotSkinReason !== null) {
      setStatus(pivotSkinReason)
      return
    }
    session.begin('Move pivot')
    setStatus('Moving pivot · resting placement preserved · release to keep it')
  }

  const handlePivotPreview = (nodeId: string, pivot: Vec3): void => {
    if (!session.isEditing) {
      return
    }
    // Re-run the shared lock policy against the live document: a part
    // locked after the gesture started discards the preview instead
    // of committing a pivot move under the lock.
    if (rigTargetLocked(nodeId) || rigTargetHidden(nodeId)) {
      session.cancel()
      setStatus(
        rigTargetLocked(nodeId)
          ? 'Locked branch · unlock it to move the pivot'
          : 'Hidden target · show it to move the pivot',
      )
      return
    }
    const block = nodeLockedBlock(session.document, nodeId, partViewState)
    if (block !== null) {
      session.cancel()
      setStatus(`${block.message} · unlock it to move the pivot`)
      return
    }
    try {
      session.preview(setNodePivotEdit(nodeId, pivot))
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Pivot move rejected')
    }
  }

  const handlePivotEnd = (): void => {
    if (!session.isEditing) {
      return
    }
    try {
      const recorded = session.commit()
      setStatus(
        recorded
          ? 'Pivot moved · resting placement kept · Cmd/Ctrl+Z to undo'
          : 'Pivot unchanged',
      )
    } catch (error) {
      if (session.isEditing) {
        session.cancel()
      }
      setStatus(error instanceof Error ? error.message : 'Pivot move rejected')
    }
  }

  const handleAddPivot = (): void => {
    const decision = evaluateAnimationPolicy(
      'rig-add-pivot',
      animationEditTargetForNode(selectedNodeId),
    )
    if (!decision.allowed) {
      setStatus(decision.reason)
      return
    }
    applyAction(() => {
      const name = nextGroupName(document.groups)
      const groupId = createNodeId('group')
      const applied = session.apply((current) => ({
        ...current,
        groups: [
          ...current.groups,
          createGroup({ id: groupId, name }),
        ],
      }))
      if (applied) {
        setSelectedGroupId(groupId)
        setSelectedPartIds([])
        setSelectedFaceIds([])
        setSelectedCornerIds([])
        setStatus(
          `Added empty pivot ${name} · attach parts or another pivot from Parts`,
        )
      }
    }, 'Add pivot')
  }

  const toggleSetPivot = (): void => {
    const decision = evaluateAnimationPolicy(
      'rig-set-pivot',
      animationEditTargetForNode(selectedNodeId),
    )
    if (!decision.allowed) {
      setStatus(decision.reason)
      return
    }
    if (setPivotEnabled) {
      setSetPivotEnabled(false)
      setStatus('Set Pivot off · rig marker stays visible')
      return
    }
    if (selectedNodeId === null) {
      setStatus('Select a part or pivot group to set its pivot')
      return
    }
    if (nodeHasAuthoredKeys(document, selectedNodeId)) {
      setStatus(
        'Cannot move this pivot while it has animation keys · remove the keys first',
      )
      return
    }
    if (!selectedNodeTransformable) {
      setStatus(
        selectedGroupId !== null
          ? 'Group contains a locked part · unlock it before setting the pivot'
          : primaryPartBlockReason ?? 'Selected part cannot be edited',
      )
      return
    }
    animationWorkspace.pause()
    animationWorkspace.clearStaging()
    setAttachPending(false)
    setSetPivotEnabled(true)
    setStatus('Set Pivot on · drag the amber handle to place the hinge')
  }

  const handleBeginAttach = (): void => {
    const decision = evaluateAnimationPolicy(
      'rig-begin-attach',
      animationEditTargetForNode(selectedNodeId),
    )
    if (!decision.allowed) {
      setStatus(decision.reason)
      return
    }
    if (selectedNodeId === null) {
      setStatus('Select a part or pivot group to attach')
      return
    }
    setSetPivotEnabled(false)
    setAttachPending(true)
    setStatus(
      `Attach ${selectedNode?.name ?? 'node'} · click a group row in Parts as the parent`,
    )
  }

  const handleCancelAttach = (): void => {
    setAttachPending(false)
    setStatus('Attach cancelled')
  }

  const handleDetach = (): void => {
    if (selectedNodeId === null) {
      setStatus('Select a part or pivot group to detach')
      return
    }
    const decision = evaluateAnimationPolicy(
      'rig-detach',
      animationEditTargetForNode(selectedNodeId),
    )
    if (!decision.allowed) {
      setStatus(decision.reason)
      return
    }
    applyAction(() => {
      const applied = session.apply(
        detachNodeEdit(selectedNodeId, {
          preserveMotion: preserveMotionOnReparent,
        }),
      )
      setStatus(
        applied
          ? `Detached ${selectedNode?.name ?? 'node'} to the scene root · Cmd/Ctrl+Z to undo`
          : 'Already at the scene root',
      )
    }, 'Detach node')
  }

  const handleCreateSharedRig = (): void => {
    const root = document.groups.find((group) => group.id === selectedNodeId)
    const decision = evaluateAnimationPolicy(
      'rig-create-shared-rig',
      animationEditTargetForNode(selectedNodeId),
    )
    if (!decision.allowed) {
      setStatus(decision.reason)
      return
    }
    if (root === undefined || root.parentGroupId !== null) {
      setStatus('Select a top-level pivot group to create a shared rig')
      return
    }
    const namespace =
      sharedRigNamespace.trim() || sharedRigBindingNameForLabel(root.name)
    if (!isValidSharedRigName(namespace)) {
      setStatus(
        `Invalid shared rig namespace "${namespace}" · use lowercase letters, digits and underscores, starting with a letter`,
      )
      return
    }
    applyAction(() => {
      const next = captureSharedRig(document, root.id, namespace)
      const applied = session.apply(captureSharedRigEdit(root.id, namespace))
      if (applied) {
        setSharedRigNamespace('')
      }
      setStatus(
        applied
          ? `Shared rig "${namespace}" created · bindings: ${next.sharedRig?.controls.map((control) => control.bindingName).join(', ') ?? ''} · Cmd/Ctrl+Z to undo`
          : 'Shared rig unchanged · the selected layout is already declared',
      )
    }, 'Create shared rig')
  }

  const handleReviseSharedRig = (): void => {
    const rig = document.sharedRig
    const decision = evaluateAnimationPolicy(
      'rig-revise-shared-rig',
      animationEditTargetForNode(selectedNodeId),
    )
    if (!decision.allowed) {
      setStatus(decision.reason)
      return
    }
    if (rig === undefined) {
      return
    }
    const namespace = sharedRigNamespace.trim()
    if (namespace === '') {
      setStatus(
        `Enter a distinct namespace to revise "${rig.exportNamespace}"`,
      )
      return
    }
    if (!isValidSharedRigName(namespace)) {
      setStatus(
        `Invalid shared rig namespace "${namespace}" · use lowercase letters, digits and underscores, starting with a letter`,
      )
      return
    }
    applyAction(() => {
      const next = captureSharedRig(document, rig.rootGroupId, namespace, {
        replace: true,
      })
      const applied = session.apply(
        captureSharedRigEdit(rig.rootGroupId, namespace, { replace: true }),
      )
      if (applied) {
        setSharedRigNamespace('')
      }
      setStatus(
        applied
          ? `Shared rig revised as "${namespace}" · bindings: ${next.sharedRig?.controls.map((control) => control.bindingName).join(', ') ?? ''} · Cmd/Ctrl+Z to undo`
          : 'Shared rig unchanged · the live layout already matches the declaration',
      )
    }, 'Revise shared rig')
  }

  const handleClearSharedRig = (): void => {
    const decision = evaluateAnimationPolicy(
      'rig-clear-shared-rig',
      animationEditTargetForNode(selectedNodeId),
    )
    if (!decision.allowed) {
      setStatus(decision.reason)
      return
    }
    applyAction(() => {
      const applied = session.apply(clearSharedRigEdit())
      setStatus(
        applied
          ? 'Shared rig removed · pivot groups and clips are kept · Cmd/Ctrl+Z to undo'
          : 'No shared rig declared',
      )
    }, 'Remove shared rig')
  }

  const handleCaptureReusablePose = (name: string, subset: string): void => {
    const blockReason = animationActionBlockReason('pose-capture')
    if (blockReason !== null) {
      setStatus(blockReason)
      return
    }
    try {
      const local = new Map<string, { position: Vec3; rotation: Quaternion; scale: Vec3 }>()
      for (const control of document.sharedRig?.controls ?? []) {
        const group = document.groups.find((candidate) => candidate.id === control.groupId)
        if (group === undefined) continue
        const pose = animationWorkspace.getSnapshot().poseOverrides.get(group.id)
        local.set(group.id, pose === undefined
          ? { position: group.position, rotation: group.rotation, scale: group.scale }
          : { position: pose.position, rotation: pose.rotation, scale: pose.scale ?? group.scale })
      }
      const id = `pose-${Date.now().toString(36)}`
      const bindings = new Set(subset.split(',').map((binding) => binding.trim()).filter(Boolean))
      for (const binding of bindings) {
        if (!document.sharedRig?.controls.some((control) => control.bindingName === binding)) {
          throw new Error(`Unknown rig binding "${binding}"`)
        }
      }
      const changed = session.apply(
        (current) => capturePose(current, name, local, id, bindings.size ? bindings : undefined),
        'Capture saved pose',
      )
      setStatus(changed ? `Captured pose "${name.trim() || 'Pose'}"` : 'Pose already captured')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not capture pose')
    }
  }

  const resolveReusablePose = (id: string) => savedPoses(document).find((pose) => pose.id === id)
  // Preview stores the SOURCE pose plus mirror intent/pairs — never the
  // subset-truncated preview plan — so Apply re-plans with the current
  // (possibly widened) subset instead of silently dropping new bindings.
  const reusablePosePreviewRef = useRef<{
    sourceId: string
    sourcePose: ReturnType<typeof savedPoses>[number]
    mirror: boolean
    counterpartPairs?: readonly (readonly [string, string])[]
  } | null>(null)
  const poseTrialStagedNodeIdsRef = useRef<readonly string[]>([])
  useEffect(() => {
    reusablePosePreviewRef.current = null
    poseTrialStagedNodeIdsRef.current = []
  }, [projectLifecycle.generation, activeClip?.id, session.revision, animation.frame, editorMode])
  // Fuller lock resolution for the planner: per candidate node, the existing
  // edit-policy target folds rig-tree branch locks (ancestor-resolved),
  // mesh-mask locks and part-view locks/hidden into one verdict. Blocked
  // nodes are skipped per binding by the planner.
  const poseTrialBlockedNodeIds = (
    pose: ReturnType<typeof savedPoses>[number],
    subsetBindings?: readonly string[],
  ): ReadonlySet<string> => {
    const subset = subsetBindings === undefined ? null : new Set(subsetBindings)
    const blocked = new Set<string>()
    for (const control of document.sharedRig?.controls ?? []) {
      if (subset !== null && !subset.has(control.bindingName)) continue
      if (!pose.poses.some((entry) => entry.binding === control.bindingName)) continue
      const target = animationEditTargetForNode(control.groupId)
      if (target.locked === true || target.hidden === true) blocked.add(control.groupId)
    }
    return blocked
  }
  const poseTrialSkippedSummary = (plan: PoseTrialPlan): string =>
    plan.skipped.length === 0
      ? ''
      : ` · Skipped: ${plan.skipped.map((s) => `${s.binding} (${s.reason})`).join('; ')}`
  const stagePoseTrialPlan = (
    plan: PoseTrialPlan,
    intent: 'pose-preview' | 'pose-mirror-preview',
  ): boolean => {
    if (!activeClip) throw new Error('Select an animation clip before previewing a pose')
    // No selected-node veto here: the per-node rigEditBlockReason below
    // checks every planned node, so a locked SELECTED node does not block a
    // subset that excludes it (the planner already skipped blocked nodes).
    if (plan.rejectedReason !== null) {
      setStatus(plan.rejectedReason)
      return false
    }
    if (plan.updates.size === 0) {
      setStatus(`Nothing to preview${poseTrialSkippedSummary(plan)}`)
      return false
    }
    const blockReason = rigEditBlockReason(intent, [...plan.updates.keys()])
    if (blockReason !== null) {
      setStatus(blockReason)
      return false
    }
    // Replace only prior TRIAL-preview staging (scoped by recorded node
    // ids); manual drag staging on other nodes is left untouched.
    if (poseTrialStagedNodeIdsRef.current.length > 0) {
      animationWorkspace.clearStagedNodeIds(poseTrialStagedNodeIdsRef.current)
      poseTrialStagedNodeIdsRef.current = []
    }
    for (const [groupId, item] of plan.updates) {
      animationWorkspace.stagePose(groupId, item)
    }
    poseTrialStagedNodeIdsRef.current = [...plan.updates.keys()]
    setStatus(`Previewing pose "${plan.effectivePose.name}" at frame ${animationWorkspace.getSnapshot().frame}${poseTrialSkippedSummary(plan)}`)
    return true
  }
  const handlePreviewReusablePose = (id: string, subsetBindings?: readonly string[]): void => {
    const pose = resolveReusablePose(id)
    if (pose === undefined) return
    try {
      const plan = planPoseTrial(document, pose, {
        subsetBindings,
        lockedNodeIds: poseTrialBlockedNodeIds(pose, subsetBindings),
      })
      if (stagePoseTrialPlan(plan, 'pose-preview')) {
        reusablePosePreviewRef.current = { sourceId: id, sourcePose: pose, mirror: false }
      } else {
        reusablePosePreviewRef.current = null
      }
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not preview pose') }
  }
  const handleApplyReusablePose = (id: string, subsetBindings?: readonly string[]): void => {
    const preview = reusablePosePreviewRef.current?.sourceId === id
      ? reusablePosePreviewRef.current
      : null
    const pose = preview?.sourcePose ?? resolveReusablePose(id)
    if (pose === undefined) return
    if (activeClip === null) {
      setStatus('Select an animation clip before applying a pose at the playhead')
      return
    }
    try {
      // Re-plan from the SOURCE pose with the CURRENT subset and preview
      // intent, so widening the subset after Preview applies the widened
      // set. No selected-node veto: per-node checks below cover planned nodes.
      const plan = planPoseTrial(document, pose, {
        subsetBindings,
        mirror: preview?.mirror ?? false,
        counterpartPairs: preview?.counterpartPairs,
        lockedNodeIds: poseTrialBlockedNodeIds(pose, subsetBindings),
      })
      if (plan.rejectedReason !== null) {
        setStatus(plan.rejectedReason)
        return
      }
      if (plan.updates.size === 0) {
        setStatus(`Nothing to apply${poseTrialSkippedSummary(plan)}`)
        return
      }
      const blockReason = rigEditBlockReason('pose-apply', [...plan.updates.keys()])
      if (blockReason !== null) {
        setStatus(blockReason)
        return
      }
      const appliedFrame = Math.round(animationWorkspace.getSnapshot().frame)
      // One session.apply = one undo step for the whole subset.
      const changed = session.apply(poseTrialKeyEdit(activeClip.id, appliedFrame, plan), 'Apply saved pose')
      animationWorkspace.clearStaging()
      reusablePosePreviewRef.current = null
      poseTrialStagedNodeIdsRef.current = []
      setStatus(changed ? `Applied pose "${pose.name}"${preview?.mirror === true ? ' (mirrored)' : ''} at frame ${appliedFrame} · Cmd/Ctrl+Z to undo${poseTrialSkippedSummary(plan)}` : 'Pose already applied')
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not apply pose') }
  }
  const handleMirrorReusablePose = (id: string, mappingText: string, subsetBindings?: readonly string[]): void => {
    const pose = resolveReusablePose(id)
    if (pose === undefined) return
    try {
      const pairs: Array<readonly [string, string]> = []
      for (const pair of mappingText.split(',').map((value) => value.trim()).filter(Boolean)) {
        const [left, right, ...extra] = pair.split(':').map((value) => value.trim())
        if (!left || !right || extra.length > 0) throw new Error('Mirror pairs must use binding:left_binding entries.')
        pairs.push([left, right])
      }
      const plan = planPoseTrial(document, pose, {
        mirror: true,
        subsetBindings,
        counterpartPairs: pairs.length > 0 ? pairs : undefined,
        lockedNodeIds: poseTrialBlockedNodeIds(pose, subsetBindings),
      })
      if (plan.effectivePose.poses.length === 0 && plan.rejectedReason === null) {
        setStatus(`Add at least one complete counterpart pair before mirroring.${poseTrialSkippedSummary(plan)}`)
        return
      }
      if (stagePoseTrialPlan(plan, 'pose-mirror-preview')) {
        reusablePosePreviewRef.current = {
          sourceId: id,
          sourcePose: pose,
          mirror: true,
          counterpartPairs: pairs.length > 0 ? pairs : undefined,
        }
      } else {
        reusablePosePreviewRef.current = null
      }
    } catch (error) { setStatus(error instanceof Error ? error.message : 'Could not mirror pose') }
  }
  const handleRemoveReusablePose = (id: string): void => {
    const blockReason = animationActionBlockReason('pose-remove')
    if (blockReason !== null) {
      setStatus(blockReason)
      return
    }
    applyAction(() => {
      const applied = session.apply((current) => removeSavedPose(current, id))
      setStatus(
        applied
          ? 'Removed reusable pose · Cmd/Ctrl+Z to undo'
          : 'Reusable pose not found',
      )
    }, 'Remove saved pose')
  }
  const handleDiscardStagedPose = (): void => {
    if (animationWorkspace.getSnapshot().stagedNodeIds.length === 0) {
      setStatus('No staged pose to discard')
      return
    }
    animationWorkspace.cancelAutoKeyGesture()
    animationWorkspace.clearStaging()
    reusablePosePreviewRef.current = null
    poseTrialStagedNodeIdsRef.current = []
    autoKeyGestureRef.current = null
    setBranchResetPlan(null)
    setStatus('Staged pose discarded · no key written')
  }

  const handleStageBranchReset = (): void => {
    const decision = evaluateAnimationPolicy(
      'pose-reset-branch',
      animationEditTargetForNode(selectedNodeId),
    )
    if (!decision.allowed) {
      setStatus(decision.reason)
      return
    }
    if (activeClip === null || selectedNodeId === null) return
    try {
      const frame = Math.max(0, Math.min(activeClip.endFrame, Math.round(animationWorkspace.getSnapshot().frame)))
      const plan = planAnimationBranchReset(document, activeClip.id, selectedNodeId, frame)
      const blockReason = rigTargetEditBlockReason(
        'pose-reset-branch',
        plan.nodeIds,
        animationEditTargetForNode,
        animationPolicyContextBase,
      )
      if (blockReason !== null) {
        setStatus(blockReason)
        return
      }
      animationWorkspace.stagePoses(plan.keys.map(({ nodeId, key }) => ({
        nodeId,
        pose: { position: key.position, rotation: key.rotation, ...(key.scale ? { scale: key.scale } : {}) },
      })))
      setBranchResetPlan({ plan, revision: session.revision })
      const names = plan.nodeIds.map(id => animationNodeName(id))
      setStatus(`Staged reset for ${names.join(', ')} at frame ${frame}`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not reset the selected branch')
    }
  }

  const handleApplyBranchReset = (): void => {
    const staged = branchResetPlan
    if (staged === null) return
    const { plan, revision } = staged
    const live = animationWorkspace.getSnapshot()
    if (!animationBranchResetIsCurrent(plan, {
      revision,
      currentRevision: session.revision,
      selectedNodeId,
      activeClipId: live.activeClipId,
      frame: live.frame,
      stagedNodeIds: live.stagedNodeIds,
    })) {
      setStatus('Reset preview became stale · discard it and stage the branch again')
      return
    }
    const blockReason = rigTargetEditBlockReason(
      'key-set', plan.nodeIds, animationEditTargetForNode, animationPolicyContextBase,
    )
    if (blockReason !== null) {
      setStatus(blockReason)
      return
    }
    const applied = session.apply(
      (current) =>
        plan.keys.reduce(
          (next, { nodeId, key }) => setKeyEdit(plan.clipId, nodeId, key)(next),
          current,
        ),
      'Reset pose branch',
    )
    animationWorkspace.clearStaging()
    setBranchResetPlan(null)
    setStatus(applied
      ? `Reset ${plan.nodeIds.length} controls at frame ${plan.frame} · Cmd/Ctrl+Z to restore the pose`
      : 'Branch already matches its authored rest pose')
  }

  useEffect(() => {
    if (branchResetPlan === null) return
    const live = animationWorkspace.getSnapshot()
    if (!animationBranchResetIsCurrent(branchResetPlan.plan, {
      revision: branchResetPlan.revision,
      currentRevision: session.revision,
      selectedNodeId,
      activeClipId: live.activeClipId,
      frame: live.frame,
      stagedNodeIds: live.stagedNodeIds,
    })) setBranchResetPlan(null)
  }, [animationWorkspace, branchResetPlan, selectedNodeId, session.revision, animation.activeClipId, animation.frame, animation.stagedNodeIds])

  const clearAnimateState = (): void => {
    setSetPivotEnabled(false)
    setAttachPending(false)
  }

  const toggleAnimateMode = (): void => {
    if (editorMode === 'animate') {
      const result = applyWorkspaceAction({ type: 'toggle-animate' })
      if (!result.ok) {
        return
      }
      if (session.isEditing) {
        session.cancel()
      }
      clearAnimateState()
      setStatus('Build mode · rest pose restored')
      return
    }

    const result = applyWorkspaceAction({ type: 'toggle-animate' })
    if (!result.ok) {
      return
    }
    clearAnimateState()
    setAnimateTool(transformTool)
    setSelectedFaceIds([])
    setSelectedCornerIds([])
    setShapePointEditing(false)
    setStatus(
      selectedNodeId === null
        ? 'Animate · select a part or pivot group in Parts'
        : 'Animate · rig, then key the selected part or shared pivot',
    )
  }

  const poseActiveProp = (): void => {
    if (activeProp === null) return
    const result = applyWorkspaceAction({ type: 'toggle-animate' })
    if (!result.ok) return
    clearAnimateState()
    setAnimateTool(transformTool)
    setSelectedGroupId(activeProp)
    setSelectedPartIds([])
    setSelectedFaceIds([])
    setSelectedCornerIds([])
    setShapePointEditing(false)
    setAnimatePane('Rig tree')
    const name = document.groups.find((group) => group.id === activeProp)?.name ?? 'prop'
    setStatus(`Animate · ${name} root selected; choose a control to pose`)
  }

  const handleTransformFieldCommit = (
    field: TransformField,
    value: number,
  ): boolean => {
    if (session.isEditing) {
      setStatus('Finish the current transform before typing values')
      return false
    }

    const nodeId = primaryPartId
    if (nodeId === null) {
      return false
    }
    if (!isPartEditable(nodeId, partViewState)) {
      setStatus(
        editableBlockReason(nodeId, partViewState) ??
          'Selected part cannot be transformed',
      )
      return false
    }
    const fieldSkinReason = skinNodeBlockReason(document, [nodeId], 'rest-move')
    if (fieldSkinReason !== null) {
      setStatus(fieldSkinReason)
      return false
    }

    const previousPart = document.parts.find((part) => part.id === nodeId)
    // Raw (unrounded) actual: delta = typed − actual, matching the source
    // the repeat executor reads. Zero delta below records nothing.
    const previousValue =
      previousPart === undefined
        ? null
        : readRawTransformField(previousPart, field)
    const applied = session.apply(
      (current) => ({
        ...current,
        parts: current.parts.map((part) =>
          part.id === nodeId ? setNodeTransformField(part, field, value) : part,
        ),
      }),
      'Set transform value',
    )

    if (
      applied &&
      previousValue !== null &&
      Number.isFinite(previousValue) &&
      value - previousValue !== 0
    ) {
      setRepeatRecord((record) =>
        recordRepeatAction(
          record,
          {
            kind: 'numeric-move',
            nodeId,
            field,
            delta: value - previousValue,
          },
          projectLifecycle.generation,
        ),
      )
    }

    setStatus(
      applied
        ? `Set ${describeTransformField(field)} · Cmd/Ctrl+Z to undo`
        : 'Transform unchanged',
    )
    return applied
  }

  const handleTransformFieldInvalid = (field: TransformField): void => {
    setStatus(
      `Invalid ${describeTransformField(field)} · enter a finite number, nothing changed`,
    )
  }

  const handleToggleAutoJoinOnPull = (): void => {
    setAutoJoinOnPull((enabled) => {
      const next = !enabled
      setStatus(
        next
          ? 'Auto-Join on Pull on · coplanar new sides merge into their neighbours'
          : 'Auto-Join on Pull off · every pull keeps four new side faces',
      )
      return next
    })
  }

  const clearShapeDragState = (): void => {
    shapeDragBaselineRef.current = null
    shapePullResultRef.current = null
    shapeDragKindRef.current = null
  }

  const handleShapeDragStart = (
    kind: 'corners' | 'pull',
  ): number | undefined => {
    if (session.isEditing) {
      return undefined
    }
    if (!primaryPartEditable) {
      setStatus(primaryPartBlockReason ?? 'Select an editable part to reshape')
      return undefined
    }
    if (kind === 'pull' && primaryPartId !== null) {
      const skinReason = skinNodeBlockReason(document, [primaryPartId], 'pull-face')
      if (skinReason !== null) {
        setStatus(skinReason)
        return undefined
      }
    }
    session.begin(kind === 'pull' ? 'Pull face' : 'Move corners')
    shapeDragBaselineRef.current = session.document
    shapePullResultRef.current = null
    shapeDragKindRef.current = kind
    const gestureId = viewportGesture.begin()
    setStatus(
      kind === 'pull'
        ? 'Pulling the whole face · release to keep it'
        : 'Moving selected corners',
    )
    return gestureId
  }

  const handleCornerDragPreview = (
    axis: ShapeAxis,
    delta: number,
    gestureId?: number,
  ): void => {
    if (
      !viewportGesture.isCurrent(gestureId) ||
      !session.isEditing ||
      primaryPartId === null ||
      !primaryPartEditable ||
      effectiveCornerIds.length === 0
    ) {
      return
    }

    const vector: Vec3 = {
      x: axis === 'x' ? delta : 0,
      y: axis === 'y' ? delta : 0,
      z: axis === 'z' ? delta : 0,
    }

    try {
      if (proportionalEnabled && shapePointEditing) {
        const result = moveVerticesProportionally(
          session.committedDocument, primaryPartId, effectiveCornerIds, vector,
          { radius: Number(proportionalRadius), symmetry: proportionalSymmetry },
        )
        session.preview(() => result.document)
        const missing = result.unmatchedSymmetryVertexIds.length
        setStatus(missing ? `Proportional move · ${missing} unmatched vertices` : 'Proportional move · release to keep')
      } else {
        session.preview(translateVerticesEdit(primaryPartId, effectiveCornerIds, vector))
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Corner move failed')
    }
  }

  const handlePullPreview = (
    distance: number,
    gestureId?: number,
  ): void => {
    if (
      !viewportGesture.isCurrent(gestureId) ||
      !session.isEditing ||
      primaryPartId === null ||
      !primaryPartEditable ||
      effectiveFaceId === null ||
      shapeDragBaselineRef.current === null
    ) {
      return
    }

    if (distance <= 0) {
      shapePullResultRef.current = null
      session.preview(() => shapeDragBaselineRef.current!)
      setStatus('Pull back at zero · original face restored')
      return
    }

    try {
      const result = pullFaceWithUvsAndAutoJoin(
        shapeDragBaselineRef.current,
        primaryPartId,
        effectiveFaceId,
        distance,
        autoJoinOnPull,
      )
      shapePullResultRef.current = result
      session.preview(() => result.document)
      setStatus(
        autoJoinOnPull
          ? `Pulling whole face · ${distance.toFixed(2)} m · auto-joining coplanar sides`
          : `Pulling whole face · ${distance.toFixed(2)} m`,
      )
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Face pull failed')
    }
  }

  const handleShapeDragEnd = (gestureId?: number): void => {
    if (!viewportGesture.end(gestureId)) {
      return
    }
    if (!session.isEditing) {
      clearShapeDragState()
      return
    }

    const pullResult = shapePullResultRef.current
    const kind = shapeDragKindRef.current
    let recorded = false
    try {
      recorded = session.commit()
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Shape drag failed')
      return
    } finally {
      shapeDragBaselineRef.current = null
      shapePullResultRef.current = null
      shapeDragKindRef.current = null
    }

    if (kind === 'pull') {
      const merged = pullResult?.autoJoin?.mergedCount ?? 0
      setStatus(
        recorded && pullResult !== null
          ? merged > 0
            ? `Pulled whole face · ${merged} new side${
                merged === 1 ? '' : 's'
              } auto-joined · Cmd/Ctrl+Z to undo`
            : pullResult.uvAllocated
              ? 'Pulled whole face · side faces mapped to new paint regions · Cmd/Ctrl+Z to undo'
              : 'Pulled whole face · side faces left unpainted (UV allocation unavailable) · Cmd/Ctrl+Z to undo'
          : 'Face pull unchanged',
      )
      return
    }

    setStatus(
      recorded
        ? 'Corners moved · Cmd/Ctrl+Z to undo'
        : 'Corner move unchanged',
    )
  }

  const handleShapeDragCancel = (gestureId?: number): void => {
    if (!viewportGesture.end(gestureId)) {
      return
    }
    if (!session.isEditing) {
      clearShapeDragState()
      return
    }

    session.cancel()
    shapeDragBaselineRef.current = null
    shapePullResultRef.current = null
    shapeDragKindRef.current = null
    setStatus('Shape drag cancelled · original face restored')
  }

  const handleJoinFaces = (): void => {
    applyAction(() => {
      if (session.isEditing) {
        return
      }
      if (primaryPartId === null || effectiveFaceIds.length < 2) {
        setStatus('Select two or more faces on the same part to join')
        return
      }
      if (!primaryPartEditable) {
        setStatus(primaryPartBlockReason ?? 'Locked part · unlock it to reshape')
        return
      }
      const joinSkinReason = skinNodeBlockReason(document, [primaryPartId], 'merge')
      if (joinSkinReason !== null) {
        setStatus(joinSkinReason)
        return
      }

      const faceIds = effectiveFaceIds
      const anchorId = faceIds[0]
      const applied = session.apply((current) =>
        joinFaces(current, primaryPartId, faceIds),
      )
      if (applied) {
        setSelectedPartIds([primaryPartId])
        setSelectedFaceIds([anchorId])
        setSelectedCornerIds([])
        setStatus(
          `Joined ${faceIds.length} faces · Cmd/Ctrl+Z to undo`,
        )
      } else {
        setStatus('Faces already form one face')
      }
    }, 'Join faces')
  }

  const finishSimplifyAction = (action: SimplifyModelActionResult): void => {
    if (action.applied && action.result !== null) {
      const faceRemap = action.result.faceRemap
      setSelectedFaceIds((current) =>
        remapFaceSelection(current, faceRemap),
      )

      const vertexIds = new Set(
        session.document.parts.flatMap((part) =>
          part.mesh.vertices.map((vertex) => vertex.id),
        ),
      )
      setSelectedCornerIds((current) =>
        current.filter((id) => vertexIds.has(id)),
      )
    }

    setSimplifyOverflow(
      action.failure?.code === 'overflow' ? action.failure : null,
    )
    if (action.applied || action.stale) {
      setSimplifyPreview(null)
    }
    setStatus(action.status)
  }

  const handleSimplifyModel = (): void => {
    applyAction(() => {
      const preview = previewSimplifyModelAction({
        session,
        viewState: partViewState,
      })
      setSimplifyPreview(preview)
      setSimplifyOverflow(
        preview.packing?.failure?.code === 'overflow'
          ? preview.packing.failure
          : null,
      )
      setStatus(preview.status)
    })
  }

  const handleApplySimplifyPreview = (
    operation: 'geometry' | 'pack',
  ): void => {
    applyAction(() => {
      if (simplifyPreview === null) {
        return
      }
      const action = applySimplifyModelPreview({
        session,
        viewState: partViewState,
        preview: simplifyPreview,
        operation,
      })
      finishSimplifyAction(action)
    }, operation === 'geometry' ? 'Simplify model' : 'Pack model')
  }

  const handleRetrySimplifyModel = (solidIslandSize: number): void => {
    applyAction(() => {
      const action = runSimplifyModelAction({
        session,
        viewState: partViewState,
        options: { solidIslandSize },
        operation: 'pack',
      })
      finishSimplifyAction(action)
    }, 'Pack model')
  }

  const handleCancelSimplifyPreview = (): void => {
    setSimplifyPreview(null)
    setSimplifyOverflow(null)
    setStatus('Simplify Model cancelled · nothing changed')
  }

  const handleCapScale = (factor: number): void => {
    applyAction(() => {
      if (session.isEditing) {
        return
      }
      if (effectiveFaceIds.length > 1) {
        setStatus('Shrink and Grow work on a single face · clear the multi-selection first')
        return
      }
      if (primaryPartId === null || effectiveFaceId === null) {
        setStatus('Select a face to shrink or grow')
        return
      }
      if (!primaryPartEditable) {
        setStatus(primaryPartBlockReason ?? 'Locked part · unlock it to reshape')
        return
      }

      const action = factor < 1 ? 'Face shrunk' : 'Face grown'
      const applied = session.apply(
        resizeCapEdit(primaryPartId, effectiveFaceId, factor),
      )
      setStatus(
        applied
          ? `${action} ×${factor} · Cmd/Ctrl+Z to undo`
          : 'Face size unchanged',
      )
    }, factor < 1 ? 'Shrink face' : 'Grow face')
  }

  const handleEdgeLengthApply = (): void => {
    const length = parseEdgeLengthValue(edgeLengthDraft)
    if (length === null) {
      setStatus('Enter a positive edge length')
      return
    }
    const result = session.withHistoryLabel('Set edge length', () => runEdgeLengthAction({
      session,
      partId: primaryPartId,
      vertexIds: effectiveCornerIds,
      length,
      viewState: partViewState,
    }))
    // The point selection is deliberately preserved so the resized edge
    // stays selected for a follow-up numeric edit or a corner drag.
    setStatus(result.status)
  }

  const handleInsetFace = (): void => {
    const result = session.withHistoryLabel('Inset face', () => runInsetFaceAction({
      session,
      partId: primaryPartId,
      faceId: effectiveFaceId,
      viewState: partViewState,
    }))

    if (
      result.applied &&
      result.centerFaceId !== null &&
      primaryPartId !== null
    ) {
      setSelectedPartIds([primaryPartId])
      setSelectedFaceIds([result.centerFaceId])
      setSelectedCornerIds([])
    }

    setStatus(result.status)
  }

  const handleFaceShading = (smooth: boolean): void => {
    applyAction(() => {
      if (session.isEditing) {
        return
      }
      if (primaryPartId === null || primaryPart === null) {
        setStatus('Select a part to change shading')
        return
      }
      if (!primaryPartEditable) {
        setStatus(primaryPartBlockReason ?? 'Locked part · unlock it to change shading')
        return
      }
      const faceIds = resolveFaceShadingScope(primaryPart, effectiveFaceIds)
      if (faceIds.length === 0) {
        setStatus('This part has no faces to shade')
        return
      }
      const applied = session.apply(
        setFaceSmoothShadingEdit(primaryPartId, faceIds, smooth),
      )
      const scopeLabel =
        effectiveFaceIds.length > 0
          ? `${faceIds.length} face${faceIds.length === 1 ? '' : 's'}`
          : 'whole part'
      setStatus(
        applied
          ? `${smooth ? 'Smooth' : 'Flat'} shading on ${scopeLabel} · Cmd/Ctrl+Z to undo`
          : 'Shading unchanged',
      )
    }, smooth ? 'Smooth faces' : 'Flat faces')
  }

  const handleOpenCutFacePreview = (): void => {
    if (primaryPartId === null || effectiveFaceId === null) {
      setStatus('Select a face to cut')
      return
    }
    if (!primaryPartEditable) {
      setStatus(primaryPartBlockReason ?? 'Locked part · unlock it to cut a face')
      return
    }
    setCutFacePreview({
      partId: primaryPartId,
      faceId: effectiveFaceId,
      revision: session.revision,
    })
    setCutFaceDirection(0)
    setCutFaceDraft('50')
    setStatus('Cut preview · choose a direction and position, then Apply')
  }

  const handleCancelCutFace = (): void => {
    const wasPostCommit = cutFacePreview?.postCommit !== undefined
    setCutFacePreview(null)
    setStatus(wasPostCommit ? 'Cut adjustment cancelled' : 'Cut cancelled')
  }

  // X7: reopen the committed cut's parameter against its original baseline.
  // Only an unchanged history tip may be replaced; otherwise offer a fresh
  // preview on the current document (never a silent rewind past later edits).
  const handleAdjustLastCut = (): void => {
    if (committedCutAdjust === null) {
      return
    }
    const tip = describeCommittedCutAdjustment(session, committedCutAdjust)
    if (!tip.available) {
      setCommittedCutAdjust(null)
      setSelectedPartIds([committedCutAdjust.partId])
      setSelectedFaceIds([committedCutAdjust.faceId])
      setSelectedCornerIds([])
      setCutFacePreview({
        partId: committedCutAdjust.partId,
        faceId: committedCutAdjust.faceId,
        revision: session.revision,
      })
      setCutFaceDirection(committedCutAdjust.direction)
      setCutFaceDraft(formatCutFacePercent(committedCutAdjust.fraction))
      setStatus(
        `${tip.reason ?? 'Adjustment refused'} · fresh cut preview on the current face opened`,
      )
      return
    }
    setSelectedPartIds([committedCutAdjust.partId])
    setSelectedFaceIds([committedCutAdjust.faceId])
    setSelectedCornerIds([])
    setCutFacePreview({
      partId: committedCutAdjust.partId,
      faceId: committedCutAdjust.faceId,
      revision: session.revision,
      postCommit: committedCutAdjust,
    })
    setCutFaceDirection(committedCutAdjust.direction)
    setCutFaceDraft(formatCutFacePercent(committedCutAdjust.fraction))
    setStatus('Adjust last cut · tune the position, then Apply')
  }

  const handleCutFaceApply = (): void => {
    if (cutFacePreview === null || cutFaceFraction === null) {
      return
    }
    if (cutFacePreview.postCommit !== undefined) {
      const result = adjustCommittedCut(
        session,
        cutFacePreview.postCommit,
        { fraction: cutFaceFraction, direction: cutFaceDirection },
        partViewState,
      )
      if (result.mode === 'replaced' || result.mode === 'unchanged') {
        setCommittedCutAdjust(result.committed)
        setCutFacePreview(null)
        setStatus(result.status)
      } else if (result.mode === 'fresh-preview') {
        setCommittedCutAdjust(null)
        setCutFacePreview({
          partId: result.partId,
          faceId: result.faceId,
          revision: session.revision,
        })
        setStatus(
          `${result.reason} · fresh cut preview opened — applying cuts the current face again`,
        )
      } else {
        setStatus(result.reason)
      }
      return
    }
    const result = session.withHistoryLabel('Cut face', () => runCutFaceAction({
      session,
      partId: cutFacePreview.partId,
      faceId: cutFacePreview.faceId,
      direction: cutFaceDirection,
      fraction: cutFaceFraction,
      viewState: partViewState,
      expectedRevision: cutFacePreview.revision,
    }))
    if (result.applied && result.retainedFaceId !== null) {
      setSelectedPartIds([cutFacePreview.partId])
      setSelectedFaceIds([result.retainedFaceId])
      setSelectedCornerIds([])
      setCutFacePreview(null)
      // X7: remember the just-committed cut (baseline = pre-apply document)
      // so it can be adjusted at the proven history tip.
      setCommittedCutAdjust(
        captureCommittedCutAdjustment(session, {
          baselineDocument: document,
          partId: cutFacePreview.partId,
          faceId: cutFacePreview.faceId,
          direction: cutFaceDirection,
          fraction: cutFaceFraction,
        }),
      )
    } else if (result.status.startsWith('Cut preview cancelled')) {
      setCutFacePreview(null)
    }
    setStatus(result.status)
  }

  const handleOpenBevelPreview = (): void => {
    if (primaryPartId === null || edgeLengthProbe?.ok !== true) {
      setStatus('Select two points on one edge')
      return
    }
    if (!primaryPartEditable) {
      setStatus(primaryPartBlockReason ?? 'Locked part · unlock it to bevel an edge')
      return
    }
    const limits = bevelWidthLimits(
      document,
      primaryPartId,
      edgeLengthProbe.vertexIds,
    )
    setBevelPreview({
      partId: primaryPartId,
      vertexIds: edgeLengthProbe.vertexIds,
      revision: session.revision,
    })
    setBevelSegments(1)
    setBevelWidthDraft(
      limits === null ? '' : formatBevelWidthValue(limits.suggestedWidth),
    )
    setStatus('Bevel preview · choose a width and segments, then Apply')
  }

  const handleCancelBevel = (): void => {
    setBevelPreview(null)
    setStatus('Bevel cancelled')
  }

  const handleBevelApply = (): void => {
    if (bevelPreview === null || bevelWidth === null) {
      return
    }
    const result = session.withHistoryLabel('Bevel edge', () => runBevelEdgeAction({
      session,
      partId: bevelPreview.partId,
      vertexIds: bevelPreview.vertexIds,
      width: bevelWidth,
      segments: bevelSegments,
      viewState: partViewState,
      expectedRevision: bevelPreview.revision,
    }))
    if (result.applied && result.stripFaceIds.length > 0) {
      setSelectedPartIds([bevelPreview.partId])
      setSelectedFaceIds(result.stripFaceIds)
      setSelectedCornerIds([])
      setStatus('Bevel applied · select the next edge or choose Faces to edit the strip')
      setBevelPreview(null)
      return
    } else if (result.status.startsWith('Bevel preview cancelled')) {
      setBevelPreview(null)
    }
    setStatus(result.status)
  }

  const handlePaintStart = (sample: StrokeSample): number | undefined => {
    if (
      session.isEditing ||
      paintTool === 'eyedropper' ||
      paintTool === 'fill' ||
      paintTool === 'line' ||
      paintTool === 'rectangle'
    ) {
      return undefined
    }
    if (!isFacePaintable(session.document, sample.faceId, partViewState)) {
      const partId = session.document.parts.find((part) =>
        part.mesh.faces.some((face) => face.id === sample.faceId),
      )?.id
      setStatus(
        partId === undefined
          ? 'Paint target unavailable'
          : editableBlockReason(partId, partViewState) ??
              'Paint target cannot be edited',
      )
      return undefined
    }

    let stroke: StrokeTransaction | HeightStrokeTransaction | null = null
    const gestureId = viewportGesture.begin()
    try {
      // The label travels with the stroke options and is applied by
      // session.begin(label) (X13) only after stroke validation succeeds,
      // so a startup failure (bad colour/height/brush) arms nothing that
      // could leak onto the next unrelated edit.
      const historyLabel =
        surfaceChannel === 'height'
          ? 'Paint height'
          : paintTool === 'eraser'
            ? 'Erase paint'
            : 'Paint stroke'
      stroke =
        surfaceChannel === 'height'
          ? beginHeightStroke(session, {
              tool: paintTool === 'eraser' ? 'eraser' : 'pencil',
              value: heightValue,
              brushSize: paintBrushSize,
              historyLabel,
            })
          : beginStroke(session, {
              tool: paintTool,
              color: parseHexColor(paintColor),
              brushSize: paintBrushSize,
              historyLabel,
            })
      stroke.addSample(sample)
      paintStrokeRef.current = stroke
      setSelectedFaceIds([sample.faceId])
      setStatus('Painting…')
      return gestureId
    } catch (error) {
      viewportGesture.end(gestureId)
      paintStrokeRef.current = null
      if (stroke !== null) {
        stroke.cancel()
      }
      setStatus(error instanceof Error ? error.message : 'Paint failed')
      return undefined
    }
  }

  const handlePaintSample = (
    sample: StrokeSample,
    gestureId?: number,
  ): void => {
    const stroke = paintStrokeRef.current
    if (
      stroke === null ||
      !stroke.isActive ||
      !viewportGesture.isCurrent(gestureId)
    ) {
      return
    }

    try {
      stroke.addSample(sample)
    } catch (error) {
      if (viewportGesture.end(gestureId)) {
        paintStrokeRef.current = null
        stroke.cancel()
      }
      setStatus(error instanceof Error ? error.message : 'Paint failed')
    }
  }

  const handlePaintEnd = (gestureId?: number): void => {
    if (!viewportGesture.end(gestureId)) {
      return
    }
    const stroke = paintStrokeRef.current
    paintStrokeRef.current = null
    if (stroke === null) {
      return
    }

    try {
      const recorded = stroke.commit()
      setStatus(
        recorded
          ? 'Painted · Cmd/Ctrl+Z to undo'
          : 'Paint unchanged',
      )
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Paint failed')
    }
  }

  const handlePaintCancel = (gestureId?: number): void => {
    if (!viewportGesture.end(gestureId)) {
      return
    }
    const stroke = paintStrokeRef.current
    paintStrokeRef.current = null
    if (stroke !== null) {
      stroke.cancel()
    }
  }

  const handleFillFace = (sample: StrokeSample): void => {
    if (session.isEditing || paintStrokeRef.current !== null) {
      return
    }
    if (!isFacePaintable(session.document, sample.faceId, partViewState)) {
      const partId = session.document.parts.find((part) =>
        part.mesh.faces.some((face) => face.id === sample.faceId),
      )?.id
      setStatus(
        partId === undefined
          ? 'Fill target unavailable'
          : editableBlockReason(partId, partViewState) ??
              'Fill target cannot be edited',
      )
      return
    }

    const paintTarget = inspectFacePaintTarget(
      session.document,
      sample.faceId,
    )
    if (paintTarget.kind === 'solid' && paintTarget.partId !== null) {
      setSelectedGroupId(null)
      setSelectedPartIds([paintTarget.partId])
      setSelectedFaceIds([sample.faceId])
      setSelectedCornerIds([])
      setStatus(solidFacePaintStatus())
      return
    }

    try {
      const recorded =
        session.withHistoryLabel(surfaceChannel === 'height' ? 'Fill face height' : 'Fill face', () => surfaceChannel === 'height'
          ? fillHeightFaceInSession(session, sample.faceId, heightValue, {
              viewState: partViewState,
            })
          : fillFaceInSession(session, sample.faceId, parseHexColor(paintColor), {
              viewState: partViewState,
            }))
      if (recorded) {
        setSelectedFaceIds([sample.faceId])
      }
      setStatus(
        recorded
          ? surfaceChannel === 'height'
            ? 'Filled face height · Cmd/Ctrl+Z to undo'
            : 'Filled face · Cmd/Ctrl+Z to undo'
          : 'Face unchanged · same color or empty region',
      )
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Fill failed')
    }
  }

  const handleBlockedPaint = (partId: string): void => {
    setStatus(
      editableBlockReason(partId, partViewState) ??
        'Part cannot be painted',
    )
  }

  const handleMakePaintable = (): void => {
    if (primaryPartId === null || selectedSolidFaceIds.length === 0) {
      return
    }

    const result = makeFacesPaintable(
      session.document,
      primaryPartId,
      selectedSolidFaceIds,
    )
    if (!result.ok) {
      setStatus(result.message)
      return
    }

    try {
      const applied = session.apply(() => result.document, 'Make faces paintable')
      setStatus(
        applied
          ? `${result.message} Cmd/Ctrl+Z to undo`
          : result.message,
      )
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : 'Could not make faces paintable',
      )
    }
  }

  const handleTextureSizeChange = (event: ChangeEvent<HTMLSelectElement>): void => {
    const [width, height] = event.target.value.split('x').map(Number)
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      return
    }
    if (session.isEditing || paintStrokeRef.current !== null) {
      setStatus('Finish the current edit before resizing the texture.')
      return
    }

    try {
      const resized = resizeProjectTexture(document, width, height)
      const applied = session.apply(() => resized, `Resize texture ${width}×${height}`)
      setStatus(
        applied
          ? `Project texture ${width} × ${height}`
          : `Project texture already ${width} × ${height}`,
      )
    } catch (error) {
      setStatus(
        error instanceof Error
          ? error.message
          : 'Could not resize the project texture',
      )
    }
  }

  const handleShapeStart = (kind: ShapeKind, partId: string): void => {
    const part = session.document.parts.find(
      (candidate) => candidate.id === partId,
    )
    setStatus(
      `${kind === 'line' ? 'Line' : 'Rectangle'} started${part === undefined ? '' : ` on ${part.name}`} · click the ${
        kind === 'line' ? 'endpoint' : 'opposite corner'
      } · Esc cancels`,
    )
  }

  const handleDrawShape = (
    request: Omit<ShapeDrawRequest, 'color'>,
  ): void => {
    if (session.isEditing || paintStrokeRef.current !== null) {
      return
    }

    const part = session.document.parts.find((candidate) =>
      candidate.mesh.faces.some((face) => face.id === request.faceId),
    )
    if (part === undefined) {
      setStatus('Shape target unavailable')
      return
    }
    if (!isFacePaintable(session.document, request.faceId, partViewState)) {
      setStatus(
        editableBlockReason(part.id, partViewState) ??
          'Shape target cannot be edited',
      )
      return
    }

    const paintTarget = inspectFacePaintTarget(
      session.document,
      request.faceId,
    )
    if (paintTarget.kind === 'solid') {
      setSelectedGroupId(null)
      setSelectedPartIds([part.id])
      setSelectedFaceIds([request.faceId])
      setSelectedCornerIds([])
      setStatus(solidFacePaintStatus())
      return
    }

    try {
      const recorded =
        session.withHistoryLabel(request.kind === 'line' ? 'Draw line' : 'Draw rectangle', () => surfaceChannel === 'height'
          ? drawHeightShapeInSession(
              session,
              { ...request, value: heightValue },
              { viewState: partViewState },
            )
          : drawShapeInSession(
              session,
              { ...request, color: parseHexColor(paintColor) },
              { viewState: partViewState },
            ))
      if (recorded) {
        setSelectedGroupId(null)
        setSelectedPartIds([part.id])
        setSelectedFaceIds([request.faceId])
        setSelectedCornerIds([])
      }
      setStatus(
        recorded
          ? `${request.kind === 'line' ? 'Line' : 'Rectangle'} drawn · Cmd/Ctrl+Z to undo`
          : 'Shape unchanged · same color or outside the face outline',
      )
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Shape failed')
    }
  }

  const handleEyedropSample = (sample: EyedropSample): void => {
    if (surfaceChannel === 'height') {
      const value = sampleDocumentHeight(session.document, sample)
      if (value === null) {
        setStatus('Eyedropper missed · height unchanged')
        return
      }
      setHeightValue(value)
      setPaintTool('pencil')
      setStatus(`Picked height ${value} · Pencil`)
      return
    }
    const color = sampleDocumentColor(session.document, sample)
    if (color === null || color[3] === 0) {
      setStatus('Eyedropper missed · color unchanged')
      return
    }

    const hex = sampledColorToHex(color)
    setPaintColor(hex)
    setPaintTool('pencil')
    setStatus(`Picked ${hex} · Pencil`)
  }

  const getAsepriteCoordinator = (): AsepriteCoordinator => {
    if (asepriteCoordinatorRef.current === null) {
      asepriteCoordinatorRef.current = createAsepriteCoordinator({
        getDocument: () => session.committedDocument,
        getGeneration: () => projectLifecycle.generation,
        commit: (next) => session.apply(() => next, 'Edit in Aseprite'),
        // Hidden parts keep presentation protection through the
        // protected set; locks are enforced by the shared policy's
        // whole-page check against the pinned target.
        getProtectedPartIds: () =>
          new Set([...asepriteHiddenPartIdsRef.current]),
        getPartViewState: () => ({
          hiddenPartIds: asepriteHiddenPartIdsRef.current,
          lockedPartIds: asepriteLockedPartIdsRef.current,
        }),
        getIsEditing: () => session.isEditing,
      })
    }
    return asepriteCoordinatorRef.current
  }

  const pauseAsepriteLink = (
    reason: AsepriteCoordinatorPauseReason,
    message?: string,
  ): void => {
    const client = asepriteClientRef.current
    if (
      client === null ||
      asepriteStatus.state === 'paused' ||
      (asepriteStatus.state !== 'linked' &&
        asepriteStatus.state !== 'connected')
    ) {
      return
    }
    getAsepriteCoordinator().pause(reason)
    const fault =
      reason === 'protected-part' ? 'protected-texture' : reason
    void client.setPaused(true, fault).catch(() => undefined)
    setAsepriteStatus((current) => ({
      ...current,
      state: 'paused',
      reason: message ?? reason,
    }))
    setStatus(message ?? `External link paused · ${reason}`)
  }

  asepritePauseRef.current = pauseAsepriteLink

  const invalidateAsepriteLink = (reason: string): void => {
    const client = asepriteClientRef.current
    getAsepriteCoordinator().disconnect()
    asepriteTargetRef.current = null
    setAsepritePinnedTarget(null)
    setAsepriteLastApply(null)
    setAsepritePairing(null)
    setAsepriteStatus({ state: 'disconnected', reason })
    setStatus(`External link ended · ${reason}`)
    // Tell the peer why, with the published fault, before the socket closes.
    const terminal =
      reason === 'uv-changed'
        ? { state: 'paused' as const, reason: 'layout-changed' }
        : reason === 'project-replaced'
          ? { state: 'disconnected' as const, reason: 'project-changed' }
          : reason === 'texture-missing' || reason === 'texture-resized'
            ? { state: 'disconnected' as const, reason: 'layout-changed' }
            : null
    if (terminal !== null) {
      void client
        ?.endSession(terminal.state, terminal.reason)
        .catch(() => undefined)
    } else {
      void client?.stopPairing().catch(() => undefined)
    }
  }

  const reportAsepriteOutcome = (
    outcome: AsepriteCoordinatorOutcome,
    update?: AsepriteUpdate,
  ): void => {
    // Final ack routing: the host tells the peer only now, after the
    // webview applied the frame or proved it unchanged. Deferred frames
    // ack later through this same path when the settle effect reports.
    const ackClient = asepriteClientRef.current
    if (
      ackClient !== null &&
      outcome.sessionId !== undefined &&
      (outcome.status === 'applied' ||
        outcome.status === 'unchanged' ||
        outcome.status === 'stale')
    ) {
      void ackClient
        .ackUpdate(
          outcome.sessionId,
          outcome.seq,
          outcome.status === 'applied' ? 'applied' : 'unchanged',
        )
        .catch(() => undefined)
    }
    const latencyMs =
      update !== undefined && update.receivedAtMs > 0
        ? Math.max(0, Date.now() - update.receivedAtMs)
        : 0
    switch (outcome.status) {
      case 'applied':
        setAsepriteLastApply({
          seq: outcome.seq,
          changedBytes: outcome.changedBytes,
          latencyMs,
        })
        setStatus(
          `External app update ${outcome.seq} · ${outcome.changedBytes} bytes${
            outcome.coalesced ? ' coalesced' : ''
          } · ${latencyMs}ms · Cmd/Ctrl+Z to undo`,
        )
        return
      case 'unchanged':
        setStatus(
          `External app update ${outcome.seq} already visible${
            update === undefined ? '' : ` · checksum ${update.checksum}`
          } · ${latencyMs}ms`,
        )
        return
      case 'deferred':
        setStatus(
          `External app update ${outcome.seq} queued · finish the current edit`,
        )
        return
      case 'stale':
        setStatus(`Ignored stale external update ${outcome.seq}`)
        return
      case 'paused':
        pauseAsepriteLink(outcome.reason)
        return
      case 'disconnected':
        invalidateAsepriteLink(outcome.reason)
    }
  }

  asepriteApplyRef.current = (update: AsepriteUpdate): void => {
    if (asepriteTargetRef.current === null) {
      return
    }
    const outcome = getAsepriteCoordinator().accept({
      sessionId: update.sessionId === '' ? undefined : update.sessionId,
      seq: update.seq,
      width: update.width,
      height: update.height,
      pixels: Uint8Array.from(update.bytes),
    })
    reportAsepriteOutcome(outcome, update)
    if (outcome.status === 'deferred') {
      // A gesture can cancel without changing the document, so the settle
      // effect would otherwise never see this pending snapshot.
      setAsepriteSettleTick((tick) => tick + 1)
    }
  }

  const handleStartAseprite = async (): Promise<void> => {
    const client = asepriteClientRef.current
    if (client === null) {
      setStatus('External texture linking requires the desktop app')
      return
    }
    const document = session.committedDocument
    const texture =
      asepriteTextureId === null
        ? undefined
        : document.textures.find(
            (candidate) => candidate.id === asepriteTextureId,
          )
    if (texture === undefined) {
      setStatus('Select a texture page in Paint first')
      return
    }
    const target = createAsepriteLinkTarget(
      document,
      texture,
      projectLifecycle.generation,
    )
    if (target.referencingPartIds.length === 0) {
      setStatus('The selected texture has no mapped faces')
      return
    }
    if (
      target.referencingPartIds.some((partId) =>
        hiddenPartIds.has(partId) || lockedPartIds.has(partId),
      )
    ) {
      setStatus('Unlock or show every part that uses this texture first')
      return
    }

    asepriteTargetRef.current = target
    getAsepriteCoordinator().link(target)
    setAsepritePinnedTarget(target)
    setAsepriteLastApply(null)
    setAsepriteBusy(true)
    try {
      const info = await client.startPairing()
      if (asepriteTargetRef.current !== target) {
        await client.stopPairing()
        return
      }
      // Stage the pixels before the external app can connect, while Modler
      // has focus. Only a display name and the shared flag leave the host.
      await client.sendSeed(texture.width, texture.height, texture.pixels, {
        name:
          target.referencingPartIds.length > 1
            ? 'Shared texture page'
            : 'Texture page',
        shared: target.referencingPartIds.length > 1,
      })
      if (asepriteTargetRef.current !== target) {
        return
      }
      setAsepritePairing(info)
      setAsepriteStatus({ state: 'pairing' })
      setStatus('External app pairing · copy the connection code')
    } catch (error) {
      if (asepriteTargetRef.current === target) {
        const detail = error instanceof Error ? error.message : error
        invalidateAsepriteLink(
          typeof detail === 'string' && detail.length > 0
            ? detail
            : 'Could not prepare the texture for the external app',
        )
      }
    } finally {
      setAsepriteBusy(false)
    }
  }

  const handleCopyAsepriteCode = (): void => {
    const code = asepritePairing?.code
    if (code === undefined) {
      return
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      void navigator.clipboard
        .writeText(code)
        .then(() => setStatus('Connection code copied'))
        .catch(() => setStatus(`Connection code · ${code}`))
      return
    }
    setStatus(`Connection code · ${code}`)
  }

  const handleDisconnectAseprite = (): void => {
    const client = asepriteClientRef.current
    getAsepriteCoordinator().disconnect()
    asepriteTargetRef.current = null
    setAsepritePinnedTarget(null)
    setAsepriteLastApply(null)
    setAsepritePairing(null)
    setAsepriteStatus({ state: 'idle' })
    setStatus('External app disconnected')
    void client?.stopPairing().catch(() => undefined)
  }

  useEffect(() => {
    if (!desktopRuntime) {
      return
    }
    const client = createAsepriteClient({
      onUpdate: (update) => asepriteApplyRef.current(update),
      onError: (code, message) => {
        if (code !== 'paused') {
          if (code === 'wrong-size' || code === 'wrong-dimensions') {
            asepritePauseRef.current('wrong-size', message)
          }
          setStatus(`External app · ${message}`)
        }
      },
    })
    asepriteClientRef.current = client
    const unsubscribe = client.subscribe((event) => {
      if (event.type === 'status') {
        setAsepriteStatus(event.status)
        if (event.status.state === 'disconnected') {
          getAsepriteCoordinator().disconnect()
          asepriteTargetRef.current = null
          setAsepritePinnedTarget(null)
        }
      } else if (event.type === 'frame') {
        setAsepriteStatus((current) => ({
          ...current,
          state: current.state === 'paused' ? 'paused' : 'linked',
          lastSeq: event.seq,
        }))
      }
    })
    void client.status().then(setAsepriteStatus).catch(() => undefined)
    return () => {
      unsubscribe()
      asepriteClientRef.current = null
      void client.dispose()
    }
  }, [desktopRuntime])

  useEffect(() => {
    const coordinator = asepriteCoordinatorRef.current
    if (coordinator === null || asepriteTargetRef.current === null) {
      return
    }
    const outcome = coordinator.settle()
    if (outcome !== null) {
      reportAsepriteOutcome(outcome)
      return
    }
    if (!coordinator.hasPending()) {
      return
    }
    // A gesture can commit or cancel without changing the document, so no
    // subscription emission reaches this effect. Retry while one snapshot is
    // still pending; the interval stops as soon as settle drains it.
    const timer = setInterval(() => {
      if (!coordinator.hasPending()) {
        clearInterval(timer)
        return
      }
      const retry = coordinator.settle()
      if (retry !== null) {
        clearInterval(timer)
        reportAsepriteOutcome(retry)
      }
    }, 50)
    return () => clearInterval(timer)
  }, [document, asepriteStatus.state, session, asepriteSettleTick])

  useEffect(() => {
    const coordinator = asepriteCoordinatorRef.current
    if (coordinator === null || asepriteTargetRef.current === null) {
      return
    }
    const outcome = coordinator.observe()
    if (outcome === null) {
      return
    }
    if (outcome.status === 'paused') {
      if (asepriteStatus.state === 'linked') {
        pauseAsepriteLink(outcome.reason)
      } else {
        invalidateAsepriteLink(outcome.reason)
      }
    } else if (outcome.status === 'disconnected') {
      invalidateAsepriteLink(outcome.reason)
    }
  }, [document, hiddenPartIds, lockedPartIds, session])

  const togglePaintMode = (): void => {
    if (editorMode === 'paint') {
      const result = applyWorkspaceAction({ type: 'toggle-paint' })
      if (!result.ok) {
        return
      }
      setStatus('Build mode')
      return
    }

    const result = applyWorkspaceAction({ type: 'toggle-paint' })
    if (!result.ok) {
      return
    }
    clearAnimateState()
    setSelectedCornerIds([])
    setShapePointEditing(false)
    setStatus('Paint mode · drag on the model or 2D canvas to paint')
  }

  const toggleShapeMode = (): void => {
    if (editorMode === 'shape') {
      const result = applyWorkspaceAction({ type: 'toggle-shape' })
      if (!result.ok) {
        return
      }
      setSelectedFaceIds([])
      setSelectedCornerIds([])
      setShapePointEditing(false)
      setStatus('Build mode')
      return
    }

    const result = applyWorkspaceAction({ type: 'toggle-shape' })
    if (!result.ok) {
      return
    }
    clearAnimateState()
    setSelectedCornerIds([])
    setShapePointEditing(false)
    setStatus(
      primaryPart === null
        ? 'Shape mode · select a part, then click a face'
        : 'Shape mode · hover a face to preview, click to select',
    )
  }

  useLayoutEffect(() => {
    if (editorMode !== 'shape') return
    const pane = sidebarRef.current?.querySelector<HTMLElement>('.inspector-properties-pane')
    if (pane) pane.scrollTop = 0
  }, [editorMode])

  const toggleShapePointEditing = (): void => {
    if (editorMode !== 'shape') {
      return
    }

    const next = !shapePointEditing
    setShapePointEditing(next)
    if (!next) {
      setSelectedCornerIds([])
    }
    setStatus(
      next
        ? 'Edit Points · click corners to select'
        : 'Faces · hover a face to preview, click to select',
    )
  }

  const chooseTransformTool = (tool: TransformTool): void => {
    if (editorMode === 'animate') {
      const decision = evaluateAnimationPolicy(
        'transform',
        animationEditTargetForNode(selectedNodeId),
      )
      if (!decision.allowed) {
        setStatus(decision.reason)
        return
      }
      setAnimateTool(tool)
      setStatus(
        tool === 'rotate'
          ? 'Animate Rotate · drag the handle, then Add Keyframe'
          : tool === 'resize'
            ? 'Animate Resize · scale about the pivot, then Add Keyframe'
            : 'Animate Move · drag the handle, then Add Keyframe',
      )
      return
    }

    if (editorMode === 'object' && transformTool === tool) {
      setStatus(`${transformTools.find((entry) => entry.id === tool)?.label ?? 'Move'} is already active`)
      return
    }

    const result = applyWorkspaceAction({
      type: 'select-model-submode',
      submode: 'object',
    })
    if (!result.ok) {
      return
    }
    setTransformTool(tool)
    clearAnimateState()
    setSelectedFaceIds([])
    setSelectedCornerIds([])
    setShapePointEditing(false)
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const shortcut = resolveWorkspaceShortcut({
        code: event.code,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        repeat: event.repeat,
        defaultPrevented: event.defaultPrevented,
        textFocused: isShortcutTarget(event.target),
        dialogOpen:
          turntableOpen ||
          gifOpen ||
          glbExportSnapshot !== null ||
          dirtyReplacement !== null ||
          addOpen ||
          cameraPilot !== null,
        editing:
          session.isEditing ||
          paintStrokeRef.current !== null ||
          lightGesture.activeOwner !== null ||
          sidebarDragRef.current !== null,
      })
      if (shortcut === null) {
        return
      }

      event.preventDefault()
      if (shortcut.kind === 'tool') {
        chooseTransformTool(shortcut.tool)
        return
      }
      switch (shortcut.digit) {
        case '4':
          if (editorMode === 'shape') {
            setStatus('Shape mode stays active · click Edit shape again to return to Build')
          } else {
            toggleShapeMode()
          }
          break
        case '5':
          if (editorMode === 'paint') {
            setStatus('Paint mode stays active · click Paint again to return to Build')
          } else {
            togglePaintMode()
          }
          break
        case '6':
          if (editorMode === 'animate') {
            setStatus('Animate mode stays active · click Animate again to return to Build')
          } else {
            toggleAnimateMode()
          }
          break
        default:
          break
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    addOpen,
    cameraPilot,
    dirtyReplacement,
    editorMode,
    gifOpen,
    glbExportSnapshot,
    lightGesture,
    primaryPart,
    session,
    transformTool,
    turntableOpen,
  ])

  const handleSidebarTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ): void => {
    // Moving focus between Parts and Agent must not change the editing mode.
    const current = sidebarTabs.find((tab) => sidebarTabRefs.current[tab] === event.currentTarget)
    if (!current) return
    const next = resolveSidebarTabKey(event.key, current, sidebarTabs)
    if (next === null) {
      return
    }
    event.preventDefault()
    sidebarTabRefs.current[next]?.focus()
  }

  const toggleWorkspacePanel = (panel: WorkspacePanelId): void => {
    setWorkspacePanelState((current) => togglePanelCollapsed(current, panel))
  }

  /**
   * The lower dock is masked collapsed outside Animate (so the viewport keeps
   * its space) without discarding the user's requested height or collapse
   * preference. Non-dock panel edits merge back onto the stored dock state.
   */
  const handleWorkspacePanelStateChange = (
    nextState: WorkspacePanelState,
    change: WorkspacePanelChange,
  ): void => {
    const dockActive = workspaceStateRef.current.workspace === 'animate'
    setWorkspacePanelState((current) => {
      if (dockActive) {
        return nextState
      }
      if (change.panel === 'dock') {
        return current
      }
      return {
        ...nextState,
        dock: current.dock,
      }
    })
  }

  // vxdf.4: WorkspaceShell owns the resize separators/pointer capture. Track
  // an active separator drag (for gesture/workspace guards) from the capture
  // phase without duplicating sizing math.
  const handleWorkspaceShellPointerDownCapture = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
      sidebarDragRef.current = null
      return
    }
    const separator = target.closest<HTMLElement>('[data-workspace-separator]')
    const panel = separator?.dataset.workspaceSeparator
    if (panel !== 'leftTools' && panel !== 'inspector' && panel !== 'dock') {
      sidebarDragRef.current = null
      return
    }
    sidebarDragRef.current = { panel }
  }

  const clearWorkspaceShellResize = (): void => {
    sidebarDragRef.current = null
  }

  const handleWorkspaceShellKeyDownCapture = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (event.key === 'Escape' && sidebarDragRef.current !== null) {
      sidebarDragRef.current = null
    }
  }

  // Opening Agent for a pending request brings the card into view without
  // changing the editor mode or the viewport camera.
  useEffect(() => {
    if (!desktopRuntime || sidebarTab !== 'agent' || agentPendingCount === 0) {
      return
    }
    const handle = requestAnimationFrame(() => {
      const card = window.document.querySelector(
        '[data-sidebar-panel="agent"] [data-agent-session-permission]',
      )
      if (card instanceof HTMLElement) {
        card.scrollIntoView({ block: 'nearest' })
      }
    })
    return () => cancelAnimationFrame(handle)
  }, [desktopRuntime, sidebarTab, agentPendingCount])

  const handleUndo = (): void => {
    if (paintStrokeRef.current !== null) {
      const stroke = paintStrokeRef.current
      paintStrokeRef.current = null
      stroke.cancel()
      setStatus('Paint cancelled')
      return
    }
    if (session.undo()) {
      setCommittedCutAdjust(null)
      setStatus('Undo')
    } else {
      setStatus('Nothing to undo')
    }
  }

  const handleRedo = (): void => {
    if (session.redo()) {
      setCommittedCutAdjust(null)
      setStatus('Redo')
    } else {
      setStatus('Nothing to redo')
    }
  }

  /**
   * Write a captured snapshot through the active file adapter. Desktop
   * resolves with the written filename only after the atomic native writer
   * replaces the destination (`null` when the dialog is cancelled); the
   * browser counts the save at download initiation, which happens
   * synchronously inside this call before it returns.
   */
  const writeProjectFile = async (
    document: ProjectDocument,
    context: ProjectSaveContext,
  ): Promise<string | null> => {
    if (desktopRuntime) {
      await destinationReady.current
      if (!context.isCurrent()) return null
      const saved = await saveCurrentProjectDesktop(document, {
        canDispatch: () => context.isCurrent(),
      })
      return saved?.filename ?? null
    }
    const saved = await saveProjectFileAsync(document, {
      canDispatch: () => context.isCurrent(),
    })
    return saved?.filename ?? null
  }

  /**
   * Run the lifecycle's one pending save. The captured snapshot and
   * generation travel with the outcome, so a stale completion touches no
   * new project and an edit during the save stays dirty.
   */
  const runProjectSave = async (): Promise<ProjectSaveOutcome> => {
    if (projectLifecycle.isSavePending) {
      // The lifecycle reports `already-pending` without invoking the writer.
      return projectLifecycle.saveProject(writeProjectFile)
    }
    // Explicit save takes precedence: cancel outstanding autosave work while
    // keeping the still-valid stored snapshot and reusable archive slots.
    recoveryCoordinator.yieldToExplicitSave()
    if (recoveryTimerRef.current !== null) {
      clearTimeout(recoveryTimerRef.current)
      recoveryTimerRef.current = null
    }
    const generation = projectLifecycle.generation
    setSavingProject(true)
    try {
      const outcome = await projectLifecycle.saveProject(writeProjectFile)
      // fpi: a save that leaves the project clean ends recovery; newer
      // edits committed during the write stay dirty and keep their snapshot.
      if (outcome.status === 'saved') {
        if (!outcome.isDirty) {
          recoveryCoordinator.clear(browserUnsavedRecoveryStorage())
          setRecoveredBanner(null)
          syncRecoveryDiagnostics()
        } else {
          setRecoveryBaselineTick((tick) => tick + 1)
        }
      } else if (projectLifecycle.isDirty) {
        // A cancelled/failed save leaves the project dirty; resume recovery
        // from the accepted state instead of leaving a yielded slot empty.
        setRecoveryBaselineTick((tick) => tick + 1)
      }
      return outcome
    } finally {
      // A replacement can finish while this save is in flight. Only the
      // originating generation may clear the busy state; a newer save on
      // the replacement project must keep its own busy state.
      if (isProjectGenerationCurrent(projectLifecycle.generation, generation)) {
        setSavingProject(false)
      }
    }
  }

  const savedStatusMessage = (outcome: {
    filename: string
    isDirty: boolean
  }): string =>
    `Saved ${outcome.filename}${
      desktopRuntime ? '' : ' · download started'
    }${outcome.isDirty ? ' · newer changes unsaved' : ''}`

  /**
   * fpi: explicit discard of a recovered unsaved project. Clears the
   * snapshot and starts a fresh empty session through the lifecycle
   * replacement boundary (selection/view reset via its adapters; the
   * desktop active destination is forgotten like UI New).
   */
  const handleDiscardRecoveredProject = (): void => {
    recoveryCoordinator.clear(browserUnsavedRecoveryStorage())
    setRecoveredBanner(null)
    syncRecoveryDiagnostics()
    try {
      projectLifecycle.newProject()
      if (desktopRuntime) {
        setDesktopDestination()
      }
      setStatus('Recovered unsaved project discarded · new session ready')
    } catch (error) {
      setFileError(
        error instanceof Error
          ? error.message
          : 'Could not discard the recovered project',
      )
      setStatus('Discard failed · recovered project preserved')
    }
  }

  const handleSaveProject = async (): Promise<void> => {
    setFileError(null)
    if (session.isEditing || paintStrokeRef.current !== null) {
      setStatus('Finish the current edit before saving')
      return
    }

    const outcome = await runProjectSave()
    switch (outcome.status) {
      case 'saved':
        setStatus(savedStatusMessage(outcome))
        break
      case 'failed':
        setFileError(
          outcome.error instanceof Error
            ? outcome.error.message
            : 'Could not save project file',
        )
        setStatus('Save failed · project preserved')
        break
      case 'already-pending':
        setStatus('Save already in progress')
        break
      case 'cancelled':
        // Keep the previous status, matching the cancelled-picker flow:
        // the baseline is unchanged and nothing was written.
        break
      case 'stale':
        // A replacement owns the feedback now; publish nothing.
        break
    }
  }

  /**
   * Open the GLB choices dialog on the committed document snapshot. The
   * snapshot is frozen here; staged viewport poses live outside the
   * document (see the animation workspace overrides) and never enter it.
   */
  const handleOpenGlbExport = (): void => {
    setExportError(null)
    if (session.isEditing || paintStrokeRef.current !== null) {
      setStatus('Finish the current edit before exporting')
      return
    }
    setGlbExportSnapshot({
      document: session.document,
      generation: projectLifecycle.generation,
    })
  }

  /**
   * Run one confirmed GLB export against the dialog's frozen snapshot.
   * Browser and desktop share the exporter and validation; only the save
   * sink differs (download vs. native dialog). A dismissed desktop save
   * resolves as `cancelled` with no status change, preserving the previous
   * one-click behavior; failures set the export error and rethrow so the
   * dialog can show the message inline while staying open.
   */
  const runGlbExport = async (
    snapshot: GlbExportDialogSnapshot,
    options: ExportProjectGlbOptions,
  ): Promise<GlbExportOutcome> => {
    if (snapshot.generation !== projectLifecycle.generation) {
      return { status: 'cancelled' }
    }
    const generation = projectLifecycle.generation
    setExporting(true)
    try {
      const exported = desktopRuntime
        ? await exportProjectGlbFileDesktop(snapshot.document, options)
        : await exportProjectGlbFile(snapshot.document, options)
      if (
        !isProjectGenerationCurrent(projectLifecycle.generation, generation)
      ) {
        return { status: 'cancelled' }
      }
      if (exported === null) {
        return { status: 'cancelled' }
      }
      setStatus(`Exported ${exported.filename}`)
      return { status: 'exported', filename: exported.filename }
    } catch (error) {
      if (
        !isProjectGenerationCurrent(projectLifecycle.generation, generation)
      ) {
        return { status: 'cancelled' }
      }
      setExportError(
        error instanceof Error ? error.message : 'Could not export GLB',
      )
      setStatus('Export failed · project preserved')
      throw error
    } finally {
      // A replacement can finish while this export is in flight. Only the
      // originating generation may clear the busy state; a newer export on the
      // replacement project must keep its own busy state.
      if (isProjectGenerationCurrent(projectLifecycle.generation, generation)) {
        setExporting(false)
      }
    }
  }

  /** R16: capture the current rig pose as a saved camera (persistent, undoable). */
  const handleCaptureNamedCamera = (replace: boolean): void => {
    const state = viewportRef.current?.getCameraState() ?? null
    if (state === null) {
      setStatus('No viewport camera to capture')
      return
    }
    const cameras = namedCameras(document)
    const existingId = replace ? selectedNamedCameraId : null
    if (replace && (existingId === null || !cameras.some((c) => c.id === existingId))) {
      setStatus('Choose a saved camera to replace')
      return
    }
    if (
      replace &&
      existingId !== null &&
      cameras.find((camera) => camera.id === existingId)?.locked === true
    ) {
      setStatus('Unlock the camera before replacing it')
      return
    }
    const command = planCameraCapture(cameras, state, {
      ...(existingId !== null ? { cameraId: existingId } : {}),
      name: namedCameraName,
    })
    const result = session.withHistoryLabel(replace ? 'Replace camera' : 'Capture camera', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [command],
    }))
    if (result.ok) {
      setSelectedNamedCameraId(command.cameraId)
      setNamedCameraName('')
      setStatus(
        replace
          ? `Replaced camera ${command.name ?? command.cameraId}`
          : `Saved camera ${command.name ?? command.cameraId}`,
      )
    } else {
      setStatus(result.issues[0]?.message ?? 'Camera capture failed')
    }
  }

  /** R16: recall a saved camera into the rig (transient; document/selection untouched). */
  const handleRecallNamedCamera = (cameraId: string): void => {
    const record = namedCameras(document).find((c) => c.id === cameraId)
    if (record === undefined) return
    const result = liveApi.cameraView({ baseRevision: session.revision, cameraId })
    if (result.ok !== true) {
      setStatus(typeof result.message === 'string' ? result.message : 'Camera recall failed')
      return
    }
    setSelectedNamedCameraId(cameraId)
    setOrbitPivotPicked(false)
    setStatus(`Camera ${record.name}`)
  }

  /**
   * R08: toggle the selected camera as startup (persistent, undoable).
   * Selecting the current startup camera again clears it to legacy startup.
   */
  const handleToggleStartupCamera = (): void => {
    if (selectedNamedCameraId === null) return
    const isStartup =
      document.presentation?.defaultCameraId === selectedNamedCameraId
    const result = session.withHistoryLabel(isStartup ? 'Clear startup camera' : 'Set startup camera', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [planSetStartupCamera(isStartup ? null : selectedNamedCameraId)],
    }))
    if (result.ok) {
      setStatus(isStartup ? 'Cleared startup camera' : 'Set startup camera')
    } else {
      setStatus(result.issues[0]?.message ?? 'Startup camera failed')
    }
  }

  /**
   * FL8.4: choose (or clear) the selected camera as the explicit output
   * camera, independent from the startup camera (persistent, undoable).
   */
  const handleToggleOutputCamera = (): void => {
    if (selectedNamedCameraId === null) return
    const isOutput = selectedOutputCameraId === selectedNamedCameraId
    const result = session.withHistoryLabel(isOutput ? 'Clear output camera' : 'Set output camera', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [planSetOutputCamera(isOutput ? null : selectedNamedCameraId)],
    }))
    if (result.ok) {
      setStatus(isOutput ? 'Cleared output camera' : 'Set output camera')
    } else {
      setStatus(result.issues[0]?.message ?? 'Output camera failed')
    }
  }

  /** FL8.4: toggle the selected camera's authored lock (one undo step). */
  const handleToggleCameraLock = (): void => {
    if (selectedNamedCamera === undefined) return
    const locked = selectedNamedCamera.locked === true
    const result = session.withHistoryLabel(locked ? 'Unlock camera' : 'Lock camera', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [planCameraLock(selectedNamedCamera, !locked)],
    }))
    if (result.ok) {
      setStatus(
        locked
          ? `Unlocked camera ${selectedNamedCamera.name}`
          : `Locked camera ${selectedNamedCamera.name}`,
      )
    } else {
      setStatus(result.issues[0]?.message ?? 'Camera lock failed')
    }
  }

  /** FL8.4: commit the inspector draft as one undoable replace. */
  const handleApplyCameraInspector = (): void => {
    if (selectedNamedCamera === undefined || cameraInspectorDraft === null) {
      return
    }
    const planned = planCameraInspectorSave(
      selectedNamedCamera,
      cameraInspectorDraft,
    )
    if (!planned.ok) {
      setStatus(planned.error)
      return
    }
    const result = session.withHistoryLabel('Update camera', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [planned.command],
    }))
    if (result.ok) {
      setStatus(`Updated camera ${selectedNamedCamera.name}`)
    } else {
      setStatus(result.issues[0]?.message ?? 'Camera update failed')
    }
  }

  const updateCameraInspectorDraft = (
    patch: Partial<CameraInspectorDraft>,
  ): void => {
    setCameraInspectorDraft((current) =>
      current === null ? current : { ...current, ...patch },
    )
  }

  const handleDetachCameraBinding = (): void => {
    if (selectedNamedCamera === undefined) return
    if (session.isEditing) {
      setStatus('Finish the active edit before detaching the camera binding')
      return
    }
    const frame =
      activeClip === null
        ? 0
        : Math.min(
            Math.max(
              Math.round(animationWorkspace.getSnapshot().frame),
              0,
            ),
            activeClip.endFrame,
          )
    const applied = session.apply(
      detachCameraBindingEdit(selectedNamedCamera.id, {
        ...(activeClip === null ? {} : { clipId: activeClip.id }),
        frame,
      }),
      'Detach camera binding',
    )
    setStatus(
      applied
        ? `Detached camera ${selectedNamedCamera.name} at frame ${frame}`
        : 'Camera binding unchanged',
    )
  }

  /**
   * FL8.11: apply the ride (attachment) and/or aim binding from the inspector
   * as one undoable edit. Offsets are derived in their declared spaces when
   * left blank, preserving the current world pose; both node fields blank
   * detaches explicitly at the current frame.
   */
  const handleApplyCameraBinding = (): void => {
    if (selectedNamedCamera === undefined || cameraInspectorDraft === null) {
      return
    }
    if (selectedNamedCamera.locked === true) {
      setStatus('Unlock the camera before editing its node binding')
      return
    }
    if (animationWorkspace.getSnapshot().playing) {
      setStatus('Pause playback before editing the camera binding')
      return
    }
    if (session.isEditing) {
      setStatus('Finish the active edit before changing the camera binding')
      return
    }
    const planned = planCameraBindingDraft(cameraInspectorDraft)
    if (!planned.ok) {
      setStatus(planned.error)
      return
    }
    const frame = activeClip === null
      ? 0
      : Math.min(
          Math.max(Math.round(animationWorkspace.getSnapshot().frame), 0),
          activeClip.endFrame,
        )
    const clipId = activeClip?.id
    const applied = session.apply(
      planned.binding === null
        ? detachCameraBindingEdit(selectedNamedCamera.id, {
            ...(clipId === undefined ? {} : { clipId }),
            frame,
          })
        : bindCameraToNodesEdit(selectedNamedCamera.id, {
            ...planned.binding,
            ...(clipId === undefined ? {} : { clipId }),
            frame,
          }),
      'Update camera binding',
    )
    setStatus(
      applied
        ? planned.binding === null
          ? `Detached camera ${selectedNamedCamera.name} at frame ${frame}`
          : `Updated camera ${selectedNamedCamera.name} binding at frame ${frame} · 1 undo step`
        : 'Camera binding unchanged',
    )
  }

  /** FL8.5: live draft preview keeps inspector fields in step with the rig. */
  const handleViewportCameraChange = (): void => {
    const pivot = viewportRef.current?.getOrbitPivot() ?? null
    setOrbitPivotPicked(pivot?.picked ?? false)
    if (cameraPilotRef.current === null) return
    const state = viewportRef.current?.getCameraState() ?? null
    if (state === null) return
    setCameraInspectorDraft((current) =>
      current === null
        ? current
        : cameraInspectorDraftFromPose(state, current),
    )
  }

  const handleViewportCameraSpeedChange = (speed: number): void => {
    setCameraMoveSpeed(speed)
  }

  /** FL8.6: collapsible clean output monitor, frozen current view fallback. */
  const handleToggleOutputMonitor = (): void => {
    if (!outputMonitorOpen && outputCameraIdOf(document) === null) {
      setOutputMonitorViewportPose(viewportRef.current?.getShotCamera() ?? null)
    }
    setOutputMonitorOpen((current) => !current)
  }

  const handleCaptureOutputMonitorView = (): void => {
    const pose = viewportRef.current?.getShotCamera() ?? null
    setOutputMonitorViewportPose(pose)
    setStatus(
      pose === null
        ? 'No viewport camera to capture'
        : 'Monitor view captured from the current editor camera',
    )
  }

  /** FL8.6: select a saved camera from its viewport helper frustum/handle. */
  const handleSelectHelperCamera = (cameraId: string): void => {
    const record = namedCameras(document).find((camera) => camera.id === cameraId)
    if (record === undefined) return
    setSelectedNamedCameraId(cameraId)
    setStatus(`Selected camera ${record.name}`)
  }

  /**
   * FL8.6: commit one target-handle drag as a single undoable save-camera
   * replace. Rejects stale revisions/generations, locked cameras and active
   * edits without touching the document.
   */
  const handleCameraTargetDragEnd = (
    drag: ViewportCameraHelperTargetDrag,
  ): void => {
    const record = namedCameras(document).find(
      (camera) => camera.id === drag.cameraId,
    )
    const block = cameraTargetEditBlock({
      cameraMode: cameraHelpersMode && editorMode === 'object',
      helpersVisible: effectiveViewportHelpersVisible,
      record,
      sessionIsEditing: session.isEditing || paintStrokeRef.current !== null,
      baselineRevision: drag.baselineRevision,
      currentRevision: session.revision,
      baselineGeneration: drag.baselineGeneration,
      currentGeneration: projectLifecycle.generation,
    })
    if (block !== null) {
      const message =
        block === 'camera-locked'
          ? `Unlock the camera before moving ${record?.name ?? 'its'} target`
          : block === 'stale-revision'
            ? 'Project changed during the camera target drag · edit not applied'
            : block === 'editing'
              ? 'Finish the current edit before moving the camera target'
              : block === 'camera-missing'
                ? 'That saved camera no longer exists'
                : 'Camera helpers are not active for editing'
      setStatus(message)
      return
    }
    const target = drag.target
    if (
      ![target.x, target.y, target.z].every(Number.isFinite) ||
      Math.hypot(
        target.x - record!.position.x,
        target.y - record!.position.y,
        target.z - record!.position.z,
      ) <= 1e-9
    ) {
      setStatus('Camera target must be finite and differ from its position')
      return
    }
    const draft = cameraInspectorDraftFromRecord(record!)
    const planned = planCameraInspectorSave(record!, {
      ...draft,
      targetX: String(target.x),
      targetY: String(target.y),
      targetZ: String(target.z),
    })
    if (!planned.ok) {
      setStatus(planned.error)
      return
    }
    const result = session.withHistoryLabel('Move camera target', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: drag.baselineRevision,
      commands: [planned.command],
    }))
    if (!result.ok) {
      setStatus(result.issues[0]?.message ?? 'Camera target edit failed')
      return
    }
    setStatus(
      `Moved target of camera ${record!.name} · 1 undo step`,
    )
  }

  const viewportCameraHelpers = useMemo<ViewportCameraHelpers>(
    () => ({
      cameras: namedCameras(document),
      selectedCameraId: selectedNamedCameraId,
      outputCameraId: selectedOutputCameraId,
      cameraMode:
        cameraHelpersMode &&
        editorMode === 'object' &&
        effectiveViewportHelpersVisible,
      onSelectCamera: (cameraId) => handleSelectHelperCamera(cameraId),
      onTargetDragEnd: (drag) => handleCameraTargetDragEnd(drag),
      ...(editorMode === 'animate' &&
      flythroughEditing &&
      flythroughPoints.length >= 2
        ? {
            path: {
              points: flythroughPoints,
              closed: flythroughClosed,
              selectedIndex: flythroughSelectedPoint,
              editable: true,
              onSelectPoint: (index: number) =>
                setFlythroughSelectedPoint(index),
              onMovePoint: (index: number, point: Vec3) =>
                handleCameraPathMovePoint(index, point),
            },
          }
        : {}),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      document,
      selectedNamedCameraId,
      selectedOutputCameraId,
      cameraHelpersMode,
      editorMode,
      effectiveViewportHelpersVisible,
      session.revision,
      projectLifecycle.generation,
      flythroughEditing,
      flythroughPoints,
      flythroughClosed,
      flythroughSelectedPoint,
    ],
  )

  const handleStartCameraPilot = (): void => {
    if (cameraPilot !== null) return
    if (session.isEditing || paintStrokeRef.current !== null) {
      setStatus('Finish the current edit before piloting a camera')
      return
    }
    if (selectedNamedCamera === undefined) {
      setStatus('Select a saved camera to pilot')
      return
    }
    if (selectedNamedCamera.locked === true) {
      setStatus('Unlock the camera before piloting it')
      return
    }
    const rig = viewportRef.current?.captureRigSnapshot() ?? null
    if (rig === null) {
      setStatus('No viewport camera to pilot')
      return
    }
    const record = selectedNamedCamera
    const snapshot: CameraPilotEditorSnapshot = {
      rig,
      selectedNamedCameraId,
      namedCameraName,
      cameraInspectorDraft:
        cameraInspectorDraft === null ? null : { ...cameraInspectorDraft },
      interactionMode,
      cameraView,
      editorMode,
      transformTool,
      animateTool,
      setPivotEnabled,
      attachPending,
      animationEditSubmode,
      shapePointEditing,
      autoJoinOnPull,
      selectedPartIds: [...selectedPartIds],
      selectedGroupId,
      selectedFaceIds: [...selectedFaceIds],
      selectedCornerIds: [...selectedCornerIds],
      paintTool,
      selectedPointLightId,
    }
    viewportRef.current?.setCameraState(cameraPoseFromRecord(record))
    setInteractionMode('fly')
    setCameraInspectorDraft(cameraInspectorDraftFromRecord(record))
    setOrbitPivotPicked(false)
    setCameraPilot({
      cameraId: record.id,
      cameraName: record.name,
      baselineRevision: session.revision,
      generation: projectLifecycle.generation,
      snapshot,
    })
    setStatus(`Piloting ${record.name} · draft · Apply or Esc to cancel`)
  }

  /** FL8.5: Apply the pilot draft as one undoable save-camera replace. */
  const handleApplyCameraPilot = (): void => {
    const pilot = cameraPilot
    if (pilot === null) return
    const state = viewportRef.current?.getCameraState() ?? null
    if (state === null) {
      setStatus('No viewport camera to apply')
      return
    }
    const currentRecord = namedCameras(document).find(
      (camera) => camera.id === pilot.cameraId,
    )
    const planned = planCameraPilotApply({
      record: currentRecord,
      draft: state,
      baselineRevision: pilot.baselineRevision,
      currentRevision: session.revision,
      baselineGeneration: pilot.generation,
      currentGeneration: projectLifecycle.generation,
      sessionIsEditing: session.isEditing || paintStrokeRef.current !== null,
    })
    if (!planned.ok) {
      setStatus(planned.message)
      return
    }
    const result = session.withHistoryLabel('Apply camera pilot', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: pilot.baselineRevision,
      commands: [planned.command],
    }))
    if (!result.ok) {
      setStatus(result.issues[0]?.message ?? 'Camera apply failed')
      return
    }
    viewportRef.current?.stopCameraFlyMotion()
    setCameraPilot(null)
    setInteractionMode(pilot.snapshot.interactionMode)
    setSelectedNamedCameraId(pilot.cameraId)
    setCameraMoveSpeed(viewportRef.current?.getMoveSpeed() ?? cameraMoveSpeed)
    setStatus(
      `Applied camera ${currentRecord?.name ?? pilot.cameraName} · 1 undo step`,
    )
  }

  /** FL8.5: Cancel restores the exact pre-pilot rig and editor state. */
  const handleCancelCameraPilot = (): void => {
    const pilot = cameraPilot
    if (pilot === null) return
    viewportRef.current?.stopCameraFlyMotion()
    viewportRef.current?.cancelOrbitPivotPick()
    viewportRef.current?.restoreRigSnapshot(pilot.snapshot.rig)
    const s = pilot.snapshot
    setSelectedNamedCameraId(s.selectedNamedCameraId)
    setNamedCameraName(s.namedCameraName)
    setCameraInspectorDraft(
      s.cameraInspectorDraft === null ? null : { ...s.cameraInspectorDraft },
    )
    setInteractionMode(s.interactionMode)
    setCameraView(s.cameraView)
    applyWorkspaceAction({ type: 'restore-editor-mode', editorMode: s.editorMode })
    setTransformTool(s.transformTool)
    setAnimateTool(s.animateTool)
    setSetPivotEnabled(s.setPivotEnabled)
    setAttachPending(s.attachPending)
    animationEditModeRef.current = { submode: s.animationEditSubmode }
    setAnimationEditMode({ submode: s.animationEditSubmode })
    setShapePointEditing(s.shapePointEditing)
    setAutoJoinOnPull(s.autoJoinOnPull)
    setSelectedPartIds([...s.selectedPartIds])
    setSelectedGroupId(s.selectedGroupId)
    setSelectedFaceIds([...s.selectedFaceIds])
    setSelectedCornerIds([...s.selectedCornerIds])
    setPaintTool(s.paintTool)
    setSelectedPointLightId(s.selectedPointLightId)
    setOrbitPivotPicked(viewportRef.current?.getOrbitPivot()?.picked ?? false)
    setCameraMoveSpeed(viewportRef.current?.getMoveSpeed() ?? cameraMoveSpeed)
    setCameraPilot(null)
    setStatus('Pilot cancelled · previous view restored')
  }
  const cancelCameraPilotRef = useRef<() => void>(() => {})
  cancelCameraPilotRef.current = handleCancelCameraPilot

  const handleAdjustCameraSpeed = (direction: -1 | 1): void => {
    const next = viewportRef.current?.adjustMoveSpeed(direction)
    if (next === undefined) return
    setCameraMoveSpeed(next)
    setStatus(`Camera speed ${next.toFixed(2)}×`)
  }

  const handleFocusSelectionFromCamera = (): void => {
    if (primaryPartId === null && selectedGroupId === null) {
      setStatus('Select a part or group to focus')
      return
    }
    viewportRef.current?.focusSelection()
    setOrbitPivotPicked(false)
    setStatus('Focused selection · orbit pivot at selection centre')
  }

  const handleBeginOrbitPivotPick = (): void => {
    viewportRef.current?.beginOrbitPivotPick()
    setStatus('Click a part to pick the orbit pivot · Esc cancels')
  }

  const handleOrbitPivotPicked = (
    pivot: Vec3 | null,
    partId: string | null,
  ): void => {
    if (pivot === null) {
      setStatus('Orbit pivot pick cancelled')
      return
    }
    setOrbitPivotPicked(true)
    setStatus(
      `Orbit pivot picked${partId === null ? '' : ` on ${partId}`} · orbit now rotates around it`,
    )
  }

  const handleClearOrbitPivot = (): void => {
    viewportRef.current?.clearOrbitPivot()
    setOrbitPivotPicked(false)
    setStatus('Orbit pivot follows the look target')
  }

  useEffect(() => {
    if (cameraPilot === null) return
    if (cameraPilot.generation === projectLifecycle.generation) return
    viewportRef.current?.stopCameraFlyMotion()
    setCameraPilot(null)
    setStatus('Pilot cancelled · project changed')
  }, [cameraPilot, projectLifecycle.generation])

  useEffect(() => {
    if (cameraPilot === null) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        isTextTarget(event.target) ||
        turntableOpen ||
        gifOpen ||
        glbExportSnapshot !== null ||
        dirtyReplacement !== null ||
        addOpen ||
        session.isEditing ||
        paintStrokeRef.current !== null ||
        sidebarDragRef.current !== null ||
        lightGesture.activeOwner !== null ||
        simplifyPreview !== null ||
        cutFacePreview !== null ||
        bevelPreview !== null ||
        renamingId !== null ||
        viewportRef.current?.isCameraInteractionActive() === true
      ) {
        return
      }
      event.preventDefault()
      cancelCameraPilotRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    cameraPilot,
    turntableOpen,
    gifOpen,
    glbExportSnapshot,
    dirtyReplacement,
    addOpen,
    session.isEditing,
    simplifyPreview,
    cutFacePreview,
    bevelPreview,
    renamingId,
    lightGesture,
  ])

  /** R16: remove the selected saved camera (persistent, undoable). */
  const handleRemoveNamedCamera = (): void => {
    if (selectedNamedCameraId === null) return
    const result = session.withHistoryLabel('Remove camera', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [planCameraRemove(selectedNamedCameraId)],
    }))
    if (result.ok) {
      setSelectedNamedCameraId(null)
      setStatus('Removed saved camera')
    } else {
      setStatus(result.issues[0]?.message ?? 'Camera remove failed')
    }
  }

  const handleOpenTurntable = (): void => {
    setExportError(null)
    if (session.isEditing || paintStrokeRef.current !== null) {
      setStatus('Finish the current edit before exporting')
      return
    }
    const camera = viewportRef.current?.getCaptureCamera() ?? {
      headingDegrees: 0,
      tiltDegrees: 0,
    }
    setAddOpen(false)
    turntableOpenIdRef.current += 1
    setTurntableSnapshot({
      document: session.document,
      generation: projectLifecycle.generation,
      openId: turntableOpenIdRef.current,
      poseOverrides: new Map(animationWorkspace.getSnapshot().poseOverrides),
      lightSample: turntableLightSample(
        session.document,
        animationWorkspace.getSnapshot(),
      ),
      hiddenPartIds: new Set(hiddenPartIds),
      headingDegrees: camera.headingDegrees,
      tiltDegrees: camera.tiltDegrees,
      ditheredLighting,
    })
    setTurntableOpen(true)
  }

  const handleSaveTurntablePng = async (
    projectName: string,
    bytes: Uint8Array,
  ): Promise<string | null> => {
    if (desktopRuntime) {
      const saved = await saveSpriteSheetPngDesktop(projectName, bytes)
      return saved?.filename ?? null
    }
    const filename = spriteSheetFileName(projectName)
    downloadSpriteSheetPng(bytes, filename)
    return filename
  }

  const isTurntableSnapshotCurrent = (
    snapshot: TurntableDialogSnapshot,
  ): boolean =>
    isOperationCurrent(
      projectLifecycle.generation,
      turntableOpenIdRef.current,
      { generation: snapshot.generation, operationId: snapshot.openId },
    )

  const handleOpenGifExport = (): void => {
    setExportError(null)
    if (session.isEditing || paintStrokeRef.current !== null) {
      setStatus('Finish the current edit before exporting')
      return
    }
    const camera = viewportRef.current?.getCaptureCamera() ?? {
      headingDegrees: 0,
      tiltDegrees: 0,
    }
    const viewportCamera = viewportRef.current?.getShotCamera() ?? null
    setAddOpen(false)
    gifOpenIdRef.current += 1
    setGifSnapshot({
      document: session.document,
      generation: projectLifecycle.generation,
      openId: gifOpenIdRef.current,
      revision: session.revision,
      activeClipId: animationWorkspace.getSnapshot().activeClipId,
      hiddenPartIds: new Set(hiddenPartIds),
      headingDegrees: camera.headingDegrees,
      tiltDegrees: camera.tiltDegrees,
      viewport: viewportCamera,
      ditheredLighting,
      hasStagedPoses: animationWorkspace.getSnapshot().stagedNodeIds.length > 0,
    })
    setGifOpen(true)
  }

  const handleSaveGif = async (
    filename: string,
    bytes: Uint8Array,
  ): Promise<string | null> => {
    const format = gifExportFormatFromFilename(filename)
    if (desktopRuntime) {
      const saved =
        format === 'webm'
          ? await saveWebmFileDesktop(filename, bytes)
          : format === 'webp'
            ? await saveWebpFileDesktop(filename, bytes)
            : format === 'apng'
              ? await saveApngFileDesktop(filename, bytes)
              : await saveGifFileDesktop(filename, bytes)
      return saved?.filename ?? null
    }
    if (format === 'webm') {
      downloadWebm(bytes, filename)
    } else if (format === 'webp') {
      downloadWebp(bytes, filename)
    } else if (format === 'apng') {
      downloadApng(bytes, filename)
    } else {
      downloadGif(bytes, filename)
    }
    return filename
  }

  const isGifSnapshotCurrent = (
    snapshot: GifExportDialogSnapshot,
  ): boolean =>
    isOperationCurrent(
      projectLifecycle.generation,
      gifOpenIdRef.current,
      { generation: snapshot.generation, operationId: snapshot.openId },
    )

  const cancelActiveGestures = (): void => {
    // Invalidate the originating gesture before touching session state so a
    // late pointer release, sample or Escape cannot act on the new project.
    viewportGesture.cancel()
    multiMoveGestureRef.current = null
    // A replacement invalidates any pending sprite-sheet callback from the
    // previous project before the new dialog can be opened.
    turntableOpenIdRef.current += 1
    gifOpenIdRef.current += 1
    setGifOpen(false)
    setGifSnapshot(null)
    // An in-flight Weld belongs to the replaced project: cancel its worker
    // job and invalidate its operation identity so a late completion can
    // never commit (or publish status) against the new project.
    if (weldHandleRef.current !== null) {
      weldHandleRef.current.cancel()
      weldHandleRef.current = null
    }
    weldOperationIdRef.current += 1
    setWeldBusy(false)
    setTurntableOpen(false)
    setTurntableSnapshot(null)
    if (paintStrokeRef.current !== null) {
      const stroke = paintStrokeRef.current
      paintStrokeRef.current = null
      stroke.cancel()
    }
    if (session.isEditing) {
      session.cancel()
    }
    clearShapeDragState()
  }

  // Project-scoped view state, reset by the lifecycle at a successful
  // replacement only — a cancelled picker or invalid candidate must preserve
  // the current project's selection and pending import (see projectLifecycle).
  const resetProjectScopedState = (): void => {
    setSelectedPartIds([])
    setSelectedGroupId(null)
    setSelectedFaceIds([])
    setSelectedCornerIds([])
    setHoveredFace(null)
    setHiddenPartIds(new Set<string>())
    setSoloTarget(null)
    setRestoreHiddenSubset([])
    setLockedPartIds(new Set<string>())
    // Project-owned async feedback and simplify state belong to the replaced
    // project; a late save/export callback is also generation-gated.
    setExportError(null)
    setExporting(false)
    setGlbExportSnapshot(null)
    // A dirty confirmation scoped to the replaced project is over: its
    // dependent save, if any, completes as `stale` in the lifecycle.
    setDirtyReplacement(null)
    setDirtySaveBusy(false)
    setDirtySaveMessage(null)
    // fpi: a replacement ends any recovered-project banner and all cached
    // archive encodings from the replaced project; the writer effect also
    // clears the stored snapshot for the clean replacement.
    if (recoveryTimerRef.current !== null) {
      clearTimeout(recoveryTimerRef.current)
      recoveryTimerRef.current = null
    }
    recoveryCoordinator.clear(browserUnsavedRecoveryStorage())
    setRecoveredBanner(null)
    syncRecoveryDiagnostics()
    setSimplifyOverflow(null)
    setSimplifyPreview(null)
    // Parts disclosure and search belong to the open project; a new document
    // must not inherit stale group ids from the previous one.
    setPartsSearch('')
    setPartsVisibilityFilters(NO_PARTS_VISIBILITY_FILTERS)
    setPartsRevealOverride(null)
    partsRangeAnchorRef.current = null
    revealOverrideAttemptRef.current = null
    preSearchCollapsedRef.current = null
    setCollapsedGroupIds(new Set<string>())
    pendingRevealRef.current = null
    importFrameRef.current = null
    clearAnimateState()
    applyWorkspaceAction({ type: 'project-replaced' })
    // w7v: project replacement ends any temporary lighting preview; the
    // new project's saved rig applies instead.
    setNormalLitPreview(false)
    setAddOpen(false)
    setRenamingId(null)
    setRenameValue('')
    // A successful replacement supersedes any in-flight or paused import;
    // until commit runs this adapter, that pending work stays intact.
    setImporting(false)
    setImportPhase(null)
    setImportError(null)
    setMissingImportFiles([])
    setPendingSimplifyImport(null)
    retainedImportFilesRef.current = []
  }

  // The lifecycle owns replacement ordering; these adapters supply the
  // host-app effects it drives. Refreshed every render like other refs here.
  projectLifecycle.updateAdapters({
    cancelActiveWork: cancelActiveGestures,
    invalidatePinnedWork: () => {
      // The texture link pins its target to the project generation
      // (lowpoly-modler-61z); disconnecting here, after the generation
      // advances and before the new document publishes, means a late frame
      // can neither commit into nor report status over the replacement.
      if (asepriteTargetRef.current !== null) {
        handleDisconnectAseprite()
      }
    },
    notifyProjectChanged: (generation, projectName) => {
      const sceneClient = desktopSceneRef.current
      // The lifecycle swallows failures: the ordinary editor remains usable
      // if the scene bridge is offline.
      return sceneClient?.projectChanged(generation, projectName)
    },
    resetProjectScopedState,
  })

  /** Commit a prepared candidate, reporting through the shared status line. */
  const commitPreparedReplacement = (
    prepared: PreparedProjectReplacement,
    kind: PendingDirtyReplacement['kind'],
    pendingToken?: string,
  ): boolean => {
    try {
      const outcome = projectLifecycle.commitPreparedReplacement(prepared)
      const starterMeta = prepared.document.assetExtras?.starter
      const starterId = starterMeta !== null && typeof starterMeta === 'object' && !Array.isArray(starterMeta)
        ? (starterMeta as Record<string, unknown>).id
        : null
      setStarterSurfaceOpen(false)
      setStarterGuideOpen(isStarterId(starterId) && !skipStarterGuide)
      if (desktopRuntime) {
        setDesktopDestination(pendingToken)
      }
      setStatus(
        kind === 'open'
          ? `Opened ${outcome.filename} · fresh edit history`
          : 'New session ready · fresh edit history',
      )
      return true
    } catch (error) {
      setFileError(
        error instanceof Error ? error.message : 'Could not replace project',
      )
      setStatus(
        kind === 'open'
          ? 'Open failed · current project preserved'
          : 'New session failed · current project preserved',
      )
      return false
    }
  }

  /**
   * Gate a prepared replacement on the saved snapshot. Clean projects
   * commit immediately through the lifecycle; dirty ones pause on the
   * Save / Discard / Cancel confirmation scoped to the current snapshot.
   * The candidate was validated before this point, so cancelling the
   * picker or failing validation never reaches the dialog.
   */
  const offerReplacement = (
    prepared: PreparedProjectReplacement,
    kind: PendingDirtyReplacement['kind'],
    pendingToken?: string,
  ): void => {
    const gate = projectLifecycle.gateReplacement()
    if (gate.status === 'clean') {
      commitPreparedReplacement(prepared, kind, pendingToken)
      return
    }
    setDirtyReplacement({ prepared, kind, pendingToken, confirmation: gate.confirmation })
    setDirtySaveBusy(false)
    setDirtySaveMessage(null)
    setStatus('Unsaved changes · confirm replacement')
  }

  /** Finish the paused replacement and close its confirmation dialog. */
  const finishDirtyReplacement = (pending: PendingDirtyReplacement): void => {
    if (commitPreparedReplacement(pending.prepared, pending.kind, pending.pendingToken)) {
      setDirtyReplacement(null)
      setDirtySaveBusy(false)
      setDirtySaveMessage(null)
    }
  }

  /**
   * Re-scope the paused confirmation to the current committed snapshot.
   * Used whenever the snapshot moved under the dialog — an edit arrived
   * while it was open or while its dependent save was pending — so the
   * next Discard is a fresh decision about the current work.
   */
  const refreshDirtyConfirmation = (
    pending: PendingDirtyReplacement,
    message: string,
  ): void => {
    const gate = projectLifecycle.gateReplacement()
    if (gate.status === 'confirmation-required') {
      setDirtyReplacement({ ...pending, confirmation: gate.confirmation })
    }
    setDirtySaveMessage(message)
  }

  const handleDirtyCancel = (): void => {
    if (dirtySaveBusy) {
      return
    }
    if (dirtyReplacement !== null) {
      projectLifecycle.cancelDirtyConfirmation(dirtyReplacement.confirmation)
    }
    setDirtyReplacement(null)
    setDirtySaveBusy(false)
    setDirtySaveMessage(null)
    setStatus('Replacement cancelled · current project preserved')
  }

  const handleDirtyDiscard = (): void => {
    const pending = dirtyReplacement
    if (pending === null || dirtySaveBusy) {
      return
    }
    // Recheck against the live baseline: a save may have cleaned the
    // project since the dialog opened, and a newer edit makes the scoped
    // consent stale and forces a fresh decision instead of committing.
    if (!projectLifecycle.isDirty) {
      finishDirtyReplacement(pending)
      return
    }
    if (projectLifecycle.discardDirtyConfirmation(pending.confirmation)) {
      finishDirtyReplacement(pending)
      return
    }
    refreshDirtyConfirmation(
      pending,
      'Project changed · confirm discarding the newer changes',
    )
  }

  const handleDirtySave = async (): Promise<void> => {
    const pending = dirtyReplacement
    if (pending === null || dirtySaveBusy) {
      return
    }
    if (session.isEditing || paintStrokeRef.current !== null) {
      setDirtySaveMessage('Finish the current edit before saving')
      return
    }
    setDirtySaveBusy(true)
    setDirtySaveMessage(null)
    const outcome = await runProjectSave()
    setDirtySaveBusy(false)

    switch (outcome.status) {
      case 'stale':
        // A replacement superseded this dialog; its reset already closed
        // it, and the outcome must not touch the new project.
        return
      case 'saved':
        if (!projectLifecycle.isDirty) {
          finishDirtyReplacement(pending)
          return
        }
        // An edit committed during the save is not part of the saved
        // snapshot: it stays dirty and needs a fresh decision.
        refreshDirtyConfirmation(
          pending,
          `${savedStatusMessage(outcome)} · confirm replacement`,
        )
        return
      case 'cancelled':
        // Baseline kept and the dependent replacement does not proceed;
        // the dialog stays so the user can retry, discard, or cancel.
        refreshDirtyConfirmation(
          pending,
          'Save cancelled · unsaved changes kept',
        )
        return
      case 'failed':
        refreshDirtyConfirmation(
          pending,
          `Save failed · ${
            outcome.error instanceof Error
              ? outcome.error.message
              : 'unsaved changes kept'
          }`,
        )
        return
      case 'already-pending':
        setDirtySaveMessage('A save is already in progress')
        return
    }
  }

  const runOpenProject = async (
    open: () => Promise<(OpenedProjectFile & { pendingToken?: string }) | null>,
  ): Promise<void> => {
    setFileError(null)
    // The lifecycle prepares and validates the candidate; only a clean
    // project commits immediately, a dirty one pauses for confirmation.
    // Cancelled and superseded picks change nothing.
    let pendingToken: string | undefined
    const outcome = await projectLifecycle.prepareOpenFromPicker(async () => {
      const picked = await open()
      pendingToken = picked?.pendingToken
      return picked
    })
    switch (outcome.status) {
      case 'prepared':
        offerReplacement(outcome.prepared, 'open', pendingToken)
        break
      case 'failed':
        setFileError(
          outcome.error instanceof Error
            ? outcome.error.message
            : 'Could not open project file',
        )
        setStatus('Open failed · current project preserved')
        break
      default:
        break
    }
  }

  const handleOpenProjectClick = (): void => {
    setFileError(null)
    if (desktopRuntime) {
      void runOpenProject(openProjectFileDesktop)
      return
    }
    projectFileInputRef.current?.click()
  }

  const handleNewSessionClick = (): void => {
    setFileError(null)
    // New shares Open's boundary and dirty gate: the fresh document is
    // validated first, then a clean project commits immediately or a
    // dirty one pauses for Save / Discard / Cancel. Both commit through
    // the lifecycle, which supersedes any in-flight open or import only
    // once the replacement actually commits.
    let prepared: PreparedProjectReplacement
    try {
      prepared = projectLifecycle.prepareNewProject()
    } catch (error) {
      setFileError(
        error instanceof Error ? error.message : 'Could not start a new session',
      )
      setStatus('New session failed · current project preserved')
      return
    }
    offerReplacement(prepared, 'new')
  }

  const handleStartStarter = (starter: StarterId): void => {
    setFileError(null)
    try {
      const prepared = projectLifecycle.prepareNewProject(() => createStarterDocument(starter))
      setStarterSurfaceOpen(false)
      offerReplacement(prepared, 'new')
    } catch (error) {
      setFileError(error instanceof Error ? error.message : 'Could not prepare this starter')
      setStatus('Starter unavailable · current project preserved')
    }
  }

  // R4: panel picker (browser file input decoded in the panel) reports the
  // chosen source here; the live document is never touched until creation.
  const handlePickRigProjectSource = (source: ProjectDocument | null): void => {
    setRigProjectSourceDocument(source)
    setRigProjectClipIds([])
    setRigProjectLibraryClipIds([])
    setRigProjectIncludeReferenceGeometry(false)
    if (source !== null) {
      setStatus(`Rig source "${source.name}" selected · Create project from rig to use it`)
    }
  }

  // R4 desktop: native picker (unstaged, so the active project destination
  // is untouched), decoded/validated as a rig source. Cancel/failure keeps
  // the current project and any previously chosen source unchanged.
  const handlePickRigProjectSourceNative = async (): Promise<void> => {
    try {
      const picked = await pickProjectFileBytesDesktop(false)
      if (picked === null) {
        setStatus('Rig source pick cancelled · current project unchanged')
        return
      }
      const source = decodeRigProjectSource(picked.bytes, decodeProjectArchive)
      handlePickRigProjectSource(source)
    } catch (error) {
      setFileError(error instanceof Error ? error.message : 'Could not pick rig source')
      setStatus('Rig source pick failed · current project preserved')
    }
  }

  // S2: persistent skins win; transient two-joint rows otherwise (read-only).
  const skinPreviewTarget = useMemo(
    () => resolveSkinPreviewTarget(document, selectedNodeId),
    [document, selectedNodeId],
  )
  useEffect(() => {
    setSkinPreviewFrame(animation.frame)
    setSkinPreviewVisible(true)
  }, [activeClip?.id, skinPreviewTarget.partId, session.generation]) // eslint-disable-line react-hooks/exhaustive-deps
  const handleCancelSkinPreview = (): void => {
    setSkinPreviewVisible(false)
    setStatus('Skin preview closed · project unchanged')
  }

  // S3: bind-space host. Target = selected skinned part (first-skinned fallback).
  const bindSpaceTarget = useMemo(
    () => resolveBindSpaceTarget(document, selectedNodeId),
    [document, selectedNodeId],
  )
  useEffect(() => { setBindSpacePlan(null) }, [bindSpaceTarget.partId])
  const handleBindSpaceModeChange = (next: SkinEditSpaceMode): void => {
    const transition = bindSpaceModeTransition(next)
    setEditSpaceMode(transition.mode)
    if (transition.dropPlan) {
      setBindSpacePlan(null)
      setStatus('Posed preview · pending bind-space edit discarded · project unchanged')
    } else {
      setStatus('Bind-space editing · rest positions author the bind pose, not the posed preview')
    }
  }
  const handleAuthorBindSpaceEdit = (edit: { vertexId: string; position: { x: number; y: number; z: number } }): void => {
    if (bindSpaceTarget.partId === null) {
      setStatus(bindSpaceTarget.reason ?? 'Bind-space editing unavailable · no skinned part')
      return
    }
    const plan = buildBindSpaceDraftPlan(document, bindSpaceTarget.partId, edit, editSpaceMode)
    setBindSpacePlan(plan)
    setStatus(plan.ok
      ? `Bind-space preview ready: ${edit.vertexId} → (${edit.position.x}, ${edit.position.y}, ${edit.position.z}) · not applied yet`
      : `Bind-space edit refused: ${plan.errors.join('; ')} · project unchanged`)
  }
  const handleApplyBindSpacePlan = (plan: BindSpaceEditPlan): void => {
    applyAction(() => {
      const result = commitBindSpacePlan(session, plan)
      setBindSpacePlan(null)
      if (result.error !== null) throw new Error(result.error)
      setStatus(result.status)
    }, 'Bind-space edit')
  }
  const handleCancelBindSpacePlan = (): void => {
    setBindSpacePlan(null)
    setStatus('Bind-space edit cancelled · project unchanged')
  }

  // W1: skinned target (selected wins, first-skinned fallback), segments from
  // rest joints, locks/mirror from explicit transient text state.
  const weightTarget = useMemo(
    () => resolveWeightAuthoringTarget(document, selectedNodeId, {
      selectedPartIds, selectedCornerIds,
      transientVertexIds: weightTransientVertexIds,
    }),
    [document, selectedNodeId, selectedPartIds, selectedCornerIds, weightTransientVertexIds],
  )
  // Reset transient W1 selection + locks + mirror on target-part / project
  // change so stale ids/channels/mirror from another part can never author
  // weights. Render-phase reset clears host state synchronously before the
  // remounted panel renders (no stale-prop frame); the effect below is a
  // belt-and-braces re-clear for any post-commit path.
  const weightTargetPartId = weightTarget.partId
  const weightResetScope = `${projectGeneration}:${weightTarget.partId ?? 'none'}`
  const [weightResetKey, setWeightResetKey] = useState(weightResetScope)
  if (weightResetKey !== weightResetScope) {
    setWeightResetKey(weightResetScope)
    setWeightTransientVertexIds([])
    setWeightVertexRangeText('')
    setWeightVertexIdsText('')
    setWeightLockedText('')
    setWeightLockedChannelsText('')
    setWeightMirrorPairsText('')
    setWeightMirrorBindingText('')
  }
  useEffect(() => {
    setWeightTransientVertexIds([])
    setWeightVertexRangeText('')
    setWeightVertexIdsText('')
    setWeightLockedText('')
    setWeightLockedChannelsText('')
    setWeightMirrorPairsText('')
    setWeightMirrorBindingText('')
  }, [weightTargetPartId, projectGeneration])
  useEffect(() => {
    setWeightTransientVertexIds((current) =>
      pruneWeightTransientSelection(current, weightTarget.allVertexIds) as string[],
    )
  }, [weightTarget.allVertexIds])
  const weightLockedChannels = useMemo(
    () => parseLockedChannelsText(weightLockedChannelsText),
    [weightLockedChannelsText],
  )
  const weightVertexRange = useMemo(
    () => parseWeightVertexRange(weightVertexRangeText, weightTarget.allVertexIds),
    [weightVertexRangeText, weightTarget.allVertexIds],
  )
  const handleWeightSelectAllVertices = (): void => {
    setWeightTransientVertexIds([...selectAllWeightVertices(document, weightTarget.partId)])
  }
  const handleWeightSelectRange = (): void => {
    if (weightVertexRange.error !== null) {
      setStatus(`Weight vertex range refused: ${weightVertexRange.error} · project unchanged`)
      return
    }
    setWeightTransientVertexIds([...weightVertexRange.vertexIds])
  }
  const handleWeightSelectIdsFromText = (): void => {
    const parsed = parseWeightVertexSelection(weightVertexIdsText, weightTarget.allVertexIds)
    setWeightTransientVertexIds([...parsed.vertexIds])
    if (parsed.unknownIds.length > 0) {
      setStatus(`Weight vertex selection ignored unknown id(s): ${parsed.unknownIds.join(', ')}`)
    }
  }
  const weightMirrorPairs = useMemo(
    () => parseMirrorPairsText(weightMirrorPairsText),
    [weightMirrorPairsText],
  )
  const weightMirrorBindingMap = useMemo(
    () => parseMirrorBindingMapText(weightMirrorBindingText),
    [weightMirrorBindingText],
  )
  const weightDisabledReason = weightAuthoringDisabledReason({
    target: weightTarget,
    playing: animation.playing,
    isEditing: session.isEditing,
    lockedPartIds,
  })
  const handleWeightApplyEdit = (edit: Parameters<typeof commitWeightEdit>[1], label: string): void => {
    applyAction(() => {
      const result = commitWeightEdit(session, edit, label)
      if (result.error !== null) throw new Error(result.error)
      setStatus(result.status)
    }, label)
  }
  const handleWeightCancel = (): void => {
    setStatus(weightCancelStatus())
  }

  // A2: bounded review of the active clip; generation guard discards stale runs.
  const handleRunAnimatedClearance = (): void => {
    const runId = clearanceRunRef.current + 1
    clearanceRunRef.current = runId
    const generation = `${projectGeneration}:${session.revision}:${activeClip?.id ?? 'none'}:${runId}`
    const result: ClearanceRunResult = runClearanceReviewForApp(
      document, activeClip, generation,
      () => clearanceRunRef.current === runId,
    )
    if (clearanceRunRef.current !== runId) {
      setAnimatedClearanceStatus('Animated clearance result discarded (stale generation)')
      return
    }
    if (result.kind === 'review') setAnimatedClearanceReview(result.review)
    else if (result.kind !== 'stale') setAnimatedClearanceReview(null)
    setAnimatedClearanceStatus(clearanceRunStatus(result))
  }
  const handleClearanceJumpToFrame = (
    frame: number, partIds: readonly string[], faceIds: readonly string[],
  ): void => {
    const plan = planClearanceJump(document, activeClip, frame, partIds, faceIds)
    animationWorkspace.pause()
    animationWorkspace.setFrame(plan.frame)
    setSelectedPartIds([...plan.selectedPartIds])
    setSelectedGroupId(null)
    setSelectedFaceIds([...plan.selectedFaceIds])
    setSelectedCornerIds([])
    setStatus(
      `Clearance jump · frame ${plan.frame}: ${plan.selectedPartIds.join(' + ') || 'no affected parts'}`,
    )
  }
  useEffect(() => {
    clearanceRunRef.current += 1
    setAnimatedClearanceReview(null)
    setAnimatedClearanceStatus(null)
  }, [projectGeneration, activeClip?.id, session.revision]) // eslint-disable-line react-hooks/exhaustive-deps

  // Overlay creation choke point (phase-2b recheck): every App path that
  // materializes viewport overlays — run and row-select alike — goes
  // through here: build, assert editor-only flags, and strip for
  // capture/delivery (asserted empty). Real capture paths build their
  // own DocumentScene from the document snapshot and never consume these.
  const buildEditorDiagnosticOverlays = (
    events: readonly DiagnosticEventRow[],
    selectedKeys: readonly string[],
  ): DiagnosticOverlayDescriptor[] => {
    const overlays = buildDiagnosticOverlays(events, selectedKeys)
    assertNoOverlayLeakage(overlays)
    if (stripOverlaysForCapture(overlays).length !== 0 || stripOverlaysForDelivery(overlays).length !== 0) {
      throw new Error('diagnostic overlays leaked into capture/delivery path')
    }
    return overlays
  }

  // G3: scoped diagnostics run (posed + fragile stages) for the active
  // clip sampled across its range, or the rest pose without a clip.
  // Generation-guarded like clearance above; the G1 posed cache is shared
  // session-wide across both stages and frames.
  const handleRunDiagnostics = (request: DiagnosticsExposureRequest): void => {
    const runId = diagnosticsRunRef.current + 1
    diagnosticsRunRef.current = runId
    try {
      const result = runDiagnosticsExposure(
        document,
        { ...request, revision: session.revision, annotations: diagnosticAnnotations },
        {
          cache: diagnosticsCache,
          posedCache: diagnosticsPosedCache,
          expectedRevision: session.revision,
          isCurrent: () => diagnosticsRunRef.current === runId,
        },
      )
      if (diagnosticsRunRef.current !== runId) {
        setDiagnosticsStatus('Diagnostics result discarded (stale generation)')
        return
      }
      const overlays = buildEditorDiagnosticOverlays(result.events, selectedDiagnosticKeys)
      setDiagnosticsRun(result)
      setDiagnosticsRequest(request)
      setDiagnosticOverlays(overlays)
      setDiagnosticsStatus(
        `Diagnostics ${result.coverage.status} · ${result.totalEvents} event(s)`
        + `${result.suppressedEvents > 0 ? ` (${result.suppressedEvents} suppressed by budget)` : ''}`
        + `${result.expiredAnnotations.length > 0 ? ` · ${result.expiredAnnotations.length} expired annotation(s)` : ''}`
        + `${result.cacheHit ? ' · cached' : ''}`,
      )
    } catch (error) {
      if (diagnosticsRunRef.current !== runId) {
        setDiagnosticsStatus('Diagnostics result discarded (stale generation)')
        return
      }
      setDiagnosticsStatus(
        `Diagnostics failed: ${error instanceof Error ? error.message : 'unknown error'} · project unchanged`,
      )
    }
  }
  const handleRunDiagnosticsUi = (): void => {
    const frames = activeClip !== null
      ? ((): number[] => {
          const end = activeClip.endFrame
          const step = end <= 120 ? 1 : Math.ceil(end / 120)
          const sampled: number[] = []
          for (let frame = 0; frame < end; frame += step) sampled.push(frame)
          if (sampled[sampled.length - 1] !== end) sampled.push(end)
          return sampled
        })()
      : undefined
    const viewportPose = selectedOutputCameraId === null
      ? viewportRef.current?.getShotCamera() ?? null
      : null
    const camera = selectedOutputCameraId !== null
      // Phase-2b recheck: with a clip active the named camera must resolve
      // through its animated lane at each sample frame (G2 forwards
      // `animated` only when set); at rest it stays a static camera.
      ? {
          kind: 'named',
          cameraId: selectedOutputCameraId,
          ...(activeClip !== null ? { animated: true } : {}),
        } as const
      : viewportPose !== null
        ? { kind: 'pose', shotId: 'viewport-camera', pose: viewportPose } as const
        : null
    handleRunDiagnostics({
      revision: session.revision,
      clipId: activeClip?.id ?? null,
      ...(frames !== undefined ? { frames } : {}),
      width: 512,
      height: 512,
      ...(camera !== null ? { cameras: [camera] } : { includeFragile: false }),
    })
  }
  const handleDiagnosticsJump = (target: DiagnosticJumpTarget): void => {
    const clip = target.clipId !== null
      ? document.clips.find((candidate) => candidate.id === target.clipId) ?? activeClip
      : activeClip
    if (target.clipId !== null && animation.activeClipId !== target.clipId) {
      animationWorkspace.setActiveClip(target.clipId)
    }
    const plan = planClearanceJump(document, clip, target.frame ?? 0, target.partIds, target.faceIds)
    animationWorkspace.pause()
    if (target.frame !== null) animationWorkspace.setFrame(plan.frame)
    setSelectedPartIds([...plan.selectedPartIds])
    setSelectedGroupId(null)
    setSelectedFaceIds([...plan.selectedFaceIds])
    setSelectedCornerIds([])
    setSelectedDiagnosticKeys([target.eventKey])
    setStatus(
      `Diagnostics jump · ${target.kind} ${target.frame === null ? 'rest' : `frame ${plan.frame}`}: ${plan.selectedPartIds.join(' + ') || 'no affected parts'}`,
    )
  }
  const handleDiagnosticsSelect = (event: DiagnosticEventRow): void => {
    const plan = planClearanceJump(document, activeClip, event.worstFrame ?? 0, event.partIds, event.faceIds)
    setSelectedPartIds([...plan.selectedPartIds])
    setSelectedGroupId(null)
    setSelectedFaceIds([...plan.selectedFaceIds])
    setSelectedCornerIds([])
    setSelectedDiagnosticKeys([event.key])
    setDiagnosticOverlays(buildEditorDiagnosticOverlays(diagnosticsRun?.events ?? [], [event.key]))
  }
  const handleDiagnosticsIsolate = (target: { isolateNodeIds: readonly string[]; frame: number | null; eventKey: string }): void => {
    // No general isolate mode exists in App (rig isolation only); mirror
    // the intersection-focus pattern: select + frame the affected parts.
    handleDiagnosticsJump({
      kind: 'worst', clipId: activeClip?.id ?? null, frame: target.frame,
      partIds: [...target.isolateNodeIds], faceIds: [],
      cameraId: null, shotKey: null, witnessPoint: null, eventKey: target.eventKey,
    })
    viewportRef.current?.framePartIds(target.isolateNodeIds)
  }
  const handleDiagnosticsRerun = (event: DiagnosticEventRow): void => {
    if (diagnosticsRequest === null) {
      setDiagnosticsStatus('Diagnostics rerun unavailable: no previous run to narrow')
      return
    }
    handleRunDiagnostics(buildRerunRequest(diagnosticsRequest, event))
  }
  const handleDiagnosticsAnnotate = (event: DiagnosticEventRow): void => {
    try {
      const annotation = createDiagnosticIntentAnnotation(document, {
        id: `diag-intent-${event.key}`,
        reason: `Marked intentional in diagnostics panel (class ${event.class})`,
        revision: session.revision,
        issueKey: event.key,
        partIds: event.partIds,
        classes: [event.class],
      })
      setDiagnosticAnnotations((current) => [
        ...current.filter((candidate) => candidate.id !== annotation.id),
        annotation,
      ])
      setStatus('Intent annotation saved — rerun diagnostics to apply; it expires on topology change')
    } catch (error) {
      setStatus(
        `Intent annotation refused: ${error instanceof Error ? error.message : 'unknown error'} · project unchanged`,
      )
    }
  }
  useEffect(() => {
    diagnosticsRunRef.current += 1
    setDiagnosticsRun(null)
    setDiagnosticsStatus(null)
    setDiagnosticsRequest(null)
    setDiagnosticOverlays(null)
    setSelectedDiagnosticKeys([])
  }, [projectGeneration, activeClip?.id, session.revision]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setDiagnosticAnnotations([])
  }, [projectGeneration, activeClip?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // R4 follow-up: one undoable edit removing rig reference geometry;
  // no-op (project unchanged) when none present.
  const handleRemoveRigReferenceGeometry = (): void => {
    const count = document.parts.filter(isRigReferencePart).length
    if (count === 0) {
      setStatus('No rig reference geometry to remove · project unchanged')
      return
    }
    applyAction(() => {
      const applied = session.apply((current) => removeRigReferenceGeometry(current))
      setStatus(
        applied
          ? `Removed ${count} rig reference geometry part(s) · Cmd/Ctrl+Z to undo`
          : 'Rig reference geometry unchanged',
      )
    }, 'Remove rig reference geometry')
  }

  const handleCancelRigProject = (): void => {
    setRigProjectSourceDocument(null)
    setRigProjectClipIds([])
    setRigProjectLibraryClipIds([])
    setRigProjectIncludeReferenceGeometry(false)
    setStatus('Rig project creation cancelled · current project unchanged')
  }

  // R4: build the candidate first (validation failures preserve the live
  // project), then go through the guarded replacement lifecycle so a dirty
  // project still gets the Save / Discard / Cancel confirmation.
  const handleCreateRigProject = (
    source: ProjectDocument,
    options: CreateRigProjectOptions,
  ): void => {
    setFileError(null)
    let prepared: PreparedProjectReplacement
    try {
      const next = createProjectFromRig(source, options)
      prepared = projectLifecycle.prepareReplacement({ filename: '', document: next })
    } catch (error) {
      setFileError(error instanceof Error ? error.message : 'Could not create project from rig')
      setStatus('Rig project failed · current project preserved')
      return
    }
    setStatus(`Creating project from rig "${source.sharedRig?.exportNamespace ?? source.name}"…`)
    offerReplacement(prepared, 'new')
  }

  // Clear the picked source + choices once a replacement actually commits
  // (generation advances); a cancelled dirty gate keeps them for retry.
  const rigSourceGenerationRef = useRef(projectLifecycle.generation)
  useEffect(() => {
    if (rigSourceGenerationRef.current === projectLifecycle.generation) return
    rigSourceGenerationRef.current = projectLifecycle.generation
    setRigProjectSourceDocument(null)
    setRigProjectClipIds([])
    setRigProjectLibraryClipIds([])
    setRigProjectIncludeReferenceGeometry(false)
  }, [projectLifecycle.generation])

  const handleDeclareRigSlot = (slot: SharedRigSlot): void => {
    applyAction(() => {
      const applied = session.apply(declareRigSlotEdit(slot))
      setStatus(
        applied
          ? `Rig slot "${slot.id}" declared on "${slot.anchorBinding}" · Cmd/Ctrl+Z to undo`
          : `Rig slot "${slot.id}" unchanged`,
      )
    }, 'Declare rig slot')
  }

  // R5: decode My Props into swap sources once Animate is shown. Keyed by
  // entry id+revision signature so a refresh with unchanged entries (or a
  // cancelled load) never loops; per-entry failures surface, never mutate.
  useEffect(() => {
    if (editorMode !== 'animate') return
    const signature = myProps.entries
      .map((entry) => `${entry.id}:${entry.revision ?? 0}`)
      .join('|')
    if (rigReplacementSourcesSignatureRef.current === signature) return
    rigReplacementSourcesSignatureRef.current = signature
    let cancelled = false
    void Promise.allSettled(
      myProps.entries.map((entry) => myProps.load(entry.id)),
    ).then((results) => {
      if (cancelled) return
      const loaded: RigComponentReplacementSource[] = []
      let firstError: string | null = null
      results.forEach((result, index) => {
        const entry = myProps.entries[index]
        if (result.status === 'fulfilled') {
          loaded.push({
            id: entry.id,
            name: entry.name,
            kind: 'prop',
            ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
            document: result.value,
          })
        } else if (firstError === null) {
          firstError =
            result.reason instanceof Error
              ? result.reason.message
              : 'A My Props source could not be loaded'
        }
      })
      setRigReplacementPropSources(loaded)
      setRigReplacementSourceError(firstError)
    })
    return () => {
      cancelled = true
      if (rigReplacementSourcesSignatureRef.current === signature) {
        rigReplacementSourcesSignatureRef.current = null
      }
    }
  }, [editorMode, myProps.entries, myProps.load])

  const rigReplacementPreferredSlotId = useMemo(
    () => preferredRigSlotIdForSelection(document, selectedNodeId),
    [document, selectedNodeId],
  )
  const rigReplacementSources = useMemo(
    () =>
      buildRigComponentReplacementSources({
        hostDocument: document,
        propSources: rigReplacementPropSources,
        projectSource:
          rigProjectSourceDocument === null
            ? null
            : {
                id: rigProjectSourceDocument.id,
                name: rigProjectSourceDocument.name,
                kind: 'project' as const,
                document: rigProjectSourceDocument,
              },
      }),
    [document, rigReplacementPropSources, rigProjectSourceDocument],
  )

  // R5: one session.apply of the planner edit (one undo step). The edit is
  // rebuilt here from the LIVE session/source pins (never the panel's
  // possibly-stale snapshot): stale host revision/generation, source
  // identity/revision or host/source content fingerprints reject atomically
  // inside applyComponentReplacement. applyAction surfaces errors with no
  // mutation.
  const handleApplyRigComponentReplacement = (
    _panelEdit: ReturnType<typeof componentReplacementEdit>,
    plan: ComponentReplacementPlan,
  ): void => {
    const liveCtx = rigComponentReplacementLiveContext({
      plan,
      revision: session.revision,
      generation: session.generation,
      sources: rigReplacementSources,
    })
    if (liveCtx === null) {
      setStatus(
        `Rigid component replacement in slot "${plan.slotId}" blocked: stale source — source "${plan.sourceIdentity.sourceId}" is no longer available · current project unchanged`,
      )
      return
    }
    applyAction(() => {
      const applied = session.apply(componentReplacementEdit(plan, liveCtx))
      if (applied) {
        setRigReplacementApplyCount((count) => count + 1)
        setStatus(
          `Rigid component replaced in slot "${plan.slotId}" · ${plan.coverage.hostKeyCount} host key(s) preserved · Cmd/Ctrl+Z to undo`,
        )
      } else {
        setStatus(`Rigid component replacement in slot "${plan.slotId}" unchanged`)
      }
    }, 'Replace rigid component')
  }

  // R5 cancel: the panel owns/clears its preview; the document is untouched.
  const handleCancelRigComponentReplacement = (): void => {
    setStatus('Component replacement preview cancelled · current project unchanged')
  }

  // S1: apply the dry-run skeletal plan as one undoable edit; the edit
  // rechecks root/mapped groups against the live document at apply time.
  const handleApplySkeletalPlan = (plan: SkeletalConversionPlan): void => {
    if (!plan.ok || plan.definition === null) {
      const first = plan.diagnostics.find((d) => d.severity === 'error')
      setStatus(
        `Skeletal conversion blocked: ${first?.message ?? 'plan has blocking diagnostics'} · current project unchanged`,
      )
      return
    }
    applyAction(() => {
      const applied = session.apply(skeletalPlanSessionEdit(plan))
      setStatus(
        applied
          ? `Skeletal profile applied (${plan.mapping.length} joint(s)) · Cmd/Ctrl+Z to undo`
          : 'Skeletal profile unchanged',
      )
    }, 'Apply skeletal profile')
  }

  // R6: resolve a delivery-check target (node id, clip id, or rig binding
  // name) to the live selection without closing the export dialog.
  const handleFocusDeliveryTarget = (targetId: string, issueId: string): void => {
    const clip = document.clips.find((candidate) => candidate.id === targetId)
    const bindingGroupId = document.sharedRig?.controls.find(
      (control) => control.bindingName === targetId,
    )?.groupId
    const nodeId =
      bindingGroupId ??
      (clip !== undefined
        ? (clip.tracks.find((track) =>
            document.groups.some((group) => group.id === track.nodeId) ||
            document.parts.some((part) => part.id === track.nodeId),
          )?.nodeId ?? null)
        : targetId)
    if (clip !== undefined) {
      animationWorkspace.setActiveClip(clip.id)
    }
    if (nodeId !== null && document.groups.some((group) => group.id === nodeId)) {
      selectGroupOnly(nodeId)
      revealNodeInPartsTree('group', nodeId)
    } else if (nodeId !== null && document.parts.some((part) => part.id === nodeId)) {
      selectOnly(nodeId)
      revealNodeInPartsTree('part', nodeId)
    }
    const node = nodeId === null ? null
      : document.groups.find((group) => group.id === nodeId) ??
        document.parts.find((part) => part.id === nodeId) ?? null
    setStatus(
      node !== null
        ? `Delivery issue ${issueId}: selected ${node.name}${clip !== undefined ? ` · clip ${clip.name} active` : ''}`
        : clip !== undefined
          ? `Delivery issue ${issueId}: clip ${clip.name} active · no track target to select`
          : `Delivery issue ${issueId}: "${targetId}" is not in this project`,
    )
  }

  // A1: one undoable bake through the session; status echoes the outcome.
  const poseMotionDisabledReason =
    (session.isEditing ? 'Finish the current edit before baking pose motion.' : null) ??
    (animation.playing ? 'Pause playback before baking pose motion.' : null) ??
    selectedNodeRigReason ??
    (animation.activeClipId === null ? 'Select or create a clip before pose-motion authoring.' : null) ??
    undefined
  const handlePoseMotionBake = (edit: (document: ProjectDocument) => ProjectDocument, label: string): void => {
    applyAction(() => {
      const applied = session.apply(edit)
      setStatus(applied ? `${label} · Cmd/Ctrl+Z to undo` : 'Pose motion bake unchanged · no keys written')
    }, label)
  }

  const handleProjectFileChange = (
    event: ChangeEvent<HTMLInputElement>,
  ): void => {
    const input = event.currentTarget
    const file = input.files?.[0] ?? null
    input.value = ''
    if (file === null) {
      return
    }
    void runOpenProject(() => openProjectFile(file))
  }

  const handleImportModelClick = (): void => {
    setPendingSimplifyImport(null)
    importFileInputRef.current?.click()
  }

  type SuccessfulImportPlan = Extract<PlanImportedModelResult, { ok: true }>

  /**
   * Commit a planned candidate as exactly one undo step. The plan already
   * contains the appended import and, when enabled, its simplify/pack result,
   * so Undo removes both together.
   */
  const finishImportedModel = (
    model: ImportedModel,
    plan: SuccessfulImportPlan,
  ): boolean => {
    let applied = false
    try {
      applied = session.apply(() => plan.document, `Import ${model.groups.find((group) => group.id === model.rootGroupId)?.name ?? 'model'}`)
    } catch (error) {
      setImportError(
        error instanceof Error ? error.message : 'Could not import the model',
      )
      setStatus('Import failed · current project preserved')
      return false
    }

    if (!applied) {
      setStatus('Import produced no changes · project preserved')
      return false
    }

    const rootGroup = model.groups.find(
      (group) => group.id === model.rootGroupId,
    )
    const selection = importedSelection(model)
    const faceCount = importedFaceCount(plan.document, model)
    const warningCount = model.warnings.length
    const simplifyNote =
      plan.simplified && plan.report !== null
        ? ` · simplified to ${plan.report.width}x${plan.report.height} sheet` +
          (plan.merge === null
            ? ''
            : ` · removed ${plan.merge.removedFaces} face${
                plan.merge.removedFaces === 1 ? '' : 's'
              }`)
        : ''

    setSelectedGroupId(selection.groupId)
    setSelectedPartIds(selection.partId === null ? [] : [selection.partId])
    setSelectedFaceIds([])
    setSelectedCornerIds([])
    setHoveredFace(null)
    applyWorkspaceAction({ type: 'restore-editor-mode', editorMode: 'object' })
    setAddOpen(false)
    setRenamingId(null)
    setRenameValue('')
    importFrameRef.current = model.parts.map((part) => part.id)
    setStatus(
      `Imported ${rootGroup?.name ?? 'model'} · ${model.parts.length} part${
        model.parts.length === 1 ? '' : 's'
      } · ${faceCount} face${faceCount === 1 ? '' : 's'}${simplifyNote}${
        warningCount > 0
          ? ` · ${warningCount} warning${warningCount === 1 ? '' : 's'}`
          : ''
      } · Cmd/Ctrl+Z to undo`,
    )
    return true
  }

  const simplifyImportFailureMessage = (
    failure: PackTextureSheetFailure,
  ): string =>
    `${failure.message} The current project, history and selection are unchanged. ` +
    'Retry with smaller solid islands, reduce scope, or import without Simplify on Import.'

  const handleImportWithoutSimplify = (): void => {
    const pending = pendingSimplifyImport
    if (pending === null) {
      return
    }
    if (session.isEditing || paintStrokeRef.current !== null) {
      setStatus('Finish the current edit before importing')
      return
    }

    try {
      const plan = planImportedModel({
        document: session.document,
        model: pending.model,
        simplifyOnImport: false,
      })
      if (!plan.ok) {
        setPendingSimplifyImport({
          model: pending.model,
          failure: plan.failure,
        })
        setImportError(simplifyImportFailureMessage(plan.failure))
        return
      }

      setImportError(null)
      setPendingSimplifyImport(null)
      finishImportedModel(pending.model, plan)
    } catch (error) {
      setImportError(
        error instanceof Error ? error.message : 'Could not import the model',
      )
    }
  }

  const handleRetrySimplifyImport = (solidIslandSize: number): void => {
    const pending = pendingSimplifyImport
    if (pending === null) {
      return
    }
    if (session.isEditing || paintStrokeRef.current !== null) {
      setStatus('Finish the current edit before importing')
      return
    }

    try {
      const plan = planImportedModel({
        document: session.document,
        model: pending.model,
        simplifyOnImport: true,
        packOptions: { solidIslandSize },
      })
      if (!plan.ok) {
        setPendingSimplifyImport({
          model: pending.model,
          failure: plan.failure,
        })
        setImportError(simplifyImportFailureMessage(plan.failure))
        return
      }

      setImportError(null)
      setPendingSimplifyImport(null)
      finishImportedModel(pending.model, plan)
    } catch (error) {
      setImportError(
        error instanceof Error ? error.message : 'Could not import the model',
      )
    }
  }

  const handleImportFileChange = async (
    event: ChangeEvent<HTMLInputElement>,
  ): Promise<void> => {
    const input = event.currentTarget
    const selected = Array.from(input.files ?? [])
    input.value = ''
    if (mcpImportPickRef.current !== null) {
      const resolvePick = mcpImportPickRef.current
      mcpImportPickRef.current = null
      resolvePick(selected)
      return
    }
    if (selected.length === 0) {
      return
    }

    if (session.isEditing || paintStrokeRef.current !== null) {
      setStatus('Finish the current edit before importing')
      return
    }

    const files =
      missingImportFiles.length > 0
        ? mergeCompanionSelection(retainedImportFilesRef.current, selected)
        : selected
    const requestId = projectLifecycle.beginFileRequest()
    const startDocument = session.document
    const startRevision = session.revision

    setImportError(null)
    setMissingImportFiles([])
    setPendingSimplifyImport(null)
    setImporting(true)
    setImportPhase('validating')
    setStatus('Importing model · checking files')

    let result: Awaited<ReturnType<typeof importModelFiles>>
    try {
      result = await importModelFiles(files, {
        idPrefix: createNodeId('import'),
        onProgress: (phase) => {
          if (!projectLifecycle.isFileRequestCurrent(requestId)) {
            return
          }
          setImportPhase(phase)
          setStatus(`Importing model · ${importPhaseLabels[phase].toLowerCase()}`)
        },
      })
    } catch (error) {
      if (!projectLifecycle.isFileRequestCurrent(requestId)) {
        return
      }
      setImporting(false)
      setImportPhase(null)
      retainedImportFilesRef.current = []
      setImportError(
        error instanceof Error ? error.message : 'Could not import the model',
      )
      setStatus('Import failed · current project preserved')
      return
    }

    // A newer Open or Import owns the UI and the scene now.
    if (!projectLifecycle.isFileRequestCurrent(requestId)) {
      return
    }

    if (!result.ok) {
      const missing = result.missingResources
      retainedImportFilesRef.current = missing.length > 0 ? files : []
      setImporting(false)
      setImportPhase(null)
      setMissingImportFiles(missing)
      setImportError(importFailureMessage(result.errors, missing))
      setStatus(
        missing.length > 0
          ? 'Import paused · add the named companion files'
          : 'Import failed · current project preserved',
      )
      return
    }

    if (
      !canApplyImportedModel({
        requestId,
        latestRequestId: projectLifecycle.currentFileRequestId,
        startRevision,
        currentRevision: session.revision,
        startDocument,
        currentDocument: session.document,
        isEditing: session.isEditing,
      })
    ) {
      setImporting(false)
      setImportPhase(null)
      retainedImportFilesRef.current = []
      setStatus('Import superseded · current project preserved')
      return
    }

    let plan: PlanImportedModelResult
    try {
      plan = planImportedModel({
        document: session.document,
        model: result.model,
        simplifyOnImport,
      })
    } catch (error) {
      setImporting(false)
      setImportPhase(null)
      retainedImportFilesRef.current = []
      setImportError(
        error instanceof Error ? error.message : 'Could not import the model',
      )
      setStatus('Import failed · current project preserved')
      return
    }

    setImporting(false)
    setImportPhase(null)
    retainedImportFilesRef.current = []

    if (!plan.ok) {
      // Atomic failure: no session.apply ran, so the open project, history,
      // selection and existing textures are untouched.
      setPendingSimplifyImport({
        model: result.model,
        failure: plan.failure,
      })
      setImportError(simplifyImportFailureMessage(plan.failure))
      setStatus(
        plan.failure.code === 'overflow'
          ? 'Import paused · simplify sheet overflow · choose a retry'
          : 'Import paused · simplify could not pack · choose a retry',
      )
      return
    }

    setImportError(null)
    setMissingImportFiles([])
    setPendingSimplifyImport(null)
    finishImportedModel(result.model, plan)
  }

  const startRename = (part: PartRecord): void => {
    renameSettledRef.current = false
    renameCancelledRef.current = false
    setRenamingId(part.id)
    setRenameValue(part.name)
  }

  const cancelRename = (): void => {
    renameSettledRef.current = true
    renameCancelledRef.current = true
    setRenamingId(null)
    setRenameValue('')
  }

  const commitRename = (): void => {
    if (renameSettledRef.current) {
      return
    }
    renameSettledRef.current = true

    const nodeId = renamingId
    if (nodeId === null) {
      setRenameValue('')
      return
    }

    const name = renameValue.trim()
    setRenamingId(null)
    setRenameValue('')

    if (name.length === 0) {
      setStatus('Part name cannot be empty')
      return
    }

    applyAction(() => {
      const applied = session.apply(renameNodeEdit(nodeId, name))
      setStatus(applied ? `Renamed part to ${name}` : 'Part name unchanged')
    }, 'Rename node')
  }

  const handleGroup = (): void => {
    applyAction(() => {
      if (!canGroup) {
        setStatus(
          groupBlockReason ?? 'Select two or more sibling parts to group',
        )
        return
      }

      const name = nextGroupName(document.groups)
      const groupId = createNodeId('group')
      const applied = session.apply(
        groupSiblingsEdit(selectedPartIds, {
          id: groupId,
          name,
        }),
      )
      if (applied) {
        setSelectedGroupId(groupId)
        setSelectedPartIds([])
        setSelectedFaceIds([])
        setStatus(`Grouped parts as ${name} · group selected`)

        // Reveal the new group row like an explicit Reveal request: clear a
        // filter that hides the grouped parts, expand the ancestors the
        // siblings had in the pre-group document, then scroll to the group.
        if (partsSearchActive) {
          applyPartsSearch('')
        }
        setCollapsedGroupIds((current) =>
          expandAncestorsForNodeIds(current, document, [selectedPartIds[0]]),
        )
        pendingRevealRef.current = { kind: 'group', id: groupId }
        setRevealRequest((current) => current + 1)
      } else {
        setStatus('Group unchanged')
      }
    }, 'Group parts')
  }

  // X7: staged join preview — probing builds and discards the joined
  // document; the session only changes on Apply (existing action below).
  const joinPartsProbe = useMemo(
    () =>
      joinPartsPreview !== null
        ? probeJoinParts(document, {
            partIds: joinPartsPreview.partIds,
            destinationId: joinPartsPreview.destinationId,
            viewState: partViewState,
          })
        : null,
    [document, joinPartsPreview, partViewState],
  )

  const handleOpenJoinPartsPreview = (): void => {
    if (joinDestinationPart === null) {
      return
    }
    setJoinPartsPreview({
      partIds: [...selectedPartIds],
      destinationId: joinDestinationPart.id,
      revision: session.revision,
    })
    setStatus('Join preview · review the affected parts, then Apply or Cancel')
  }

  const handleCancelJoinPartsPreview = (): void => {
    setJoinPartsPreview(null)
    setStatus('Join preview cancelled · no parts changed')
  }

  const handleJoinParts = (): void => {
    const result = session.withHistoryLabel('Join parts', () => runJoinPartsAction({
      session,
      partIds: selectedPartIds,
      destinationId: joinDestinationPart?.id ?? null,
      viewState: partViewState,
    }))

    // 15i: pin the outcome to this selection+destination so a rejection
    // stays beside Join Parts; a success changes the selection, which
    // retires the pinned outcome and leaves the shared status line.
    setJoinOutcome({
      signature: `${selectedPartIds.join('\u0000')}|${joinDestinationPart?.id ?? ''}`,
      tone: result.applied ? 'success' : 'error',
      message: result.status,
    })

    if (result.applied && result.destinationId !== null) {
      const destinationId = result.destinationId
      setSelectedGroupId(null)
      setSelectedPartIds([destinationId])
      setJoinDestinationId(destinationId)
      setSelectedFaceIds([])
      setSelectedCornerIds([])
      setHoveredFace(null)

      // The join can remove the row from a filtered tree, so reveal the
      // surviving destination exactly like an explicit Reveal request.
      if (partsSearchActive) {
        applyPartsSearch('')
      }
      setCollapsedGroupIds((current) =>
        expandAncestorsForNodeIds(current, document, [destinationId]),
      )
      pendingRevealRef.current = { kind: 'part', id: destinationId }
      setRevealRequest((current) => current + 1)
    }

    setStatus(result.status)
  }

  const handleCancelWeld = (): void => {
    weldHandleRef.current?.cancel()
  }

  /**
   * Fuse the selected sibling parts into the Weld destination through the
   * worker pipeline. The action captures the operation identity, project
   * generation, session revision and selection at invocation and re-verifies
   * them before its single commit; a replacement, selection change or
   * cancellation discards the prepared result without touching the document.
   */
  const handleWeldParts = async (): Promise<void> => {
    // 15i: outcomes pin to the selection+destination they ran against so a
    // failure/cancellation stays beside Weld (see joinOutcome).
    const weldSignature = `${selectedPartIds.join('\u0000')}|${weldDestinationPart?.id ?? ''}`
    if (weldHandleRef.current !== null) {
      const message = 'Weld already running · Cancel Weld to stop it'
      setWeldOutcome({ signature: weldSignature, tone: 'error', message })
      setStatus(message)
      return
    }
    const destinationId = weldDestinationPart?.id ?? null
    if (destinationId === null) {
      const message = weldPartsBlockReason ?? 'Choose a destination part'
      setWeldOutcome({ signature: weldSignature, tone: 'error', message })
      setStatus(message)
      return
    }

    const selectionAtStart = [...selectedPartIds]
    const generation = projectLifecycle.generation
    const operationId = weldOperationIdRef.current + 1
    weldOperationIdRef.current = operationId
    const handle = startWeldPartsAction({
      session,
      partIds: selectionAtStart,
      destinationId,
      viewState: partViewState,
      getViewState: () => partViewStateRef.current,
      operationId,
      projectGeneration: generation,
      getProjectGeneration: () => projectLifecycle.generation,
      isCurrent: () =>
        isOperationCurrent(
          projectLifecycle.generation,
          weldOperationIdRef.current,
          { generation, operationId },
        ) &&
        weldSelectedPartIdsRef.current.length === selectionAtStart.length &&
        weldSelectedPartIdsRef.current.every(
          (partId, index) => partId === selectionAtStart[index],
        ),
    })
    weldHandleRef.current = handle
    setWeldBusy(true)
    const busyMessage = `Welding ${selectionAtStart.length} parts into ${
      weldDestinationPart?.name ?? 'the destination'
    }…`
    setWeldOutcome({ signature: weldSignature, tone: 'busy', message: busyMessage })
    setStatus(busyMessage)

    const result = await handle.promise
    if (weldHandleRef.current === handle) {
      weldHandleRef.current = null
      setWeldBusy(false)
    }
    // A project replacement owns the status surface now; a late Weld outcome
    // for the old project must not publish over the new project's feedback.
    if (
      !isOperationCurrent(projectLifecycle.generation, weldOperationIdRef.current, {
        generation,
        operationId,
      })
    ) {
      return
    }

    if (result.applied && result.destinationId !== null) {
      const weldedDestinationId = result.destinationId
      setSelectedGroupId(null)
      setSelectedPartIds([weldedDestinationId])
      setWeldDestinationId(weldedDestinationId)
      setJoinDestinationId(weldedDestinationId)
      // The fused mesh has new face/vertex ids: clear stale Shape picks.
      setSelectedFaceIds([])
      setSelectedCornerIds([])
      setHoveredFace(null)

      // Reveal the surviving destination like an explicit Reveal request,
      // using the pre-weld document captured by this render.
      if (partsSearchActive) {
        applyPartsSearch('')
      }
      setCollapsedGroupIds((current) =>
        expandAncestorsForNodeIds(current, document, [weldedDestinationId]),
      )
      pendingRevealRef.current = { kind: 'part', id: weldedDestinationId }
      setRevealRequest((current) => current + 1)
    }

    setWeldOutcome({
      signature: weldSignature,
      tone:
        result.kind === 'applied'
          ? 'success'
          : result.kind === 'cancelled'
            ? 'cancelled'
            : 'error',
      message: result.status,
    })
    setStatus(result.status)
  }

  /**
   * On-demand read-only intersection check. The query owns all pair semantics;
   * this handler only chooses the scope and publishes the mapped feedback.
   */
  const handleCheckIntersections = (scope: IntersectionCheckScope): void => {
    if (scope === 'selection' && selectedPartIds.length === 0) {
      setStatus('Select one or more parts to check intersections')
      return
    }

    try {
      const query =
        scope === 'selection'
          ? { kind: 'intersections' as const, nodeIds: [...selectedPartIds] }
          : { kind: 'intersections' as const }
      const first = liveApi.inspectDetails(query)
      if (first.kind !== 'intersections') {
        return
      }

      // Walk the shared cursor so the feedback covers every pair page, not
      // just the first bounded page.
      let result: IntersectionsInspectionResult = first
      const items: SceneInspectionIntersection[] = [...result.items]
      while (result.nextCursor !== null) {
        const page = liveApi.inspectDetails({
          ...query,
          cursor: result.nextCursor,
        })
        if (page.kind !== 'intersections') {
          break
        }
        result = page
        items.push(...page.items)
      }

      const feedback = buildIntersectionFeedback(
        { ...result, items, nextCursor: null },
        document.parts,
        scope,
      )
      setIntersectionFeedback(feedback)
      setFocusedIntersectionPairId(feedback.pairs[0]?.pairId ?? null)
      setStatus(feedback.status)
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : 'Intersection check failed',
      )
    }
  }

  /** Focus an existing confirmed pair; never transforms or selects the parts. */
  const handleFocusIntersectionPair = (
    pair: IntersectionFeedbackPair,
  ): void => {
    setFocusedIntersectionPairId(pair.pairId)
    viewportRef.current?.framePartIds(pair.partIds)
    setStatus(
      `${pair.label} · ${pair.triangleIntersections} triangle${
        pair.triangleIntersections === 1 ? '' : 's'
      } · ${formatSeparation(pair)}`,
    )
  }

  const handleDuplicate = (): void => {
    applyAction(() => {
      if (primaryPartId === null) {
        return
      }

      let newPartId: string | null = null
      const applied = session.apply((current) => {
        const result = duplicatePart(current, primaryPartId)
        newPartId = result.partId
        return result.document
      })

      if (applied && newPartId !== null) {
        setRepeatRecord((record) =>
          recordRepeatAction(
            record,
            { kind: 'duplicate-part', nodeId: primaryPartId },
            projectLifecycle.generation,
          ),
        )
        setSelectedPartIds([newPartId])
        setSelectedFaceIds([])
        setStatus('Duplicated part')
      }
    }, 'Duplicate part')
  }

  // X9 trial: selection target for duplicate/mirror — a selected group
  // mirrors/duplicates as a subtree, otherwise the primary part.
  const duplicateTargetId = selectedGroupId ?? primaryPartId

  const handleMirror = (axis: MirrorAxis): void => {
    applyAction(() => {
      if (duplicateTargetId === null) {
        return
      }

      let newNodeId: string | null = null
      const applied = session.apply((current) => {
        // Guarded counterpart: rejects locked, keyed and Shared Rig
        // sources instead of silently dropping their animation.
        const result = mirrorCounterpart(current, duplicateTargetId, axis, {
          lockedNodeIds: lockedPartIds,
        })
        newNodeId = result.nodeId
        return result.document
      })

      if (applied && newNodeId !== null) {
        const mirroredId = newNodeId
        if (document.parts.some((part) => part.id === duplicateTargetId)) {
          setSelectedPartIds([mirroredId])
        } else {
          setSelectedGroupId(mirroredId)
        }
        setSelectedFaceIds([])
        setStatus(`Mirrored counterpart across ${axis.toUpperCase()}`)
      }
    }, 'Mirror counterpart')
  }

  const handleDuplicateAlongAxis = (): void => {
    applyAction(() => {
      if (duplicateTargetId === null) {
        return
      }
      const count = Number(duplicateRowCount)
      const spacing = Number(duplicateRowSpacing)
      if (Number.isInteger(count) && count === 1) {
        // Still guard-check (locked/keyed/rig refuse with a reason)…
        duplicateAlongAxis(document, duplicateTargetId, {
          axis: duplicateRowAxis,
          spacing,
          count,
          lockedNodeIds: lockedPartIds,
        })
        setStatus('count 1 = source only, nothing to duplicate')
        return
      }
      let firstCopyId: string | null = null
      const applied = session.apply((current) => {
        const result = duplicateAlongAxis(current, duplicateTargetId, {
          axis: duplicateRowAxis,
          spacing,
          count,
          lockedNodeIds: lockedPartIds,
        })
        firstCopyId = result.copiedRootIds[0] ?? null
        return result.document
      })
      if (applied && firstCopyId !== null) {
        const copyId = firstCopyId
        setRepeatRecord((record) =>
          recordRepeatAction(
            record,
            {
              kind: 'duplicate-along-axis',
              nodeId: duplicateTargetId,
              nodeKind: document.parts.some((part) => part.id === duplicateTargetId)
                ? 'part'
                : 'group',
              axis: duplicateRowAxis,
              spacing,
              count,
            },
            projectLifecycle.generation,
          ),
        )
        if (document.parts.some((part) => part.id === duplicateTargetId)) {
          setSelectedPartIds([copyId])
        } else {
          setSelectedGroupId(copyId)
        }
        setSelectedFaceIds([])
        setStatus(
          `Duplicated along ${duplicateRowAxis.toUpperCase()}: ${count} total (${count - 1} new)`,
        )
      }
    }, 'Duplicate along axis')
  }

  // X6 trial: repeat the recorded allowlisted action on the current
  // selection via the same guards/executors as the original actions.
  // One session.apply per repeat = one undo step. No keyboard shortcut.
  const handleRepeatLast = (): void => {
    const availability = describeRepeatAvailability(repeatRecord, document, {
      selectionNodeId: selectedNodeId,
      viewState: partViewState,
      gestureActive:
        session.isEditing ||
        bevelPreview !== null ||
        transformPosePreview !== null,
    })
    if (!availability.available) {
      setStatus(availability.reason)
      return
    }
    const { targetId, targetKind } = availability
    const action = repeatRecord.action
    if (action === null) {
      return
    }
    applyAction(() => {
      let newNodeId: string | null = null
      const applied = session.apply((current) => {
        const result = executeRepeatAction(
          current,
          action,
          targetId,
          partViewState,
        )
        newNodeId = result.newNodeId
        return result.document
      })
      if (applied && newNodeId !== null) {
        if (action.kind !== 'numeric-move') {
          if (targetKind === 'part') {
            setSelectedPartIds([newNodeId])
          } else {
            setSelectedGroupId(newNodeId)
          }
          setSelectedFaceIds([])
        }
        setStatus(`${availability.label} · Cmd/Ctrl+Z to undo`)
      }
    }, 'Repeat last action')
  }

  const handleDelete = (): void => {
    applyAction(() => {
      if (selectedGroupId !== null) {
        const groupId = selectedGroupId
        const group = document.groups.find(
          (candidate) => candidate.id === groupId,
        )
        if (group === undefined) {
          setStatus('Selected group is no longer available')
          return
        }

        // The shared descendant inventory drives the impact prompt; the
        // empty-only default keeps refusing a keyed, rigged or linked group,
        // while a populated assembly requires an explicit subtree request.
        const inventory = deleteGroupInventory(document, groupId, true)
        const populated =
          inventory.groupIds.length > 1 || inventory.partIds.length > 0
        if (populated) {
          const lockedNodeIds = [
            ...inventory.groupIds,
            ...inventory.partIds,
          ].filter((nodeId) => isPartLocked(nodeId, partViewState))
          if (lockedNodeIds.length > 0) {
            setStatus(
              lockedNodeIds.length === 1
                ? 'Unlock the node inside the group before deleting it'
                : `Unlock ${lockedNodeIds.length} nodes inside the group before deleting`,
            )
            return
          }

          const confirmed = confirmDeleteGroupImpact(
            group.name,
            inventory,
            (message) => window.confirm(message),
          )
          if (!confirmed) {
            setStatus('Delete cancelled')
            return
          }
        }

        // Group deletion goes through the shared policy so a session lock
        // blocks it with no history step; the helper refuses protected
        // references before any change and its message becomes the status.
        const outcome: { block: EditPolicyBlock | null } = { block: null }
        const applied = session.apply((current) => {
          const result = deleteGroupWithPolicy(
            current,
            groupId,
            partViewState,
            { subtree: populated },
          )
          if (!result.ok) {
            outcome.block = result.block
            return current
          }
          return result.value
        })

        if (outcome.block !== null) {
          setStatus(
            outcome.block.partIds.length === 1
              ? 'Unlock the group before deleting it'
              : `Unlock ${outcome.block.partIds.length} locked nodes before deleting`,
          )
          return
        }

        if (applied) {
          setSelectedGroupId(null)
          setSelectedPartIds([])
          setSelectedFaceIds([])
          setStatus(
            populated
              ? `Deleted ${group.name} (${inventory.partIds.length} parts, ${inventory.trackCount} tracks) · Cmd/Ctrl+Z to undo`
              : `Deleted group ${group.name} · Cmd/Ctrl+Z to undo`,
          )
        }
        return
      }

      const partIds = selectedPartIds.filter((partId) =>
        document.parts.some((part) => part.id === partId),
      )
      if (partIds.length === 0) {
        return
      }
      // The shared edit policy resolves the targets against the
      // session's current document inside the apply, so a locked part
      // blocks the whole delete with no history step; returning the
      // current snapshot keeps `apply` a no-op for that case.
      const outcome: { block: EditPolicyBlock | null } = { block: null }
      const applied = session.apply((current) => {
        const result = deletePartsWithPolicy(current, partIds, partViewState)
        if (!result.ok) {
          outcome.block = result.block
          return current
        }
        return result.value
      })

      if (outcome.block !== null) {
        const locked = outcome.block.partIds
        setStatus(
          locked.length === 1
            ? 'Unlock the part before deleting it'
            : `Unlock ${locked.length} locked parts before deleting`,
        )
        return
      }

      if (applied) {
        setSelectedPartIds([])
        setSelectedFaceIds([])
        setStatus(
          partIds.length === 1 ? 'Deleted part' : `Deleted ${partIds.length} parts`,
        )
      }
    }, 'Delete selection')
  }

  const handleDropToGround = (): void => {
    applyAction(() => {
      if (editorMode !== 'object') {
        setStatus('Drop to Ground is available in Build mode')
        return
      }

      const nodeIds =
        selectedGroupId !== null
          ? [selectedGroupId]
          : selectedPartIds.filter((partId) =>
              document.parts.some((part) => part.id === partId),
            )
      if (nodeIds.length === 0) {
        setStatus('Select a part or group to drop to the ground')
        return
      }
      if (selectedGroupId !== null) {
        if (groupHasLockedPart(document, selectedGroupId, partViewState)) {
          setStatus('Group contains a locked part · unlock it before moving')
          return
        }
      } else {
        const blocked = nodeIds.find(
          (partId) => !isPartEditable(partId, partViewState),
        )
        if (blocked !== undefined) {
          setStatus(
            editableBlockReason(blocked, partViewState) ??
              'Part cannot be dropped while protected',
          )
          return
        }
      }

      const dropSkinReason = skinNodeBlockReason(document, nodeIds, 'rest-move')
      if (dropSkinReason !== null) {
        setStatus(dropSkinReason)
        return
      }

      const applied = session.apply((current) =>
        dropNodesToGround(current, nodeIds),
      )
      if (applied) {
        setStatus(
          selectedGroupId !== null
            ? 'Dropped group to the ground · Cmd/Ctrl+Z to undo'
            : `Dropped ${nodeIds.length === 1 ? 'part' : `${nodeIds.length} parts`} to the ground · Cmd/Ctrl+Z to undo`,
        )
      } else {
        setStatus('Selection already rests on the ground')
      }
    }, 'Drop to ground')
  }

  const handleAlign = (axis: 'x' | 'y' | 'z'): void => {
    applyAction(() => {
      if (editorMode !== 'object') {
        setStatus('Align is available in Build mode')
        return
      }

      const nodeIds = selectedPartIds.filter((partId) =>
        document.parts.some((part) => part.id === partId),
      )
      if (selectedGroupId !== null || nodeIds.length < 2) {
        setStatus('Select two or more parts to align')
        return
      }
      const blocked = nodeIds.find(
        (partId) => !isPartEditable(partId, partViewState),
      )
      if (blocked !== undefined) {
        setStatus(
          editableBlockReason(blocked, partViewState) ??
            'Part cannot be aligned while protected',
        )
        return
      }

      const alignSkinReason = skinNodeBlockReason(document, nodeIds, 'rest-move')
      if (alignSkinReason !== null) {
        setStatus(alignSkinReason)
        return
      }

      const anchor = document.parts.find(
        (part) => part.id === nodeIds[nodeIds.length - 1],
      )
      if (anchor === undefined) {
        setStatus('Select two or more parts to align')
        return
      }

      const applied = session.apply(alignPartsToAnchorEdit(nodeIds, axis))
      if (applied) {
        setStatus(
          `Aligned ${nodeIds.length - 1} ${nodeIds.length === 2 ? 'part' : 'parts'} to ${anchor.name} on ${axis.toUpperCase()} · Cmd/Ctrl+Z to undo`,
        )
      } else {
        setStatus(
          `Already aligned to ${anchor.name} on ${axis.toUpperCase()}`,
        )
      }
    }, `Align to ${axis.toUpperCase()} axis`)
  }

  // X8 trial: stage an align/distribute preview (read-only plan, no commit).
  const handleAlignDistributePreview = (
    kind: AlignDistributeKind,
    axis: AlignAxis,
  ): void => {
    applyAction(() => {
      setAlignDistributeAxis(axis)
      if (editorMode !== 'object') {
        setAlignDistributeReason('Align/distribute is available in Build mode')
        return
      }
      if (selectedGroupId !== null) {
        setAlignDistributeReason('Select parts, not a group, to preview')
        return
      }
      const result =
        kind === 'align'
          ? planAlignPreview(document, selectedPartIds, axis, partViewState)
          : planDistributePreview(
              document,
              selectedPartIds,
              axis,
              partViewState,
            )
      if (!result.ok) {
        setAlignDistributePreviewState(null)
        setAlignDistributeReason(result.reason)
        setStatus(result.reason)
        return
      }
      setAlignDistributeReason(null)
      setAlignDistributePreviewState({
        kind,
        axis,
        signature: `${selectedPartIds.join('\u0000')}|${session.revision}`,
      })
    })
  }

  const handleAlignDistributeApply = (): void => {
    applyAction(() => {
      const staged = alignDistributePreviewState
      if (staged === null) {
        return
      }
      // L1: never apply a stale preview. Re-verify the staged signature and
      // the derived plan before committing; surface the specific reason.
      const currentSignature = `${selectedPartIds.join('\u0000')}|${session.revision}`
      setAlignDistributePreviewState(null)
      if (staged.signature !== currentSignature) {
        const reason = 'Preview is stale (selection or scene changed) · preview again to apply'
        setAlignDistributeReason(reason)
        setStatus(reason)
        return
      }
      if (alignDistributePlan === null || !alignDistributePlan.ok) {
        const reason =
          alignDistributePlan !== null && !alignDistributePlan.ok
            ? alignDistributePlan.reason
            : 'Preview is stale (selection or scene changed) · preview again to apply'
        setAlignDistributeReason(reason)
        setStatus(reason)
        return
      }
      if (alignDistributePlan.plan.alreadyPlaced) {
        setStatus('Already placed · nothing moved')
        return
      }
      const applied = session.apply(
        staged.kind === 'align'
          ? alignPreviewEdit(selectedPartIds, staged.axis, partViewState)
          : distributePartsEdit(selectedPartIds, staged.axis, partViewState),
      )
      setStatus(
        applied
          ? `${staged.kind === 'align' ? 'Aligned' : 'Distributed'} on ${staged.axis.toUpperCase()} · Cmd/Ctrl+Z to undo`
          : 'Nothing moved · preview again to check the current placement',
      )
    }, 'Apply align/distribute')
  }

  const handleAlignDistributeCancel = (): void => {
    setAlignDistributePreviewState(null)
    setAlignDistributeReason(null)
  }

  const handleCreateAnimationClip = (name: string): void => {
    applyAction(() => {
      const clipId = createNodeId('clip')
      const applied = session.apply(
        createClipEdit({ id: clipId, name, endFrame: 24 }),
      )
      if (applied) {
        animationWorkspace.setActiveClip(clipId)
        setStatus(`Added clip ${name} · 24 frames · loop off`)
      } else {
        setStatus('Clip unchanged')
      }
    }, `Create clip ${name}`)
  }

  const animationNodeName = (nodeId: string): string =>
    document.parts.find((part) => part.id === nodeId)?.name ??
    document.groups.find((group) => group.id === nodeId)?.name ??
    nodeId

  /** Select a timeline row's node in the Parts tree and viewport. */
  const handleSelectAnimationNode = (nodeId: string): void => {
    if (document.groups.some((group) => group.id === nodeId)) {
      setSelectedGroupId(nodeId)
      setSelectedPartIds([])
      setSelectedFaceIds([])
      setSelectedCornerIds([])
      setHoveredFace(null)
      revealNodeInPartsTree('group', nodeId)
      return
    }
    selectOnly(nodeId)
    if (document.parts.some((part) => part.id === nodeId)) {
      revealNodeInPartsTree('part', nodeId)
    }
  }

  /**
   * vxdf.7: a picked viewport bone forwards its stable joint id (live group
   * pivot or part id) to existing node selection. Never touches the playhead,
   * active clip or workspace, so Animate stays at the current frame.
   */
  // X16 trial: two-joint endpoint drag. Preview only stages poses (no
  // revision change). Commit is decided from a FRESH workspace snapshot
  // (never the bake-commit policy intent, whose render-time staged flags
  // are stale precisely mid-drag) and applies one key pair built from the
  // drag-start snapshot + final preview rotations. Cancel/reject clears
  // only this drag's own staging (root+joint), never unrelated staging.
  const twoBoneDragStatusRef = useRef<string | null>(null)
  const handleTwoBoneDragPreview = (payload: TwoBoneDragPayload): void => {
    if (!timelinePoseMode || animation.playing || session.isEditing) return
    // Positions/scales come from the drag-start snapshot in the payload, so
    // the previewed pose is exactly what a commit would write.
    animationWorkspace.stagePoses([
      {
        nodeId: payload.rootId,
        pose: {
          position: { ...payload.startPoses.root.position },
          rotation: payload.rootRotation,
          scale: { ...payload.startPoses.root.scale },
        },
      },
      {
        nodeId: payload.jointId,
        pose: {
          position: { ...payload.startPoses.joint.position },
          rotation: payload.jointRotation,
          scale: { ...payload.startPoses.joint.scale },
        },
      },
    ])
    const label = payload.limited
      ? `${payload.statusLabel} · release writes no key`
      : 'Two-joint drag · release to pose · Esc to cancel'
    if (label !== twoBoneDragStatusRef.current) {
      twoBoneDragStatusRef.current = label
      setStatus(label)
    }
  }
  const handleTwoBoneDragCancel = (payload: TwoBoneDragCancelPayload): void => {
    twoBoneDragStatusRef.current = null
    // Sub-threshold clicks staged nothing: leave all staging untouched.
    if (!payload.previewed) return
    animationWorkspace.clearStagedNodeIds([payload.rootId, payload.jointId])
    setStatus(payload.reason)
  }
  const handleTwoBoneDragCommit = (payload: TwoBoneDragPayload): void => {
    twoBoneDragStatusRef.current = null
    const snapshot = animationWorkspace.getSnapshot()
    const chainBlockedFor = (nodeId: string): boolean => {
      const target = animationEditTargetForNode(nodeId)
      return target.kind === 'node' && (target.locked === true || target.hidden === true)
    }
    const decision = evaluateTwoBoneCommit({
      capturedFrame: payload.frame,
      currentFrame: snapshot.frame,
      playing: snapshot.playing,
      hasClip: timelinePoseMode && snapshot.activeClipId !== null,
      sessionEditing: session.isEditing,
      status: payload.status,
      chainLockedOrHidden:
        chainBlockedFor(payload.rootId) || chainBlockedFor(payload.jointId),
      capturedClipId: payload.clipId,
      currentClipId: snapshot.activeClipId,
      capturedRevision: payload.revision,
      currentRevision: session.revision,
    })
    // Scoped clear of only this drag's staging, whatever the decision.
    animationWorkspace.clearStagedNodeIds([payload.rootId, payload.jointId])
    if (decision.decision === 'reject') {
      setStatus(decision.reason)
      return
    }
    const clipId = snapshot.activeClipId
    if (clipId === null) {
      setStatus('No active clip · limb drag not keyed')
      return
    }
    applyAction(() => {
      try {
        const plan = buildTwoBoneCommitPlan(payload, clipId, session.revision)
        const applied = session.apply(bakeTargetKeysEdit(plan, session.revision))
        setStatus(
          applied
            ? `Posed limb — keyed root+joint at frame ${payload.frame} · Cmd/Ctrl+Z to undo` +
              (snapshot.autoKey ? '' : ' (Auto Key is off — key written by drag commit)')
            : 'Two-joint pose unchanged · no key written',
        )
      } catch (error) {
        setStatus(
          error instanceof Error
            ? `Two-joint drag rejected · ${error.message}`
            : 'Two-joint drag rejected · no key written',
        )
      }
    }, 'Pose limb keys')
  }

  const handleSelectRigJoint = (
    jointId: string,
    additive: boolean,
  ): void => {
    const group = document.groups.find(
      (candidate) => candidate.id === jointId,
    )
    if (group !== undefined) {
      setSelectedGroupId(group.id)
      setSelectedPartIds([])
      setSelectedFaceIds([])
      setSelectedCornerIds([])
      setHoveredFace(null)
      revealNodeInPartsTree('group', group.id)
      return
    }
    const part = document.parts.find((candidate) => candidate.id === jointId)
    if (part === undefined) {
      return
    }
    if (additive) {
      toggleSelected(part.id)
    } else {
      selectOnly(part.id)
    }
    revealNodeInPartsTree('part', part.id)
  }

  const handleRenameAnimationClip = (name: string): void => {
    applyAction(() => {
      if (activeClip === null) {
        return
      }
      const applied = session.apply(renameClipEdit(activeClip.id, name))
      setStatus(
        applied
          ? `Renamed clip to ${name} · Cmd/Ctrl+Z to undo`
          : 'Clip name unchanged',
      )
    }, 'Rename clip')
  }

  const handleDeleteAnimationClip = (): void => {
    applyAction(() => {
      if (activeClip === null) {
        return
      }
      const clipName = activeClip.name
      const applied = session.apply(deleteClipEdit(activeClip.id))
      setStatus(
        applied
          ? `Deleted clip ${clipName} · Cmd/Ctrl+Z to undo`
          : 'Clip unchanged',
      )
    }, 'Delete clip')
  }

  const handleAnimationToggleAutoKey = (enabled: boolean): void => {
    const decision = evaluateAnimationPolicy(
      enabled ? 'auto-key-enable' : 'auto-key-disable',
      animationEditTargetForNode(selectedNodeId),
    )
    if (!decision.allowed) {
      setStatus(decision.reason)
      return
    }
    animationWorkspace.setAutoKey(enabled)
  }

  const handleAnimationSetKey = (): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Add or choose a clip before adding a keyframe')
        return
      }
      if (selectedNodeId === null) {
        setStatus('Select a part or pivot group to key')
        return
      }
      if (animationWorkspace.getSnapshot().playing) {
        setStatus('Pause playback before adding a keyframe')
        return
      }
      const decision = evaluateAnimationPolicy(
        'key-set',
        animationEditTargetForNode(selectedNodeId),
      )
      if (!decision.allowed) {
        setStatus(decision.reason)
        return
      }

      const pose = animationWorkspace.poseForNode(selectedNodeId)
      if (pose === null) {
        setStatus('Selected target is no longer available')
        return
      }
      const frame = Math.min(
        Math.max(Math.round(animationWorkspace.getSnapshot().frame), 0),
        activeClip.endFrame,
      )
      const applied = session.apply(
        setKeyEdit(activeClip.id, selectedNodeId, {
          frame,
          position: { ...pose.position },
          rotation: { ...pose.rotation },
          ...(pose.scale === undefined ? {} : { scale: { ...pose.scale } }),
        }),
      )
      setStatus(
        applied
          ? `Key set for ${selectedNode?.name ?? 'target'} at frame ${frame} · Cmd/Ctrl+Z to undo`
          : 'Key unchanged',
      )
    }, 'Add keyframe')
  }

  const handleAnimationMoveKey = (
    nodeId: string,
    fromFrame: number,
    toFrame: number,
  ): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Select a keyed target first')
        return
      }
      const decision = evaluateAnimationPolicy(
        'key-move',
        animationEditTargetForNode(nodeId),
      )
      if (!decision.allowed) {
        setStatus(decision.reason)
        return
      }
      const applied = session.apply(
        moveKeyEdit(activeClip.id, nodeId, fromFrame, toFrame),
      )
      setStatus(
        applied
          ? `Moved key for ${animationNodeName(nodeId)} ${fromFrame} → ${toFrame} · Cmd/Ctrl+Z to undo`
          : 'Key already at that frame',
      )
    }, 'Move keyframe')
  }

  const handleAnimationDeleteKey = (nodeId: string, frame: number): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Select a keyed target first')
        return
      }
      const decision = evaluateAnimationPolicy(
        'key-delete',
        animationEditTargetForNode(nodeId),
      )
      if (!decision.allowed) {
        setStatus(decision.reason)
        return
      }
      const applied = session.apply(
        deleteKeyEdit(activeClip.id, nodeId, frame),
      )
      setStatus(
        applied
          ? `Deleted key for ${animationNodeName(nodeId)} at frame ${frame} · Cmd/Ctrl+Z to undo`
          : 'Key unchanged',
      )
    }, 'Delete keyframe')
  }

  const animationCameraName = (cameraId: string): string =>
    namedCameras(document).find((camera) => camera.id === cameraId)?.name ??
    cameraId

  const handleAnimationSetCameraKey = (): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Add or choose a clip before adding a camera key')
        return
      }
      if (selectedNamedCamera === undefined || selectedNamedCameraId === null) {
        setStatus('Select a saved camera to key')
        return
      }
      if (selectedNamedCamera.locked === true) {
        setStatus('Unlock the camera before keying its animation')
        return
      }
      if (animationWorkspace.getSnapshot().playing) {
        setStatus('Pause playback before adding a camera key')
        return
      }
      const frame = Math.min(
        Math.max(Math.round(animationWorkspace.getSnapshot().frame), 0),
        activeClip.endFrame,
      )
      const key = cameraPoseKeyFromRecord(selectedNamedCamera, frame, {
        document,
        clip: activeClip,
      })
      const applied = session.apply(
        setCameraKeyEdit(activeClip.id, selectedNamedCamera.id, key),
      )
      setStatus(
        applied
          ? `Camera key set for ${selectedNamedCamera.name} at frame ${frame} · Cmd/Ctrl+Z to undo`
          : 'Camera key unchanged',
      )
    }, 'Add camera key')
  }

  const handleAnimationMoveCameraKey = (
    cameraId: string,
    fromFrame: number,
    toFrame: number,
  ): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Select a camera key first')
        return
      }
      const applied = session.apply(
        moveCameraKeyEdit(activeClip.id, cameraId, fromFrame, toFrame),
      )
      setStatus(
        applied
          ? `Moved camera key for ${animationCameraName(cameraId)} ${fromFrame} → ${toFrame} · Cmd/Ctrl+Z to undo`
          : 'Camera key already at that frame',
      )
    }, 'Move camera key')
  }

  const handleAnimationDeleteCameraKey = (
    cameraId: string,
    frame: number,
  ): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Select a camera key first')
        return
      }
      const applied = session.apply(
        deleteCameraKeyEdit(activeClip.id, cameraId, frame),
      )
      setStatus(
        applied
          ? `Deleted camera key for ${animationCameraName(cameraId)} at frame ${frame} · Cmd/Ctrl+Z to undo`
          : 'Camera key unchanged',
      )
    }, 'Delete camera key')
  }

  const handleAnimationInsertCameraCut = (
    frame: number,
    cameraId: string,
  ): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Select a clip before adding a camera cut')
        return
      }
      if (animationWorkspace.getSnapshot().playing) {
        setStatus('Pause playback before editing camera cuts')
        return
      }
      const applied = session.apply(
        insertCameraCutEdit(activeClip.id, { frame, cameraId }),
      )
      setStatus(
        applied
          ? `Added camera cut to ${animationCameraName(cameraId)} at frame ${frame} · Cmd/Ctrl+Z to undo`
          : 'Camera cuts unchanged',
      )
    }, 'Add camera cut')
  }

  const handleAnimationRetimeCameraCut = (
    fromFrame: number,
    toFrame: number,
  ): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Select a clip before retiming a camera cut')
        return
      }
      if (animationWorkspace.getSnapshot().playing) {
        setStatus('Pause playback before editing camera cuts')
        return
      }
      const applied = session.apply(
        retimeCameraCutEdit(activeClip.id, fromFrame, toFrame),
      )
      setStatus(
        applied
          ? `Retimed camera cut ${fromFrame} → ${toFrame} · Cmd/Ctrl+Z to undo`
          : 'Camera cut already at that frame',
      )
    }, 'Retime camera cut')
  }

  const handleAnimationRemoveCameraCut = (frame: number): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Select a clip before removing a camera cut')
        return
      }
      if (animationWorkspace.getSnapshot().playing) {
        setStatus('Pause playback before editing camera cuts')
        return
      }
      const applied = session.apply(
        removeCameraCutEdit(activeClip.id, frame),
      )
      setStatus(
        applied
          ? `Removed camera cut at frame ${frame} · Cmd/Ctrl+Z to undo`
          : 'Camera cuts unchanged',
      )
    }, 'Remove camera cut')
  }

  const handleAnimationApplyCameraPreset = (
    cameraId: string,
    request: CameraMotionPresetRequest,
    options: { confirmReplace?: boolean } = {},
  ): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Select a clip before applying a camera move')
        return
      }
      if (animationWorkspace.getSnapshot().playing) {
        setStatus('Pause playback before applying a camera move')
        return
      }
      const plan = planCameraMotionPreset(
        session.document,
        activeClip.id,
        cameraId,
        request,
      )
      if (
        plan.replacement.requiresConfirmation
        && options.confirmReplace !== true
      ) {
        setStatus(
          `Confirm replacing camera keys at frames ${plan.replacement.conflicts.join(', ')} before applying ${cameraMotionPresetLabel(request.kind)}`,
        )
        return
      }
      const applied = session.apply(
        applyCameraMotionPresetEdit(
          activeClip.id,
          cameraId,
          request,
          { confirmReplace: options.confirmReplace === true },
        ),
      )
      setStatus(
        applied
          ? `Applied ${cameraMotionPresetLabel(request.kind)} camera move: ${plan.keys.length} keys at frames ${plan.keyFrames.join(', ')} · Cmd/Ctrl+Z to undo`
          : 'Camera move unchanged',
      )
    }, 'Apply camera move')
  }

  const handleAnimationApplyCameraFollow = (
    cameraId: string,
    request: CameraFollowPresetRequest,
    options: { confirmReplace?: boolean } = {},
  ): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Select a clip before applying a camera follow move')
        return
      }
      if (animationWorkspace.getSnapshot().playing) {
        setStatus('Pause playback before applying a camera follow move')
        return
      }
      const plan = planCameraFollowPreset(
        session.document,
        activeClip.id,
        cameraId,
        request,
      )
      if (
        plan.replacement.requiresConfirmation
        && options.confirmReplace !== true
      ) {
        setStatus(
          `Confirm replacing camera keys at frames ${plan.replacement.conflicts.join(', ')} before applying camera follow`,
        )
        return
      }
      const applied = session.apply(
        applyCameraFollowPresetEdit(
          activeClip.id,
          cameraId,
          request,
          { confirmReplace: options.confirmReplace === true },
        ),
      )
      setStatus(
        applied
          ? `Applied camera follow move: ${plan.keys.length} keys at frames ${plan.keyFrames.join(', ')} · Cmd/Ctrl+Z to undo`
          : 'Camera follow move unchanged',
      )
    }, 'Apply camera follow')
  }

  const handleAnimationApplyCameraFlythrough = (
    cameraId: string,
    request: CameraSplineFlythroughRequest,
    options: { confirmReplace?: boolean } = {},
  ): void => {
    applyAction(() => {
      if (activeClip === null) {
        setStatus('Select a clip before applying a flythrough path')
        return
      }
      if (animationWorkspace.getSnapshot().playing) {
        setStatus('Pause playback before applying a flythrough path')
        return
      }
      const plan = planCameraSplineFlythrough(
        session.document,
        activeClip.id,
        cameraId,
        request,
      )
      if (
        plan.replacement.requiresConfirmation
        && options.confirmReplace !== true
      ) {
        setStatus(
          `Confirm replacing camera keys at frames ${plan.replacement.conflicts.join(', ')} before applying the flythrough path`,
        )
        return
      }
      const applied = session.apply(
        applyCameraSplineFlythroughEdit(
          activeClip.id,
          cameraId,
          request,
          { confirmReplace: options.confirmReplace === true },
        ),
      )
      setStatus(
        applied
          ? `Applied flythrough path: ${plan.keys.length} keys at frames ${plan.keyFrames.join(', ')} · Cmd/Ctrl+Z to undo`
          : 'Flythrough path unchanged',
      )
    }, 'Apply flythrough')
  }

  const handleToggleCameraPathEditing = (): void => {
    if (flythroughEditing) {
      setFlythroughEditing(false)
      return
    }
    if (selectedNamedCamera === undefined) {
      setStatus('Select a saved camera before editing a flythrough path')
      return
    }
    if (flythroughPoints.length < 2) {
      setFlythroughPoints(flythroughSeedPoints(selectedNamedCamera))
    }
    setFlythroughEditing(true)
    setStatus(
      `Flythrough path editing for ${selectedNamedCamera.name} · drag control points in the viewport`,
    )
  }

  const handleCameraPathAddPoint = (): void => {
    if (flythroughPoints.length >= 32) {
      setStatus('Flythrough paths support at most 32 control points')
      return
    }
    const last =
      flythroughPoints[flythroughPoints.length - 1]
      ?? selectedNamedCamera?.position
      ?? { x: 0, y: 0, z: 0 }
    const camera = selectedNamedCamera
    const step = camera === undefined
      ? { x: 0.5, y: 0, z: 0 }
      : {
          x: (camera.target.x - camera.position.x) * 0.25,
          y: (camera.target.y - camera.position.y) * 0.25,
          z: (camera.target.z - camera.position.z) * 0.25,
        }
    const nextPoint =
      Math.hypot(step.x, step.y, step.z) > 1e-6
        ? { x: last.x + step.x, y: last.y + step.y, z: last.z + step.z }
        : { x: last.x + 0.5, y: last.y, z: last.z }
    const next = [
      ...flythroughPoints.map((point) => ({ ...point })),
      nextPoint,
    ]
    setFlythroughPoints(next)
    setFlythroughSelectedPoint(next.length - 1)
  }

  const handleCameraPathRemovePoint = (index: number): void => {
    if (index < 0 || index >= flythroughPoints.length) return
    const next = flythroughPoints
      .filter((_point, pointIndex) => pointIndex !== index)
      .map((point) => ({ ...point }))
    setFlythroughPoints(next)
    setFlythroughSelectedPoint(null)
  }

  const handleCameraPathReset = (): void => {
    setFlythroughPoints(flythroughSeedPoints(selectedNamedCamera))
    setFlythroughSelectedPoint(null)
    setStatus('Reset flythrough path to the selected camera pose')
  }

  const handleCameraPathMovePoint = (
    index: number,
    point: Vec3,
  ): void => {
    if (
      !Number.isFinite(point.x)
      || !Number.isFinite(point.y)
      || !Number.isFinite(point.z)
    ) {
      return
    }
    setFlythroughPoints((current) =>
      current.map((candidate, candidateIndex) =>
        candidateIndex === index ? { ...point } : candidate,
      ),
    )
  }

  const handleAnimationSetLength = (endFrame: number): void => {
    applyAction(() => {
      if (activeClip === null) {
        return
      }
      const applied = session.apply(
        setClipLengthEdit(activeClip.id, endFrame),
      )
      setStatus(
        applied
          ? `Clip ${activeClip.name} ends at frame ${endFrame}`
          : 'Clip length unchanged',
      )
    }, 'Set clip length')
  }

  const handleAnimationToggleLoop = (): void => {
    applyAction(() => {
      if (activeClip === null) {
        return
      }
      const applied = session.apply(
        setClipLoopEdit(activeClip.id, !activeClip.loop),
      )
      setStatus(
        applied
          ? `Clip ${activeClip.name} ${activeClip.loop ? 'plays once' : 'loops'}`
          : 'Loop preference unchanged',
      )
    }, 'Toggle clip loop')
  }

  const handleAnimationCloseLoop = (): void => {
    applyAction(() => {
      if (activeClip === null) {
        return
      }
      const report = evaluateLoopClosure(document, activeClip)
      if (report.closed) {
        setStatus(`Clip ${activeClip.name} loop is already closed`)
        return
      }
      const openCount = report.mismatches.length
      const applied = session.apply(closeLoopEdit(activeClip.id))
      setStatus(
        applied
          ? `Closed loop on ${openCount} ${openCount === 1 ? 'track' : 'tracks'} · Cmd/Ctrl+Z to undo`
          : 'Loop closure unchanged',
      )
    }, 'Close loop')
  }

  // X15 trial handlers: paste/closure are single session edits (one undo);
  // stale clipboard targets are skipped inside the pure edit, never thrown.
  const handlePastePoseClipboard = (
    clipId: string,
    frame: number,
    entries: readonly PoseClipboardEntry[],
  ): string | null => {
    try {
      const plan = planPosePasteTrial(document, { clipId, frame, entries }, clipId, frame)
      const blockReason = rigTargetEditBlockReason(
        'key-set', plan.updates.map((e) => e.nodeId), animationEditTargetForNode, animationPolicyContextBase,
      )
      if (blockReason !== null) return blockReason
      if (plan.updates.length === 0) {
        return plan.skipped.map((s) => s.reason).join(' ') || 'No valid paste targets remain.'
      }
      const applied = session.apply(applyPosePasteEdit(plan), 'Paste pose')
      if (applied) {
        setStatus(`Pasted pose at frame ${frame} · Cmd/Ctrl+Z to undo`)
      }
      return applied ? null : 'Pose already matches at that frame; nothing changed.'
    } catch (error) {
      return error instanceof Error ? error.message : 'Could not paste pose.'
    }
  }

  const handleCloseRangeLoop = (
    clipId: string,
    nodeIds: readonly string[],
    start: number,
    end: number,
  ): string | null => {
    try {
      const blockReason = rigTargetEditBlockReason(
        'key-set', [...nodeIds], animationEditTargetForNode, animationPolicyContextBase,
      )
      if (blockReason !== null) return blockReason
      const applied = session.apply(closeRangeLoopEdit(clipId, nodeIds, start, end), 'Close loop range')
      if (applied) {
        setStatus(`Closed loop on ${nodeIds.join(', ')} over ${start}-${end} · Cmd/Ctrl+Z to undo`)
      }
      return applied ? null : 'Selection already closes over that range; nothing changed.'
    } catch (error) {
      return error instanceof Error ? error.message : 'Could not close range loop.'
    }
  }

  // X17 trial handler: one session edit (one undo); locked/hidden targets
  // refuse through the same key-set policy as X14/X15. Auto Key is not
  // consulted — the preset writes its keys directly (disclosed in status).
  const handleApplyMotionPreset = (
    plan: MotionPresetPlan,
    options: { confirmReplace: boolean },
  ): string | null => {
    try {
      const blockReason = rigTargetEditBlockReason(
        'key-set', [plan.nodeId], animationEditTargetForNode, animationPolicyContextBase,
      )
      if (blockReason !== null) return blockReason
      const applied = session.apply(
        applyMotionPresetEdit(plan, { confirmReplace: options.confirmReplace }),
        'Apply motion preset',
      )
      if (applied) {
        setStatus(
          `Applied ${plan.kind} on "${plan.nodeId}" frames ${plan.rangeStart}-${plan.rangeEnd} · keys written directly regardless of Auto Key · Cmd/Ctrl+Z to undo`,
        )
        return null
      }
      return 'Motion preset already matches those keys; nothing changed.'
    } catch (error) {
      return error instanceof Error ? error.message : 'Could not apply motion preset.'
    }
  }

  const handleSnapSettingCommit = (
    key: SnapSettingKey,
    value: number,
  ): void => {
    setSnapSettings((current) => updateSnapSetting(current, key, value))
  }

  const handleRestoreSnapDefaults = (): void => {
    setSnapSettings(defaultSnapSettings())
  }

  // X4 trial: settings-only suggestion from visible selection bounds.
  // Never touches the document/session, so no undo entry; Snap on/off and
  // the other tools' steps are preserved.
  const handleSuggestPrecisionStep = (): void => {
    const bounds = viewportRef.current?.getSelectionBounds?.() ?? null
    // Same shared derivation as the rail display (MOD-1): animate tool in
    // Animate mode, model transform tool otherwise.
    const tool = resolveActiveSnapTool(
      workspaceEditorMode(workspaceState),
      animateTool,
      transformTool,
    )
    const step = bounds === null ? null : suggestPrecisionStep(tool, [bounds])
    if (bounds === null || step === null) {
      setStatus('No measurable selection bounds — select visible geometry')
      return
    }
    const next = applySuggestedPrecisionStep(snapSettings, tool, [bounds])
    setSnapSettings(next)
    const toolLabel = tool === 'rotate' ? 'Rotate' : tool === 'resize' ? 'Resize' : 'Move'
    setStatus(
      `Suggested ${toolLabel} step ${toolSnapStep(true, next, tool).label}` +
        (snapEnabled ? '' : ' (Snap still Off)'),
    )
  }

  const handleToggleVertexSnap = (): void => {
    const next = !vertexSnapEnabled
    setVertexSnapEnabled(next)
    setStatus(
      next
        ? 'Vertex Snap preview on · applies while a selected clip is playing or paused'
        : 'Vertex Snap preview off · smooth preview restored',
    )
  }

  const partsTreeIndex = useMemo(() => indexPartsTree(document), [document])
  // p4t: status rows depend only on the immutable link/group/part/texture
  // inputs; presentation-only revisions keep those references, so reuse the
  // rows instead of rebuilding them (and recomputing source signatures).
  const instanceRowsByCopyRoot = useMemo(
    () =>
      new Map(
        inspectInstanceLinks(document).map((row) => [row.copyRootId, row] as const),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      document.instanceLinks,
      document.groups,
      document.parts,
      document.textures,
    ],
  )
  const instanceRolesByGroup = useMemo(
    () => instanceLinksByGroup(document),
    [document],
  )
  /**
   * REI.4 paint surface: resolve the current selection to a linked copy (or
   * source) and derive the copy-local marking rows from the committed
   * document plus the shared instance rows.
   */
  const paintLinkedModel = useMemo(
    () =>
      buildPaintLinkedModel(
        document,
        {
          partIds: selectedPartIds,
          groupIds: selectedGroupId === null ? [] : [selectedGroupId],
          faceIds: effectiveFaceIds,
        },
        [...instanceRowsByCopyRoot.values()],
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      document,
      selectedPartIds,
      selectedGroupId,
      selectedFaceIds,
      primaryPartId,
      instanceRowsByCopyRoot,
    ],
  )

  /**
   * VUB.6 recipe panel target. Resolve against the committed snapshot (never
   * the preview) so an ephemeral regeneration cannot reset the controlled
   * fields mid-edit; the revision dependency refreshes after commit/undo.
   */
  const sessionRevision = session.revision
  const recipePanelTarget = useMemo(
    () =>
      resolveRecipePanelTarget(session.committedDocument, {
        partId: primaryPartId,
        groupId: selectedGroupId,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session, primaryPartId, selectedGroupId, sessionRevision],
  )
  const recipePanelDraft = useMemo(
    () =>
      recipePanelTarget === null
        ? null
        : draftFromRecipeTarget(recipePanelTarget, session.committedDocument),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recipePanelTarget, session, sessionRevision],
  )
  const radialRecipeGroupIds = useMemo(
    () =>
      new Set(
        (document.recipes ?? [])
          .filter((recipe) => recipe.kind === 'radial-assembly')
          .map((recipe) => recipe.sourceGroupId),
      ),
    [document],
  )
  const annularRecipePartIds = useMemo(
    () =>
      new Set(
        (document.recipes ?? [])
          .filter((recipe) => recipe.kind === 'annular-sector')
          .map((recipe) => recipe.partId),
      ),
    [document],
  )
  const recipePreviewActiveRef = useRef(false)
  const recipePreviewRevisionRef = useRef<number | null>(null)

  const endRecipePreview = (): void => {
    if (!recipePreviewActiveRef.current) return
    recipePreviewActiveRef.current = false
    recipePreviewRevisionRef.current = null
    if (session.isEditing) {
      session.cancel()
    }
  }

  const handleRecipePreview = (draft: RecipePanelDraft): RecipePanelFeedback => {
    const target = recipePanelTarget
    if (target === null) {
      return { ok: false, message: 'Select a recipe first' }
    }
    if (session.isEditing && !recipePreviewActiveRef.current) {
      return {
        ok: false,
        code: 'busy',
        message: 'Finish the current edit before previewing',
      }
    }
    const planned = planRecipePreview(target, session.committedDocument, draft)
    if (!planned.ok) {
      endRecipePreview()
      return {
        ok: false,
        code: planned.code,
        field: planned.field,
        message: planned.message,
      }
    }
    if (!planned.changed) {
      endRecipePreview()
      return {
        ok: true,
        message: 'No change yet',
        summary: planned.estimate.summary,
      }
    }
    try {
      if (!session.isEditing) {
        session.begin('Edit recipe')
        recipePreviewRevisionRef.current = session.revision
      }
      recipePreviewActiveRef.current = true
      session.preview(() => planned.document)
    } catch (error) {
      endRecipePreview()
      return {
        ok: false,
        message: error instanceof Error ? error.message : 'Preview failed',
      }
    }
    return {
      ok: true,
      message: 'Previewing · Apply to commit, Cancel to restore',
      summary: planned.estimate.summary,
    }
  }

  const handleRecipeCommit = (draft: RecipePanelDraft): RecipePanelFeedback => {
    const target = recipePanelTarget
    if (target === null) {
      return { ok: false, message: 'Select a recipe first' }
    }
    const parsed = recipeCommitCommand(target, draft)
    if (!parsed.ok) {
      return { ok: false, code: 'invalid-input', field: parsed.field, message: parsed.message }
    }
    const pinnedRevision =
      recipePreviewRevisionRef.current ?? session.revision
    endRecipePreview()
    const result = session.withHistoryLabel('Update recipe', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: pinnedRevision,
      commands: [parsed.command as EditCommand],
    }))
    if (!result.ok) {
      const first = result.issues[0]
      const message =
        first?.message ??
        (result.code === 'stale-revision'
          ? 'Recipe changed since the preview · rebuild the preview and apply again'
          : 'Recipe update failed')
      setStatus(message)
      return {
        ok: false,
        code: first?.code ?? result.code,
        field: first?.path,
        message,
      }
    }
    const label =
      target.kind === 'radial'
        ? `${target.sourceName} radial assembly`
        : `${target.partName} annular recipe`
    setStatus(`Updated ${label} · Cmd/Ctrl+Z to undo`)
    return { ok: true, message: 'Applied · Cmd/Ctrl+Z to undo' }
  }

  const handleRecipeCancel = (): void => {
    if (!recipePreviewActiveRef.current) {
      setStatus('Nothing to cancel')
      return
    }
    endRecipePreview()
    setStatus('Recipe preview cancelled · committed geometry restored')
  }

  const handleRecipeBake = (): RecipePanelFeedback => {
    const target = recipePanelTarget
    if (target === null) {
      return { ok: false, message: 'Select a recipe first' }
    }
    endRecipePreview()
    const result = session.withHistoryLabel('Bake recipe', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [recipeBakeCommand(target)],
    }))
    if (!result.ok) {
      const first = result.issues[0]
      const message =
        first?.message ??
        (result.code === 'stale-revision'
          ? 'Project changed since the preview · rebuild the preview and bake again'
          : 'Bake failed')
      setStatus(message)
      return {
        ok: false,
        code: first?.code ?? result.code,
        field: first?.path,
        message,
      }
    }
    const label =
      target.kind === 'radial' ? target.sourceName : target.partName
    setStatus(`Baked ${label} to ordinary geometry · Cmd/Ctrl+Z to undo`)
    return { ok: true, message: 'Baked · recipe ownership dropped' }
  }

  // A selection change unmounts the panel (and this effect) while a preview
  // is open; restore the committed snapshot before the next recipe loads.
  useEffect(
    () => () => {
      if (recipePreviewActiveRef.current) {
        recipePreviewActiveRef.current = false
        recipePreviewRevisionRef.current = null
        if (session.isEditing) session.cancel()
      }
    },
    [recipePanelTarget, session],
  )

  /**
   * 2qk.2 socket docking. The panel seeds from the committed selection, asks
   * the shared `socket-fit` query for the transient pose, previews it through
   * the session, then commits the same pair through the revision-pinned
   * `snap-sockets` command. The fit and the command use one planner, so the
   * previewed pose is the pose that would be committed.
   */
  const [pickPropSocket, setPickPropSocket] = useState(false)
  useEffect(() => setPickPropSocket(false), [editorMode, session.generation])
  const socketDockPanelMounted = useMemo(
    () => documentHasSockets(document),
    [document],
  )
  const socketDockPreviewActiveRef = useRef(false)
  const socketDockPreviewRevisionRef = useRef<number | null>(null)

  const endSocketDockPreview = (): void => {
    if (!socketDockPreviewActiveRef.current) return
    socketDockPreviewActiveRef.current = false
    socketDockPreviewRevisionRef.current = null
    if (session.isEditing) session.cancel()
  }

  const socketDockFeedbackFromFit = (
    result: SocketFitPreviewResult,
    previewing: boolean,
  ): SocketDockFeedback => {
    if (!result.ok) {
      return {
        ok: false,
        code: result.code,
        field: result.field,
        message: result.message,
      }
    }
    return {
      ok: true,
      message: result.changed
        ? previewing
          ? 'Previewing · Align to commit once, Cancel to restore'
          : 'Fit solved · Align to place once (does not follow)'
        : 'Sockets already mated · nothing to apply',
      distanceM: result.distanceM,
      angleDegrees: result.angleDegrees,
      span: result.span,
      residual: result.residual,
      changed: result.changed,
    }
  }

  const socketDockQuery = (options: SocketDockOptions) => ({
    kind: 'socket-fit' as const,
    movingRootId: options.movingRootId,
    movingSocketId: options.movingSocketId,
    targetSocketId: options.targetSocketId,
    rollDegrees: options.rollDegrees,
    offset: socketDockOffset(options.clearanceM),
  })

  const handleSocketDockPreview = (
    options: SocketDockOptions,
  ): SocketDockFeedback => {
    if (session.isEditing && !socketDockPreviewActiveRef.current) {
      return {
        ok: false,
        code: 'busy',
        message: 'Finish the current edit before previewing',
      }
    }
    let result: SocketFitPreviewResult
    try {
      const inspected = liveApi.inspectDetails(socketDockQuery(options))
      if (inspected.kind !== 'socket-fit') {
        endSocketDockPreview()
        return { ok: false, message: 'Socket fit is unavailable' }
      }
      result = inspected
    } catch (error) {
      endSocketDockPreview()
      return {
        ok: false,
        message:
          error instanceof Error ? error.message : 'Socket fit failed',
      }
    }
    if (!result.ok) {
      endSocketDockPreview()
      setStatus(result.message)
      return socketDockFeedbackFromFit(result, false)
    }
    if (!result.changed) {
      endSocketDockPreview()
      return socketDockFeedbackFromFit(result, false)
    }
    try {
      if (!session.isEditing) {
        session.begin('Align to socket')
        socketDockPreviewRevisionRef.current = session.revision
      }
      socketDockPreviewActiveRef.current = true
      const plan = result.plan
      session.preview((current) =>
        applySocketFitPose(current, options.movingRootId, plan),
      )
    } catch (error) {
      endSocketDockPreview()
      return {
        ok: false,
        message:
          error instanceof Error ? error.message : 'Socket preview failed',
      }
    }
    return socketDockFeedbackFromFit(result, true)
  }

  const handleSocketDockApply = (
    options: SocketDockOptions,
  ): SocketDockFeedback => {
    // The previewed fit stays valid only at its own revision. Cancel the
    // transient gesture first so the command sees the committed baseline.
    const pinned = socketDockPreviewRevisionRef.current ?? session.revision
    endSocketDockPreview()
    const result = session.withHistoryLabel('Align to socket', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: pinned,
      commands: [
        {
          type: 'snap-sockets',
          movingRootId: options.movingRootId,
          movingSocketId: options.movingSocketId,
          targetSocketId: options.targetSocketId,
          fitRevision: pinned,
          rollDegrees: options.rollDegrees,
          offset: socketDockOffset(options.clearanceM),
        } as EditCommand,
      ],
    }))
    if (!result.ok) {
      const first = result.issues[0]
      const message =
        first?.message ??
        (result.code === 'stale-revision'
          ? 'Project changed since the preview · preview again and apply'
          : 'Socket docking failed')
      setStatus(message)
      return {
        ok: false,
        code: first?.code ?? result.code,
        field: first?.path,
        message,
      }
    }
    setStatus('Docked assembly · Cmd/Ctrl+Z to undo')
    return { ok: true, message: 'Applied · one undo step' }
  }

  /**
   * X10 attach: solve the same rest fit, then rigid-reparent under the
   * target socket group in one session edit (one undo step), so the
   * assembly follows later posing of that group. The previewed pose stays
   * in the transient snapshot until cancelled, like Align.
   */
  const handleSocketDockAttach = (
    options: SocketDockOptions,
  ): SocketDockFeedback => {
    endSocketDockPreview()
    const attachOptions = {
      ...options,
      offset: socketDockOffset(options.clearanceM),
      lockedNodeIds: partViewState.lockedPartIds,
    }
    const planned = applyPropSocketAttach(session.committedDocument, attachOptions)
    if (!planned.ok) {
      setStatus(planned.message)
      return { ok: false, code: planned.code, message: planned.message }
    }
    try {
      if (!session.apply(propSocketAttachEdit(attachOptions), 'Attach to socket')) {
        return { ok: false, message: 'Assembly already mated and attached' }
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Socket attach failed'
      setStatus(message)
      return { ok: false, message }
    }
    setStatus('Attached assembly · follows its socket group · Cmd/Ctrl+Z to undo')
    return { ok: true, message: 'Attached · one undo step' }
  }

  const handleSocketDockCancel = (): void => {
    if (!socketDockPreviewActiveRef.current) {
      setStatus('Nothing to cancel')
      return
    }
    endSocketDockPreview()
    setStatus('Socket preview cancelled · committed pose restored')
  }

  // Selection, mode and lock/hidden changes clear the transient overlay and
  // restore the committed pose; a committed document cannot change under an
  // active gesture without the session cancelling it first.
  useEffect(
    () => () => {
      if (!socketDockPreviewActiveRef.current) return
      socketDockPreviewActiveRef.current = false
      socketDockPreviewRevisionRef.current = null
      if (session.isEditing) session.cancel()
    },
    [editorMode, selectedGroupId, primaryPartId, partViewState, session],
  )

  const handleRefreshInstance = (copyRootId: string): void => {
    const result = session.withHistoryLabel('Refresh linked copy', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'refresh-instances', copyRootId }],
    }))
    setStatus(
      result.ok
        ? `Refreshed instance ${copyRootId}`
        : (result.issues[0]?.message ?? 'Refresh failed'),
    )
  }

  const handleGoToInstanceSource = (copyRootId: string): void => {
    const link = instanceLinkForCopy(document, copyRootId)
    if (link === undefined) return
    setSelectedGroupId(link.sourceGroupId)
    setCollapsedGroupIds((collapsed) =>
      expandAncestorsForNodeIds(collapsed, document, [link.sourceGroupId]),
    )
    const source =
      document.groups.find((group) => group.id === link.sourceGroupId)?.name ??
      link.sourceGroupId
    setStatus(`Source ${source} selected`)
  }

  const handleSetInstanceOverride = (
    copyRootId: string,
    replacementMaterialId: string | null,
  ): void => {
    if (instanceOverrideSourceId === '') {
      setStatus('Choose a source material first')
      return
    }
    const result = session.withHistoryLabel('Set instance override', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'set-instance-material-override',
        copyRootId,
        sourceMaterialId: instanceOverrideSourceId,
        replacementMaterialId,
      }],
    }))
    setStatus(
      result.ok
        ? replacementMaterialId === null
          ? `Cleared override on ${copyRootId}`
          : `Override set on ${copyRootId}`
        : (result.issues[0]?.message ?? 'Override failed'),
    )
  }

  const handleDetachInstance = (copyRootId: string): void => {
    const result = session.withHistoryLabel('Detach linked copy', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'make-unique', copyRootId }],
    }))
    setStatus(
      result.ok
        ? `Detached instance ${copyRootId} · edits now apply locally`
        : (result.issues[0]?.message ?? 'Detach failed'),
    )
  }

  const handleCreateLinkedCopy = (sourceGroupId: string): void => {
    const source = document.groups.find((group) => group.id === sourceGroupId)
    if (source === undefined) return
    const result = session.withHistoryLabel('Create linked copy', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'instance-group',
        groupId: sourceGroupId,
        linked: true,
        placements: [{
          id: uniqueLinkedPlacementId(document),
          position: {
            x: source.position.x + 2,
            y: source.position.y,
            z: source.position.z,
          },
        }],
      }],
    }))
    setStatus(
      result.ok
        ? `Linked copy of ${source.name} created`
        : (result.issues[0]?.message ?? 'Linked copy failed'),
    )
  }

  /**
   * REI.4 copy-local paint markings. All three actions go through the normal
   * one-undo DSL commands; the panel only names targets and shows the outcome.
   */
  const paintLinkCopyLabel = (copyRootId: string): string =>
    document.groups.find((group) => group.id === copyRootId)?.name ?? copyRootId

  const handleProtectPaintFaces = (
    copyRootId: string,
    faceIds: string[],
  ): PaintLinkedFeedback => {
    const result = session.withHistoryLabel('Mark faces copy-local', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'set-instance-paint-override',
        copyRootId,
        faceIds,
      }],
    }))
    if (!result.ok) {
      const first = result.issues[0]
      const message = first?.message ?? 'Copy-local marking failed'
      setStatus(message)
      return { ok: false, code: first?.code ?? result.code, message }
    }
    const count = faceIds.length
    const message = `Marked ${count} ${count === 1 ? 'face' : 'faces'} copy-local on ${paintLinkCopyLabel(copyRootId)} · Cmd/Ctrl+Z to undo`
    setStatus(message)
    return { ok: true, message }
  }

  const handleResetPaintFaces = (
    copyRootId: string,
    faceIds?: string[],
  ): PaintLinkedFeedback => {
    const result = session.withHistoryLabel('Release copy-local marking', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{
        type: 'clear-instance-paint-override',
        copyRootId,
        ...(faceIds === undefined ? {} : { faceIds }),
      }],
    }))
    if (!result.ok) {
      const first = result.issues[0]
      const message = first?.message ?? 'Reset marking failed'
      setStatus(message)
      return { ok: false, code: first?.code ?? result.code, message }
    }
    const label = paintLinkCopyLabel(copyRootId)
    const message =
      faceIds === undefined
        ? `Released every copy-local marking on ${label} · Cmd/Ctrl+Z to undo`
        : `Released ${faceIds.length === 1 ? '1 face' : `${faceIds.length} faces`} on ${label} · follows the source again`
    setStatus(message)
    return { ok: true, message }
  }

  /**
   * Preflight the refresh with the planner the command will use. A missing
   * source face or non-representable paint rect rejects here, before any
   * copy's pixels move, and the panel keeps the conflict visible for
   * resolution (release markings or detach).
   */
  const handleRefreshPaintLink = (
    copyRootId: string,
  ): PaintLinkedFeedback => {
    let preflight
    try {
      preflight = liveApi.inspectDetails({
        kind: 'edit-batch-preflight',
        baseRevision: session.revision,
        commands: [{ type: 'refresh-instances', copyRootId }],
      })
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Refresh preflight failed'
      setStatus(message)
      return { ok: false, message }
    }
    if (preflight.kind !== 'edit-batch-preflight') {
      const message = 'Refresh preflight is unavailable'
      setStatus(message)
      return { ok: false, message }
    }
    if (!preflight.ok) {
      const first = preflight.issues[0]
      const message =
        first?.message ??
        (preflight.code === 'stale-revision'
          ? 'Project changed since this panel opened · reselect the copy'
          : 'Refresh blocked')
      setStatus(message)
      return { ok: false, code: first?.code ?? preflight.code, message }
    }
    const result = session.withHistoryLabel('Refresh linked copy', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'refresh-instances', copyRootId }],
    }))
    if (!result.ok) {
      const first = result.issues[0]
      const message = first?.message ?? 'Refresh failed'
      setStatus(message)
      return { ok: false, code: first?.code ?? result.code, message }
    }
    const message =
      'Refreshed from source · protected faces kept their paint · Cmd/Ctrl+Z to undo'
    setStatus(message)
    return { ok: true, message }
  }

  const handleDetachPaintLink = (
    copyRootId: string,
  ): PaintLinkedFeedback => {
    const result = session.withHistoryLabel('Detach linked copy', () => liveApi.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'make-unique', copyRootId }],
    }))
    if (!result.ok) {
      const first = result.issues[0]
      const message = first?.message ?? 'Detach failed'
      setStatus(message)
      return { ok: false, code: first?.code ?? result.code, message }
    }
    const message = `Detached ${paintLinkCopyLabel(copyRootId)} · paint is now ordinary geometry`
    setStatus(message)
    return { ok: true, message }
  }

  const handleSelectPaintLinkCopy = (copyRootId: string): void => {
    selectGroupOnly(copyRootId)
    setCollapsedGroupIds((collapsed) =>
      expandAncestorsForNodeIds(collapsed, document, [copyRootId]),
    )
    setStatus(`Selected linked copy ${paintLinkCopyLabel(copyRootId)}`)
  }

  const partsRevealSets = useMemo(
    () =>
      partsRevealOverride === null
        ? null
        : revealVisibleSets(document, partsRevealOverride),
    [document, partsRevealOverride],
  )
  const partsFilter = useMemo(
    () =>
      filterPartsTree(document, partsSearch, {
        filters: partsVisibilityFilters,
        selectedPartIds,
        selectedGroupId,
        hiddenPartIds,
        lockedPartIds,
        extraVisiblePartIds: partsRevealSets?.visiblePartIds,
        extraVisibleGroupIds: partsRevealSets?.visibleGroupIds,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      document,
      partsSearch,
      partsVisibilityFilters,
      selectedPartIds,
      selectedGroupId,
      hiddenPartIds,
      lockedPartIds,
      partsRevealSets,
    ],
  )
  const partsSearchActive = partsFilter.term.length > 0
  const partsTreeFilterActive =
    partsSearchActive || anyPartsVisibilityFilterActive(partsVisibilityFilters)
  const partsVisibleRows = useMemo(
    () => flattenPartsTree(document, partsFilter, collapsedGroupIds),
    [document, partsFilter, collapsedGroupIds],
  )
  partsVisibleRowsRef.current = partsVisibleRows
  const partsPrimaryTarget =
    primaryPartId !== null
      ? ({ kind: 'part', id: primaryPartId } as const)
      : selectedGroupId !== null
        ? ({ kind: 'group', id: selectedGroupId } as const)
        : null
  const partsPrimaryTargetName =
    partsPrimaryTarget === null
      ? null
      : partsPrimaryTarget.kind === 'part'
        ? (document.parts.find((part) => part.id === partsPrimaryTarget.id)
            ?.name ?? null)
        : (document.groups.find((group) => group.id === partsPrimaryTarget.id)
            ?.name ?? null)
  const partsPrimaryTargetPath =
    partsPrimaryTarget === null
      ? 'Root'
      : formatGroupPath(groupPathForNode(document, partsPrimaryTarget.id))
  const partsHiddenCount = document.parts.filter((part) =>
    hiddenPartIds.has(part.id),
  ).length
  const partsLockedCount = document.parts.filter((part) =>
    lockedPartIds.has(part.id),
  ).length

  /**
   * A search/filter opens every matching branch, but it must not rewrite the
   * user's disclosure choices. Snapshot once when exposure first narrows and
   * put the snapshot back when both search and filters are cleared. Changing
   * either also drops any temporary Reveal allowance.
   */
  const applyPartsExposure = (
    nextSearch: string,
    nextFilters: PartsVisibilityFilters,
  ): void => {
    setPartsSearch(nextSearch)
    setPartsVisibilityFilters(nextFilters)
    setPartsRevealOverride(null)
    const filter = filterPartsTree(document, nextSearch, {
      filters: nextFilters,
      selectedPartIds,
      selectedGroupId,
      hiddenPartIds,
      lockedPartIds,
    })
    const active =
      filter.term.length > 0 || anyPartsVisibilityFilterActive(nextFilters)
    if (!active) {
      const saved = preSearchCollapsedRef.current
      if (saved !== null) {
        preSearchCollapsedRef.current = null
        setCollapsedGroupIds(saved)
      }
      return
    }
    if (preSearchCollapsedRef.current === null) {
      preSearchCollapsedRef.current = collapsedGroupIds
    }
    setCollapsedGroupIds((current) =>
      expandAncestorsForNodeIds(current, document, [
        ...filter.visibleGroupIds,
        ...filter.visiblePartIds,
      ]),
    )
  }

  const applyPartsSearch = (next: string): void => {
    applyPartsExposure(next, partsVisibilityFilters)
  }

  const handleTogglePartsFilter = (name: PartsTreeFilterName): void => {
    applyPartsExposure(partsSearch, {
      ...partsVisibilityFilters,
      [name]: !partsVisibilityFilters[name],
    })
  }

  const handlePartsSearchChange = (event: ChangeEvent<HTMLInputElement>): void => {
    applyPartsSearch(event.target.value)
  }

  const handleClearPartsSearch = (): void => {
    applyPartsSearch('')
  }

  const handleToggleGroupDisclosure = (groupId: string): void => {
    setCollapsedGroupIds((current) => {
      const next = new Set(current)
      if (next.has(groupId)) {
        next.delete(groupId)
      } else {
        next.add(groupId)
      }
      return next
    })
  }

  const handleRevealSelection = (): void => {
    const partId =
      primaryPartId ?? selectedPartIds[selectedPartIds.length - 1] ?? null
    const groupId = partId === null ? selectedGroupId : null
    if (partId === null && groupId === null) {
      setStatus('Select a part or group, then reveal it in Parts')
      return
    }

    const target =
      partId === null
        ? ({ kind: 'group', id: groupId as string } as const)
        : ({ kind: 'part', id: partId } as const)
    // Preserve the active search/filter: temporarily force-show the
    // target's path (via the reveal override) and open its ancestors.
    // The override clears on the next search/filter change.
    setPartsRevealOverride(target)
    setCollapsedGroupIds((current) =>
      expandAncestorsForNodeIds(current, document, [target.id]),
    )
    pendingRevealRef.current = target
    setRevealRequest((current) => current + 1)

    if (target.kind === 'part') {
      const part = document.parts.find((candidate) => candidate.id === target.id)
      setStatus(
        part === undefined
          ? 'Selected part is no longer available'
          : `Revealed ${part.name} in Parts`,
      )
    } else {
      const group = document.groups.find(
        (candidate) => candidate.id === target.id,
      )
      setStatus(
        group === undefined
          ? 'Selected group is no longer available'
          : `Revealed ${group.name} in Parts`,
      )
    }
  }

  /**
   * Viewport picks should bring the matching row into view when Parts is the
   * active sidebar tab. The explicit Reveal control still handles selections
   * that were made elsewhere (outline, agent, keyboard).
   */
  const palettePartIds = propPalettePartIds(
    session.committedDocument,
    selectedPartIds,
    selectedGroupId === null ? [] : [selectedGroupId],
  )
  const paletteDisabled = editorMode !== 'object' || palettePartIds.length === 0 ||
    palettePartIds.some((partId) => !isPartEditable(partId, partViewState)) ||
    (selectedGroupId !== null && groupHasLockedPart(document, selectedGroupId, partViewState))

  const insertProp = (source: ProjectDocument, recent?: { provider: 'built-in' | 'my-prop'; id: string }) => applyAction(() => {
    if (workspaceStateRef.current.workspace !== 'model' || editorMode !== 'object') {
      throw new Error('Choose Build to insert a prop.')
    }
    const plan = planPropInsert(session.committedDocument, source, createNodeId('prop'),
      viewportRef.current?.getCameraState()?.target)
    commitPropInsert(session, plan)
    selectGroupOnly(plan.rootId)
    setCollapsedGroupIds(current => new Set([...current, plan.rootId]))
    revealNodeInPartsTree('group', plan.rootId)
    setRecentlyAddedPropName(source.name)
    setAddOpen((open) => open && keepAddBrowserOpen)
    setStatus('Added ' + source.name + ' · Edit parts to customize')
    if (recent !== undefined) rememberProp(recent.provider, recent.id)
  }, `Add ${source.name}`)

  const browserPropEntries = [
    ...builtInProps.map((entry) => ({
      id: entry.id,
      name: entry.name,
      category: entry.category,
      tags: entry.tags,
      thumbnail: entry.thumbnail,
      motionDescription: catalogMotionDescription(entry.id) ?? undefined,
      provider: 'built-in' as const,
      recent: recentPropKeys.includes(`built-in:${entry.id}`),
    })),
    ...myProps.entries.map((entry) => ({
      ...entry,
      provider: 'my-prop' as const,
      recent: recentPropKeys.includes(`my-prop:${entry.id}`),
    })),
  ]

  const loadCatalogThumbnail = useCallback((entry: PropBrowserEntry): string | null | Promise<string | null> => {
    if (entry.provider === 'my-prop') {
      const generation = projectLifecycle.generation
      return myProps.load(entry.id).then((source) => {
        if (!projectLifecycle.isGenerationCurrent(generation)) return null
        return cachedCatalogGeometryPreview(
          entry.provider!,
          entry.id,
          `personal-revision-${entry.revision ?? 0}`,
          source,
        )
      })
    }
    return cachedCatalogGeometryPreview(
      'built-in',
      entry.id,
      BUILT_IN_CATALOG_PREVIEW_REVISION,
      buildProp(entry.id),
    )
  }, [myProps.load, projectLifecycle])

  const browserBrowseOnly = workspaceState.workspace !== 'model' || editorMode !== 'object'
  const beginBrowserWorkspaceSwitch = (): void => {
    if (browserBrowseSelection === null) return
    pendingBrowserSwitchRef.current = browserBrowseSelection
    setBrowserTransitionActive(true)
    setAddOpen(false)
  }

  useEffect(() => {
    if (addOpen || pendingBrowserSwitchRef.current === null) return
    const pending = pendingBrowserSwitchRef.current
    pendingBrowserSwitchRef.current = null
    if (pending.generation !== projectLifecycle.generation) {
      setBrowserTransitionActive(false)
      setStatus('The project changed while browsing. Choose the prop again in the current project.')
      setBrowserBrowseSelection(null)
      return
    }
    const result = applyWorkspaceAction({ type: 'select-model-submode', submode: 'object' })
    if (!result.ok) {
      setStatus(result.reason)
      setBrowserBrowseSelection(pending)
      setBrowserTransitionActive(false)
      setAddOpen(true)
      return
    }
    if (pending.generation !== projectLifecycle.generation || session.isEditing) {
      setBrowserTransitionActive(false)
      setStatus('The project or active edit changed. Choose the prop again after finishing the current edit.')
      setBrowserBrowseSelection(null)
      return
    }
    setBrowserBrowseSelection(pending)
    setBrowserTransitionActive(false)
    setAddOpen(true)
  }, [addOpen, applyWorkspaceAction, editorMode, projectLifecycle.generation, session])

  const chooseBrowserEntryForBuild = (entry: PropBrowserEntry): void => {
    setBrowserBrowseSelection({
      id: entry.id,
      provider: entry.provider,
      generation: projectLifecycle.generation,
    })
  }

  const handleBrowserEntryInsert = (entry: PropBrowserEntry): void => {
    const generation = projectLifecycle.generation
    if (entry.provider !== 'my-prop') {
      insertProp(buildProp(entry.id), { provider: 'built-in', id: entry.id })
      return
    }
    void myProps.load(entry.id).then((source) => {
      if (!projectLifecycle.isGenerationCurrent(generation)) return
      insertProp(source, { provider: 'my-prop', id: entry.id })
    }).catch((error: unknown) => {
      if (projectLifecycle.isGenerationCurrent(generation)) {
        setStatus(error instanceof Error ? error.message : 'Could not load this prop.')
      }
    })
  }

  const handlePropPalettePreview = (partIds: readonly string[], theme: PropPaletteId | null): void => {
    if (theme === null) {
      if (palettePreviewActiveRef.current && session.isEditing) session.cancel()
      palettePreviewActiveRef.current = false
      return
    }
    if (workspaceStateRef.current.workspace !== 'model' || editorMode !== 'object') {
      setStatus('Choose Build to preview an assembly palette.')
      return
    }
    if (session.isEditing && !palettePreviewActiveRef.current) {
      setStatus('Finish the current edit before previewing a palette.')
      return
    }
    try {
      if (!palettePreviewActiveRef.current) {
        session.begin(`Apply ${PROP_PALETTES[theme].name}`)
        palettePreviewActiveRef.current = true
      }
      session.preview((baseline) => applyPropPalette(baseline, partIds, theme).document)
    } catch (error) {
      palettePreviewActiveRef.current = false
      setStatus(error instanceof Error ? error.message : 'Palette preview failed.')
    }
  }

  const handlePropPaletteApply = (theme: PropPaletteId): void => {
    if (!palettePreviewActiveRef.current || !session.isEditing) return
    try {
      const changed = session.commit()
      palettePreviewActiveRef.current = false
      setStatus(changed ? `Applied ${PROP_PALETTES[theme].name} · Cmd/Ctrl+Z to undo` : 'Palette unchanged')
    } catch (error) {
      palettePreviewActiveRef.current = false
      setStatus(error instanceof Error ? error.message : 'Palette apply failed.')
    }
  }

  const propPlacement = usePropPlacement(
    session,
    workspaceState.workspace === 'model' && editorMode === 'object',
    viewportRef,
    (plan) => applyAction(() => {
      commitPropInsert(session, plan)
      selectGroupOnly(plan.rootId)
      setCollapsedGroupIds((current) => new Set([...current, plan.rootId]))
      revealNodeInPartsTree('group', plan.rootId)
      setRecentlyAddedPropName(plan.document.groups.find((group) => group.id === plan.rootId)?.name ?? 'prop')
      const reopenBrowser = restoreBrowserAfterPlacementRef.current
      restoreBrowserAfterPlacementRef.current = false
      setAddOpen(reopenBrowser)
      setStatus(`Placed ${plan.document.groups.find((group) => group.id === plan.rootId)?.name ?? 'prop'} · Edit parts to customize`)
    }, 'Place prop'),
    effectiveHiddenPartIds,
    lockedPartIds,
  )

  useEffect(() => {
    if (propPlacement.ghost !== null) {
      placementBrowserActiveRef.current = true
      return
    }
    if (!placementBrowserActiveRef.current) return
    placementBrowserActiveRef.current = false
    if (restoreBrowserAfterPlacementRef.current) {
      restoreBrowserAfterPlacementRef.current = false
      setAddOpen(true)
    }
  }, [propPlacement.ghost])

  const beginPlacement = (source: ProjectDocument): void => {
    const plan = planPropInsert(
      session.committedDocument,
      source,
      createNodeId('placement'),
      viewportRef.current?.getCameraState()?.target,
    )
    restoreBrowserAfterPlacementRef.current = addOpen && keepAddBrowserOpen
    propPlacement.start(plan)
    setAddOpen(false)
  }

  const handleBrowserEntryPlace = (entry: PropBrowserEntry): void => {
    const generation = projectLifecycle.generation
    if (entry.provider !== 'my-prop') {
      beginPlacement(buildProp(entry.id))
      return
    }
    void myProps.load(entry.id).then((source) => {
      if (projectLifecycle.isGenerationCurrent(generation)) beginPlacement(source)
    }).catch((error: unknown) => {
      if (projectLifecycle.isGenerationCurrent(generation)) {
        setStatus(error instanceof Error ? error.message : 'Could not load this prop.')
      }
    })
  }

  const handleViewportSelectPart = (
    partId: string | null,
    additive = false,
  ): void => {
    if (partId === null) {
      // A plain empty-space click clears the selection; a Shift-click there
      // toggles nothing, so the current selection (or group) stays intact.
      if (!additive) {
        selectOnly(null)
      }
      return
    }
    if (!additive && editorMode === 'object') {
      const target = propSelectionTarget(document, partId, activeProp, selectedGroupId, false)
      if (target.kind === 'group') {
        selectGroupOnly(target.id)
        revealNodeInPartsTree('group', target.id)
        return
      }
    }
    if (additive) {
      toggleSelected(partId)
    } else {
      selectOnly(partId)
    }
    // Reveal the picked row without clearing an active search/filter (the
    // temporary override mirrors other reveal paths and preserves scroll).
    revealNodeInPartsTree('part', partId)
  }

  const { groupsByParent, partsByParent, descendantPartCounts } =
    partsTreeIndex

  const isVisibleInPartsTree = (id: string, kind: 'part' | 'group'): boolean =>
    !partsTreeFilterActive ||
    (kind === 'part'
      ? partsFilter.visiblePartIds.has(id)
      : partsFilter.visibleGroupIds.has(id))

  const renderLevel = (parentId: string | null, depth: number): ReactNode[] => {
    const nodes: ReactNode[] = []

    for (const group of groupsByParent.get(parentId) ?? []) {
      if (!isVisibleInPartsTree(group.id, 'group')) {
        continue
      }
      const groupSelected = selectedGroupId === group.id
      const hasChildren =
        (groupsByParent.get(group.id) ?? []).some((child) =>
          isVisibleInPartsTree(child.id, 'group'),
        ) ||
        (partsByParent.get(group.id) ?? []).some((part) =>
          isVisibleInPartsTree(part.id, 'part'),
        )
      const expanded = !collapsedGroupIds.has(group.id)
      const childListId = `parts-group-${group.id}-children`
      const childNodes = expanded ? renderLevel(group.id, depth + 1) : []
      const descendantPartCount =
        descendantPartCounts.get(group.id) ?? 0

      nodes.push(
        <li
          key={group.id}
          className="group-row"
          data-group-row={group.id}
        >
          <div
            className="group-row-header"
            style={{ paddingLeft: depth * 12 }}
          >
            {hasChildren ? (
              <button
                type="button"
                className="group-disclosure"
                data-group-toggle={group.id}
                aria-label={`${expanded ? 'Collapse' : 'Expand'} ${group.name}`}
                aria-expanded={expanded}
                aria-controls={childListId}
                onClick={() => handleToggleGroupDisclosure(group.id)}
                onKeyDown={(event) =>
                  handlePartsTreeKeyDown(event, 'group', group.id)
                }
              >
                {expanded ? '\u25be' : '\u25b8'}
              </button>
            ) : (
              <span
                className="group-disclosure group-disclosure--spacer"
                aria-hidden="true"
              />
            )}
            <button
              type="button"
              className={
                editorMode === 'animate' && attachPending
                  ? 'group-row-label group-row-label--attach-target'
                  : 'group-row-label'
              }
              style={{ paddingLeft: 3 }}
              data-group-id={group.id}
              data-attach-target={
                editorMode === 'animate' && attachPending ? 'true' : undefined
              }
              data-parent-group={group.parentGroupId ?? ''}
              data-position={formatVec(group.position)}
              data-rotation={`${group.rotation.x},${group.rotation.y},${group.rotation.z},${group.rotation.w}`}
              data-scale={formatVec(group.scale)}
              data-pivot={formatVec(group.pivot)}
              data-descendant-part-count={descendantPartCount}
              aria-pressed={groupSelected}
              ref={(node) => {
                if (node === null) {
                  groupLabelRefs.current.delete(group.id)
                } else {
                  groupLabelRefs.current.set(group.id, node)
                }
              }}
              onClick={(event) => handleSelectGroupRow(event, group.id)}
              onKeyDown={(event) =>
                handlePartsTreeKeyDown(event, 'group', group.id)
              }
            >
              <span className="group-name">{group.name}</span>
              <span
                className="group-count"
                data-group-part-count={descendantPartCount}
                title={`${descendantPartCount} ${
                  descendantPartCount === 1 ? 'part' : 'parts'
                } in this group`}
              >
                {descendantPartCount}
              </span>
              {editorMode === 'animate' && descendantPartCount === 0 && (
                <span className="group-empty-badge" data-group-empty="">
                  Empty
                </span>
              )}
              {instanceRowsByCopyRoot.has(group.id) && (
                <span
                  className="group-link-badge"
                  data-instance-link={group.id}
                  data-instance-status={instanceRowsByCopyRoot.get(group.id)!.status}
                  title={
                    instanceRowsByCopyRoot.get(group.id)!.status === 'current'
                      ? `Linked to ${instanceRowsByCopyRoot.get(group.id)!.sourceGroupId} (current)`
                      : instanceRowsByCopyRoot.get(group.id)!.status === 'stale'
                        ? `Linked to ${instanceRowsByCopyRoot.get(group.id)!.sourceGroupId} — source changed, refresh to update`
                        : `Linked to ${instanceRowsByCopyRoot.get(group.id)!.sourceGroupId} — source missing; detach to edit freely`
                  }
                >
                  Linked · {instanceRowsByCopyRoot.get(group.id)!.status}
                </span>
              )}
              {radialRecipeGroupIds.has(group.id) && (
                <span
                  className="group-recipe-badge"
                  data-radial-recipe={group.id}
                  title="Editable radial assembly recipe · select to adjust layout"
                >
                  Recipe
                </span>
              )}
              {groupSelected && (
                <span className="group-row-action" data-group-action="move">
                  Move
                </span>
              )}
            </button>
            {groupSelected &&
              instanceRolesByGroup.get(group.id)?.role === 'copy' && (
                <>
                  <button
                    type="button"
                    className="group-row-action-button"
                    data-instance-detach={group.id}
                    onClick={() => handleDetachInstance(group.id)}
                  >
                    Detach
                  </button>
                  <button
                    type="button"
                    className="group-row-action-button"
                    data-instance-refresh={group.id}
                    onClick={() => handleRefreshInstance(group.id)}
                  >
                    Refresh
                  </button>
                  <button
                    type="button"
                    className="group-row-action-button"
                    data-instance-source={group.id}
                    onClick={() => handleGoToInstanceSource(group.id)}
                  >
                    Source
                  </button>
                  <span
                    className="group-row-action"
                    data-instance-override={group.id}
                  >
                    <select
                      aria-label="Override source material"
                      data-instance-override-source=""
                      value={instanceOverrideSourceId}
                      onChange={(event) =>
                        setInstanceOverrideSourceId(event.target.value)
                      }
                    >
                      <option value="">Source material…</option>
                      {sourceMaterialIdsForLink(
                        document,
                        instanceLinkForCopy(document, group.id)!,
                      ).map((materialId) => (
                        <option key={materialId} value={materialId}>
                          {document.materials?.find((m) => m.id === materialId)
                            ?.name ?? materialId}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="Override replacement material"
                      data-instance-override-replacement=""
                      value={instanceOverrideReplacementId}
                      onChange={(event) =>
                        setInstanceOverrideReplacementId(event.target.value)
                      }
                    >
                      <option value="">Replacement…</option>
                      {(document.materials ?? []).map((material) => (
                        <option key={material.id} value={material.id}>
                          {material.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="group-row-action-button"
                      data-instance-override-set={group.id}
                      disabled={instanceOverrideSourceId === ''}
                      onClick={() =>
                        handleSetInstanceOverride(
                          group.id,
                          instanceOverrideReplacementId === ''
                            ? null
                            : instanceOverrideReplacementId,
                        )
                      }
                    >
                      Set override
                    </button>
                  </span>
                </>
              )}
            {groupSelected &&
              instanceRolesByGroup.get(group.id)?.role !== 'copy' && (
                <button
                  type="button"
                  className="group-row-action-button"
                  data-instance-create={group.id}
                  onClick={() => handleCreateLinkedCopy(group.id)}
                >
                  Link copy
                </button>
              )}
          </div>
          {expanded && hasChildren && (
            <ul
              id={childListId}
              className="group-children"
              role="group"
              aria-label={`${group.name} contents`}
            >
              {childNodes}
            </ul>
          )}
        </li>,
      )
    }

    for (const part of partsByParent.get(parentId) ?? []) {
      if (!isVisibleInPartsTree(part.id, 'part')) {
        continue
      }
      const selected = selectedPartIds.includes(part.id)
      const hidden = isPartHidden(part.id, partViewState)
      const locked = isPartLocked(part.id, partViewState)
      const indent = 8 + depth * 12

      nodes.push(
        <li
          key={part.id}
          data-part-row={part.id}
          data-part-hidden={hidden ? 'true' : 'false'}
          data-part-locked={locked ? 'true' : 'false'}
        >
          {renamingId === part.id ? (
            <div className="part-row part-row--editing" style={{ paddingLeft: indent }}>
              <span className="part-swatch" aria-hidden="true" />
              <input
                className="part-name-input"
                aria-label="Part name"
                value={renameValue}
                autoFocus
                onChange={(event) => setRenameValue(event.target.value)}
                onBlur={() => {
                  if (!renameCancelledRef.current) {
                    commitRename()
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    commitRename()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    cancelRename()
                  }
                }}
              />
            </div>
          ) : (
            <div className="part-row-wrap">
              <button
                type="button"
                className="part-row"
                style={{ paddingLeft: indent }}
                data-part-id={part.id}
                data-parent-group={part.parentGroupId ?? ''}
                data-position={formatVec(part.position)}
                data-rotation={`${part.rotation.x},${part.rotation.y},${part.rotation.z},${part.rotation.w}`}
                data-scale={formatVec(part.scale)}
                data-vertex-count={part.mesh.vertices.length}
                data-face-count={part.mesh.faces.length}
                data-mapped-face-count={
                  part.mesh.faces.filter((face) => face.textureId !== null)
                    .length
                }
                data-part-hidden={hidden ? 'true' : 'false'}
                data-part-locked={locked ? 'true' : 'false'}
                aria-pressed={selected}
                ref={(node) => {
                  if (node === null) {
                    partRowRefs.current.delete(part.id)
                  } else {
                    partRowRefs.current.set(part.id, node)
                  }
                }}
                onClick={(event) => handleSelectRow(event, part.id)}
                onKeyDown={(event) =>
                  handlePartsTreeKeyDown(event, 'part', part.id)
                }
              >
                <span className="part-swatch" aria-hidden="true" />
                <span className="part-name">{part.name}</span>
                {hidden && (
                  <span
                    className="part-badge part-badge--hidden"
                    data-part-status="hidden"
                  >
                    Hidden
                  </span>
                )}
                {locked && (
                  <span
                    className="part-badge part-badge--locked"
                    data-part-status="locked"
                  >
                    Locked
                  </span>
                )}
                {annularRecipePartIds.has(part.id) && (
                  <span
                    className="part-badge part-badge--recipe"
                    data-annular-recipe={part.id}
                    title="Editable annular recipe · select to adjust dimensions and profile"
                  >
                    Recipe
                  </span>
                )}
              </button>
              <div
                className="part-row-toggles"
                role="group"
                aria-label={`${part.name} visibility and lock`}
              >
                <button
                  type="button"
                  className="part-toggle"
                  data-part-toggle-hidden={part.id}
                  aria-pressed={hidden}
                  aria-label={`${hidden ? 'Show' : 'Hide'} ${part.name}`}
                  title={`${hidden ? 'Show' : 'Hide'} ${part.name}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    handleToggleHidden(part.id)
                  }}
                >
                  {hidden ? 'Show' : 'Hide'}
                </button>
                <button
                  type="button"
                  className="part-toggle"
                  data-part-toggle-lock={part.id}
                  aria-pressed={locked}
                  aria-label={`${locked ? 'Unlock' : 'Lock'} ${part.name}`}
                  title={`${locked ? 'Unlock' : 'Lock'} ${part.name}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    handleToggleLocked(part.id)
                  }}
                >
                  {locked ? 'Unlock' : 'Lock'}
                </button>
              </div>
            </div>
          )}
        </li>,
      )
    }

    return nodes
  }

  // vxdf.4: top workspace bar entry points reuse the existing toggle/status
  // semantics and the guarded WorkspaceAction reducer. Navigation mutates no
  // document state; only transient navigation/status/playback-pause state.
  const selectModelObjectFromBar = (): void => {
    if (workspaceStateRef.current.workspace === 'render') {
      const result = applyWorkspaceAction({
        type: 'select-model-submode',
        submode: 'object',
      })
      if (result.ok) setStatus('Build mode')
      return
    }
    if (editorMode === 'shape') {
      toggleShapeMode()
    } else if (editorMode === 'paint') {
      togglePaintMode()
    } else if (editorMode === 'animate') {
      toggleAnimateMode()
    } else if (
      workspaceStateRef.current.workspace !== 'model' ||
      workspaceStateRef.current.modelSubmode !== 'object'
    ) {
      const result = applyWorkspaceAction({
        type: 'select-model-submode',
        submode: 'object',
      })
      if (result.ok) setStatus('Build mode')
    }
  }

  const selectRenderWorkspace = (): void => {
    if (workspaceStateRef.current.workspace === 'render') {
      return
    }
    const result = applyWorkspaceAction({
      type: 'select-workspace',
      workspace: 'render',
    })
    if (!result.ok) {
      return
    }
    // Render is a non-editing presentation view: pending Animate attachment
    // and pivot toggles are transient and cannot run there. Staged poses are
    // refused by the reducer before we reach this point.
    clearAnimateState()
    // X2: solo is editor-only; Render presentation never inherits it.
    setSoloTarget(null)
    setStatus(
      `Render · presentation view · returns to ${renderReturnDestinationLabel(result.state)}`,
    )
  }

  const returnFromRender = (): void => {
    const result = applyWorkspaceAction({ type: 'return-from-render' })
    if (!result.ok || !result.changed) {
      return
    }
    // X2: solo does not survive a Render round trip (cleared on entry too);
    // existing camera pivot/snapshot restore behavior is untouched.
    setSoloTarget(null)
    setStatus(`Returned to ${workspaceDestinationLabel(result.state)}`)
  }

  const handlePresentationBackgroundSelect = (value: string): void => {
    const plan = planBackgroundSelect(value)
    setCustomBackgroundPending(plan.pendingCustomPicker)
    if (plan.patch !== null) {
      patchPresentation(plan.patch)
    }
  }

  const handlePresentationBackgroundColor = (value: string): void => {
    const patch = backgroundColorPatch(value, presentationBackground)
    if (patch !== null) {
      setCustomBackgroundPending(false)
      patchPresentation(patch)
    }
  }

  const handleSurfaceChannelSelect = (channel: PaintSurfaceChannel): void => {
    setSurfaceChannel(channel)
    setStatus(
      channel === 'height'
        ? 'Height channel · tools paint elevation only'
        : 'Color channel',
    )
  }

  const lightingPanelProps = {
    values: lightingValues,
    ditheredLighting,
    grain: presentation?.grain ?? null,
    disabled: session.isEditing,
    onPatch: patchPresentation,
    lightGesture,
    helpersVisible,
    onHelpersVisibleChange: setHelpersVisible,
    selectedPointLightId,
    onSelectedPointLightChange: setSelectedPointLightId,
    getPointLightPlacementContext: () =>
      viewportRef.current?.getPointLightPlacementContext() ?? null,
    directionSpace: presentation?.directionSpace ?? ('world' as const),
    typedLights: document.lights ?? [],
    lampNodeOptions: [
      ...document.groups.map((group) => ({
        id: group.id,
        label: group.name || group.id,
      })),
      ...document.parts.map((part) => ({
        id: part.id,
        label: part.name || part.id,
      })),
    ],
    lampInspectionRows:
      lampInspection?.rows.map((row) => ({
        id: row.id,
        direction: row.direction,
        worldPosition: row.worldPosition,
        localSlotIndex: row.localSlotIndex,
        directionalSlotIndex: row.directionalSlotIndex,
        aiming: row.aiming,
        fallbackCodes: row.fallbackCodes,
      })) ?? [],
    lampInspectionSummary:
      lampInspection === null
        ? null
        : {
            localSlotsUsed: lampInspection.localSlotsUsed,
            localSlotCapacity: lampInspection.localSlotCapacity,
            legacyPointCount: lampInspection.legacyPointCount,
          },
    lampActiveClipId: activeClip?.id ?? null,
    lampSampleFrame: Math.round(animation.frame),
    ...lampHandlers,
    localFogVolumes: presentation?.localFogVolumes ?? null,
    ...localFogHandlers,
    cinematicTone: presentation?.cinematicTone ?? null,
    ...cinematicToneHandlers,
    seededParticles: presentation?.seededParticles ?? null,
    ...seededParticlesHandlers,
    contactAO: presentation?.contactAO ?? null,
    ...contactAOHandlers,
    contactAOBake,
    onBakeContactAO: handleBakeContactAO,
    artProfiles: ART_PROFILES.map((profile) => ({
      id: profile.id,
      name: profile.name,
      description: profile.description,
      requiredTier: profile.requiredTier,
    })),
    activeArtProfileId,
    artProfileTier,
    artProfilePreview,
    ...artProfileHandlers,
  }

  const cameraManagerProps = {
    selectedNamedCamera,
    selectedNamedCameraId,
    selectedOutputCameraId,
    startupCameraId: document.presentation?.defaultCameraId ?? null,
    namedCameraName,
    onNamedCameraNameChange: setNamedCameraName,
    onCaptureNamedCamera: handleCaptureNamedCamera,
    onRemoveNamedCamera: handleRemoveNamedCamera,
    onToggleStartupCamera: handleToggleStartupCamera,
    onToggleOutputCamera: handleToggleOutputCamera,
    onToggleCameraLock: handleToggleCameraLock,
    cameraHelpersMode,
    onToggleCameraHelpers: () => setCameraHelpersMode((value) => !value),
    pilotName: cameraPilot?.cameraName ?? null,
    onStartCameraPilot: handleStartCameraPilot,
    onApplyCameraPilot: handleApplyCameraPilot,
    onCancelCameraPilot: handleCancelCameraPilot,
    canFocusSelection: primaryPartId !== null || selectedGroupId !== null,
    onFocusSelectionFromCamera: handleFocusSelectionFromCamera,
    onBeginOrbitPivotPick: handleBeginOrbitPivotPick,
    orbitPivotPicked,
    onClearOrbitPivot: handleClearOrbitPivot,
    cameraMoveSpeed,
    onAdjustCameraSpeed: handleAdjustCameraSpeed,
    cameraInspectorDraft,
    onUpdateCameraInspectorDraft: updateCameraInspectorDraft,
    cameraInspectorOrientation,
    cameraInspectorFocalMm,
    sessionIsEditing: session.isEditing,
    onApplyCameraBinding: handleApplyCameraBinding,
    onDetachCameraBinding: handleDetachCameraBinding,
    onApplyCameraInspector: handleApplyCameraInspector,
  }

  // vxdf.5: one timeline controller owned by the stable Animate shell. The
  // dock transports/tracks and the inspector surfaces all read this instance,
  // so resizing, collapsing, switching sidebar tabs or selecting parts keeps
  // clip/frame selection and in-progress drafts intact.
  const animationTimelineKeyActionReason = useMemo(
    () =>
      createAnimationTimelineKeyActionReasonResolver({
        evaluate: (intent, target) => evaluateAnimationPolicy(intent, target),
        targetForNode: animationEditTargetForNode,
        isCameraLocked: (cameraId) =>
          namedCameras(document).find((camera) => camera.id === cameraId)
            ?.locked === true,
      }),
    [animationEditTargetForNode, document, evaluateAnimationPolicy],
  )
  const animationTimelineEditReasons: AnimationTimelineEditReasons = {
    autoKey: animationPanelActionReasons.autoKey,
    setKey: animationPanelActionReasons.setKey,
    deleteKey: null,
    moveKey: null,
  }
  const animationTimelineBlockNotice =
    editorMode === 'animate' && animationEditSubmode === 'rig'
      ? 'Rig editing · Auto Key and animation key actions are unavailable. Switch to Pose to pose or key.'
      : null
  const bakePreviewBlockReason = animationActionBlockReason('bake-preview')
  const bakeCommitBlockReason = animationActionBlockReason('bake-commit')
  const twoBoneDisabledReason =
    bakePreviewBlockReason ??
    (!canSolve
      ? 'Finish the current edit or resolve staged work before previewing a bake.'
      : null)
  const twoBoneCommitDisabledReason =
    bakeCommitBlockReason ??
    (!canSolve
      ? 'Finish the current edit or resolve staged work before committing a bake.'
      : null)
  const animationTimelineProps: AnimationTimelineProps = {
    document,
    activeClip,
    selectedNodeId,
    selectedNodeName: selectedNode?.name ?? null,
    repeatSelectedNodeIds: [...selectedPartIds, ...(selectedGroupId ? [selectedGroupId] : [])],
    onRepeatNodeTracks: (sourceClipId, targetName, cycles, nodeIds) => {
      if (animationWorkspace.getSnapshot().playing || session.isEditing) return 'Pause playback and finish the active edit before repeating tracks.'
      const source = document.clips.find(clip => clip.id === sourceClipId)
      if (!source || activeClip?.id !== sourceClipId) return 'Source clip changed. Reopen the repeat panel and inspect the active clip.'
      const targetEnd = source.endFrame * cycles
      if (!Number.isSafeInteger(targetEnd)) return 'The repeated duration exceeds the safe frame range.'
      const targetClipId = createNodeId('clip')
      const result = session.withHistoryLabel('Repeat tracks', () => liveApi.execute({
        dslVersion: 1,
        baseRevision: session.revision,
        label: `Repeat ${source.name} tracks`,
        commands: [
          { type: 'create-clip', clipId: targetClipId, name: targetName, endFrame: targetEnd, loop: true },
          { type: 'repeat-node-tracks', sourceClipId, clipId: targetClipId, cycles, nodeIds: [...nodeIds] },
        ],
      }))
      if (!result.ok) {
        const message = result.issues[0]?.message ?? 'Repeat tracks failed preflight.'
        setStatus(message)
        return message
      }
      animationWorkspace.setActiveClip(targetClipId)
      animationWorkspace.setFrame(0)
      setStatus(`Repeated ${nodeIds.length} track${nodeIds.length === 1 ? '' : 's'} into ${targetName}`)
      return null
    },
    selectedNodeEditable: selectedNodeTransformable,
    // X17/L2: per-node editability so a motion target resolved from a
    // selected key (possibly a locked branch) is gated at preview too.
    nodeEditable: (nodeId: string) => {
      const target = animationEditTargetForNode(nodeId)
      return target.kind === 'node' && target.locked !== true && target.hidden !== true
    },
    selectedScale: selectedAnimationScale,
    // F2: live leaves (transport/tracks/panel attrs) subscribe via this
    // controller; frame/playing/staged/autoKey props stay structural.
    animationWorkspace,
    frame: animation.frame,
    playing: animation.playing,
    staged: animationStaged,
    autoKey: animation.autoKey,
    onToggleAutoKey: handleAnimationToggleAutoKey,
    onCreateClip: handleCreateAnimationClip,
    applyTextureEdit: (edit) => applyAction(() => {
      session.apply(edit)
      setStatus('Updated texture animation')
    }, 'Update texture animation'),
    applyClipEdit: (edit) => applyAction(() => {
      session.apply(edit)
      setStatus('Updated clip')
    }, 'Update clip'),
    onRouteCatalogEdit: (commands, label) => applyAction(() => {
      const result = liveApi.execute({
        dslVersion: 1,
        baseRevision: session.revision,
        label,
        commands: [...commands],
      })
      if (!result.ok) throw new Error(result.issues[0]?.message ?? 'Route bake refused')
      setStatus(label)
    }, label),
    geometryReview: activeClip && <GeometryReview
      key={JSON.stringify([projectLifecycle.generation, session.revision, activeClip.id])}
      clip={activeClip} parts={document.parts} selected={selectedPartIds}
      disabled={animation.playing || animationStaged || session.isEditing}
      inspect={(query) => liveApi.inspectDetails(query)}
      inspectAsync={liveApi.inspectDetailsAsync}
      renderSheet={liveApi.renderScene}
      jump={(ids, frame) => {
        animationWorkspace.setFrame(frame)
        setSelectedGroupId(null)
        setSelectedPartIds([...ids])
        setSelectedFaceIds([])
        setSelectedCornerIds([])
      }}
    />,
    onEditMarker: (id, name, frame) => applyAction(() => {
      if (!activeClip) return
      session.apply(editMarker(activeClip.id, id ?? createNodeId('marker'), name === null ? null : { name, frame }))
      setStatus(name === null ? 'Removed marker' : 'Saved marker')
    }, name === null ? 'Remove marker' : 'Save marker'),
    onRenameClip: handleRenameAnimationClip,
    onDeleteClip: handleDeleteAnimationClip,
    onSelectNode: handleSelectAnimationNode,
    onSelectClip: (clipId) =>
      animationWorkspace.setActiveClip(clipId),
    onScrub: (nextFrame) =>
      animationWorkspace.setFrame(nextFrame),
    onTogglePlay: () => animationWorkspace.togglePlay(),
    onToggleLoop: handleAnimationToggleLoop,
    onCloseLoop: handleAnimationCloseLoop,
    onPastePoseClipboard: handlePastePoseClipboard,
    onCloseRangeLoop: handleCloseRangeLoop,
    onApplyMotionPreset: handleApplyMotionPreset,
    vertexSnapEnabled: vertexSnapEnabled,
    onToggleVertexSnap: handleToggleVertexSnap,
    onSetLength: handleAnimationSetLength,
    onSetKey: handleAnimationSetKey,
    onMoveKey: handleAnimationMoveKey,
    onDeleteKey: handleAnimationDeleteKey,
    selectedCameraId: selectedNamedCameraId,
    selectedCameraName:
      selectedNamedCamera === undefined
        ? null
        : selectedNamedCamera.name,
    selectedCameraLocked:
      selectedNamedCamera?.locked === true,
    onSelectCamera: (cameraId) => {
      setSelectedNamedCameraId(cameraId)
    },
    onSetCameraKey: handleAnimationSetCameraKey,
    onMoveCameraKey: handleAnimationMoveCameraKey,
    onDeleteCameraKey: handleAnimationDeleteCameraKey,
    onInsertCameraCut: handleAnimationInsertCameraCut,
    onRetimeCameraCut: handleAnimationRetimeCameraCut,
    onRemoveCameraCut: handleAnimationRemoveCameraCut,
    onApplyCameraPreset: handleAnimationApplyCameraPreset,
    onApplyCameraFollow: handleAnimationApplyCameraFollow,
    onApplyCameraFlythrough: handleAnimationApplyCameraFlythrough,
    cameraPathEditing: flythroughEditing,
    cameraPathPoints: flythroughPoints,
    cameraPathClosed: flythroughClosed,
    cameraPathSelectedIndex: flythroughSelectedPoint,
    onToggleCameraPathEditing: handleToggleCameraPathEditing,
    onCameraPathClosedChange: setFlythroughClosed,
    onCameraPathSelectPoint: setFlythroughSelectedPoint,
    onCameraPathAddPoint: handleCameraPathAddPoint,
    onCameraPathRemovePoint: handleCameraPathRemovePoint,
    onCameraPathReset: handleCameraPathReset,
  }
  const animationTimelineController =
    useAnimationTimelineController(animationTimelineProps)
  const animationTimelineSelectedKeyTarget: AnimationTimelineKeyTarget | null =
    animationTimelineController.selectedKey === null
      ? null
      : {
          kind: animationTimelineController.selectedKey.targetKind,
          id: animationTimelineController.selectedKey.nodeId,
        }
  const animationDockActive = workspaceState.workspace === 'animate'
  const effectiveWorkspacePanelState = useMemo<WorkspacePanelState>(
    () =>
      animationDockActive || workspacePanelState.dock.collapsed
        ? workspacePanelState
        : {
            ...workspacePanelState,
            dock: { ...workspacePanelState.dock, collapsed: true },
          },
    [animationDockActive, workspacePanelState],
  )

  const selectionLabel =
    selectedGroupId !== null
      ? 'group selected'
      : selectedPartIds.length === 0
        ? 'no selection'
        : `${selectedPartIds.length} selected`

  const editorCommands = [
            { id: 'frame-scene', label: 'Frame scene', aliases: ['focus everything', 'show all', 'zoom to fit'], title: 'Center visible geometry in the viewport', disabled: !sceneHasVisibleGeometry, unavailableReason: 'Scene has no visible geometry', run: () => viewportRef.current?.frameScene() },
            { id: 'frame-selection', label: 'Center selection', aliases: ['focus selected', 'zoom to selection', 'frame selected parts'], title: selectedNodeTransformable ? 'Center the selected part or group in the viewport' : 'Select a visible part or group first', detail: selectedNode?.name ? `Center ${selectedNode.name} without changing the model` : `${selectedPartIds.length} selected`, disabled: selectedGroupId === null && primaryPartId === null, unavailableReason: 'Select a visible part or group first', run: () => viewportRef.current?.frameSelection() },
            { id: 'repeat-around', label: 'Adjust repeat around', aliases: ['repeat around', 'radial repeat', 'change count around'], title: recipePanelTarget?.kind === 'radial' ? 'Focus the selected radial assembly controls' : 'Select a radial assembly group to change its repeat count', disabled: recipePanelTarget?.kind !== 'radial', unavailableReason: 'Select a radial assembly group first', run: () => { setSidebarTab('parts'); requestAnimationFrame(() => sidebarRef.current?.querySelector<HTMLElement>('[data-recipe-panel]')?.scrollIntoView({ block: 'center' })) } },
            { id: 'group', label: 'Group selected parts', aliases: ['combine selection', 'organize parts'], title: groupBlockReason ?? 'Group two or more sibling parts', disabled: !canGroup, unavailableReason: groupBlockReason ?? 'Select two or more editable sibling parts', run: handleGroup },
            { id: 'duplicate', label: 'Duplicate selected part', aliases: ['copy part', 'make a copy'], title: primaryPartEditable ? 'Create an independent copy' : primaryPartBlockReason ?? 'Select an editable part first', disabled: editorMode !== 'object' || !primaryPartEditable, unavailableReason: editorMode !== 'object' ? 'Available in Build mode' : primaryPartBlockReason ?? 'Select an editable part first', run: handleDuplicate },
            ...(() => {
              const availability = describeRepeatAvailability(repeatRecord, document, {
                selectionNodeId: selectedNodeId,
                viewState: partViewState,
                gestureActive: session.isEditing || bevelPreview !== null || transformPosePreview !== null,
              })
              const entry = repeatCommandEntry(availability)
              return [{
                ...entry,
                disabled: entry.disabled || editorMode !== 'object',
                unavailableReason: editorMode !== 'object' ? 'Available in Build mode' : entry.unavailableReason,
                run: handleRepeatLast,
              }]
            })(),
            { id: 'mirror-x', label: 'Mirror selected part or group across X', aliases: ['flip part', 'reflect left right', 'mirrored counterpart'], title: duplicateTargetId !== null ? 'Create a guarded mirrored counterpart through the parent origin' : 'Select a part or group first', disabled: editorMode !== 'object' || duplicateTargetId === null, unavailableReason: editorMode !== 'object' ? 'Available in Build mode' : 'Select a part or group first', run: () => handleMirror('x') },
            { id: 'drop-ground', label: 'Place selection on the ground', aliases: ['ground', 'drop to ground', 'sit on floor'], title: 'Move selected editable parts or group to the ground', detail: selectedNode?.name ? `${selectedNode.name} · rests on Y = 0 · distances in metres` : 'Selected roots rest on Y = 0 · distances in metres', disabled: editorMode !== 'object' || !selectedNodeTransformable, unavailableReason: editorMode !== 'object' ? 'Available in Build mode' : 'Select an editable part or group first', run: handleDropToGround },
            { id: 'bevel', label: 'Round selected edges', aliases: ['bevel', 'round edges', 'soften corners'], title: 'Open the reversible bevel preview for selected corners', detail: bevelPreview !== null ? 'Preview open · cancel or apply from Shape properties' : 'Select corners on one editable part · width in metres · preview before applying', disabled: editorMode !== 'shape' || bevelEdgeControl.disabled || bevelPreview !== null, unavailableReason: editorMode === 'shape' ? bevelEdgeControl.hint : 'Switch to Edit shape and select corners first', run: handleOpenBevelPreview },
            { id: 'pull-face', label: 'Pull the selected face', aliases: ['extrude face', 'whole face pull', 'lengthen face'], title: 'A whole-face pull starts from its amber viewport arrow', detail: effectiveFaceId === null ? 'Select one editable face in Edit shape first' : `Selected face on ${primaryPart?.name ?? 'part'} · distance in metres · Esc cancels`, disabled: editorMode !== 'shape' || effectiveFaceId === null || !primaryPartEditable, unavailableReason: editorMode !== 'shape' ? 'Switch to Edit shape first' : 'Select one editable face first', run: () => setStatus('Drag the selected face’s amber arrow to preview its pull · release to commit · Esc cancels') },
            { id: 'snap', label: snapEnabled ? 'Turn snapping off' : 'Turn snapping on', aliases: ['snap', 'grid movement', 'precision'], title: 'Toggle transform snapping', detail: `${snapSettings.distance} m · ${snapSettings.angleDegrees}° · ${snapSettings.scale * 100}%`, run: () => setSnapEnabled((value) => !value) },
            { id: 'save', label: 'Save project', aliases: ['save', 'write file'], title: projectIsDirty ? 'Save unsaved project changes' : 'Save project', disabled: savingProject, unavailableReason: 'Save is already running', run: () => { void handleSaveProject() } },
            { id: 'add-prop', label: 'Add a shape or prop', aliases: ['add', 'library', 'props', 'premade', 'compendium'], title: 'Open the prop library and add another item', run: () => { addOpenerRef.current = window.document.querySelector('[data-toolbar-add]'); setAddOpen(true) } },
            { id: 'build', label: 'Switch to Build', aliases: ['object mode', 'object', 'build mode', 'model', 'modeling', 'move objects', 'part actions'], title: 'Return to whole-part editing and Part actions', run: selectModelObjectFromBar },
            { id: 'shape', label: 'Edit shape', aliases: ['shape mode', 'shape', 'faces', 'edges', 'corners', 'pull face'], title: 'Edit faces, edges and corners', run: toggleShapeMode },
            { id: 'paint', label: 'Open Paint', aliases: ['color', 'texture', 'brush'], title: 'Switch to Paint workspace', run: togglePaintMode },
            { id: 'reset-workspace-layout', label: 'Reset workspace layout', aliases: ['reset layout', 'panel layout', 'default panels', 'clear saved layout'], title: layoutCanPersist ? 'Clear saved panel sizes and collapse states, then restore the default layout' : WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING, disabled: !layoutCanPersist, unavailableReason: WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING, run: handleResetWorkspaceLayout },
          ] satisfies readonly EditorCommand[]

  return (
    <div
      ref={appRootRef}
      className="app"
      data-app-id={APP_ID}
      data-texture-count={document.textures.length}
      data-part-count={document.parts.length}
      data-hidden-part-count={hiddenPartIds.size}
      data-locked-part-count={lockedPartIds.size}
      data-selected-group-id={selectedGroupId ?? ''}
      data-rig-primary-target={rigTreeView.primaryTargetId ?? ''}
      data-rig-hidden-selection={
        rigTreeView.primaryTargetHidden || rigTreeView.hiddenSelectionIds.length > 0
          ? 'true'
          : 'false'
      }
      data-rig-control-lock-count={rigControlsMask.lockedIds.size}
      data-rig-mesh-hidden-count={rigMeshMask.hiddenIds.size}
      data-editor-mode={editorMode}
      data-workspace={workspaceState.workspace}
      data-model-submode={workspaceState.modelSubmode}
      data-render-return={workspaceState.renderReturn ?? ''}
      data-animation-edit-submode={animationEditSubmode}
      data-animation-edit-switch-blocked={
        animationEditSwitchReason !== null ? 'true' : 'false'
      }
      data-display-mesh-mode={viewportDisplayEffective.meshMode}
      data-display-wire-mode={viewportDisplay.lastWireMode}
      data-display-grid={viewportDisplayEffective.grid ? 'true' : 'false'}
      data-display-xray={viewportDisplayEffective.xray ? 'true' : 'false'}
      data-display-bones={viewportDisplayEffective.bones ? 'true' : 'false'}
      data-rig-bone-style={rigViewportPreferences.style}
      data-rig-bone-xray={rigViewportPreferences.boneXray ? 'true' : 'false'}
      data-display-editor-overrides={
        viewportDisplayEffective.editorOverrides ? 'true' : 'false'
      }
      data-display-clean-view={viewportDisplayEffective.cleanView ? 'true' : 'false'}
      data-set-pivot={setPivotEnabled ? 'true' : 'false'}
      data-attach-pending={attachPending ? 'true' : 'false'}
      data-shape-point-editing={shapePointEditing ? 'true' : 'false'}
      data-paint-tool={paintTool}
      data-paint-color={paintColor}
      data-surface-channel={surfaceChannel}
      data-height-value={heightValue}
      data-paint-brush-size={paintBrushSize}
      data-texture-size={`${currentTextureSize.width}x${currentTextureSize.height}`}
      data-dithered-lighting={ditheredLighting ? 'true' : 'false'}
      data-lighting-preview={normalLitPreview ? 'true' : 'false'}
      data-antialias={presentationAntialias ? 'true' : 'false'}
      data-outlines={presentationOutlines ? 'true' : 'false'}
      data-presentation-background={presentationBackgroundValue}
      data-importing={importing ? 'true' : 'false'}
      data-import-phase={importPhase ?? ''}
      data-animation-active-clip-id={animation.activeClipId ?? ''}
      data-animation-frame={Math.round(animation.frame)}
      data-animation-playing={animation.playing ? 'true' : 'false'}
      data-animation-staged={animationStaged ? 'true' : 'false'}
      data-animation-tool={
        editorMode === 'animate' && animationEditSubmode === 'pose'
          ? animateTool
          : ''
      }
      data-animation-target-scale={
        selectedAnimationScale === null
          ? ''
          : formatVec(selectedAnimationScale)
      }
      data-turntable-open={turntableOpen ? 'true' : 'false'}
      data-intersection-scope={intersectionFeedback?.scope ?? ''}
      data-intersection-pair-count={intersectionFeedback?.pairs.length ?? 0}
      data-intersection-aabb-only-count={
        intersectionFeedback?.aabbOnlyCount ?? 0
      }
      data-focused-intersection-pair={focusedIntersectionPair?.pairId ?? ''}
      data-unsaved-recovered={recoveredBanner !== null ? 'true' : 'false'}
    >
      <LiveRootAnimationAttributes
        workspace={animationWorkspace}
        rootRef={appRootRef}
        selectedNodeId={selectedNodeId}
        fallbackScale={selectedNode?.scale ?? null}
      />
      <div
        className="app-workspace-shell"
        data-app-workspace-shell=""
        onPointerDownCapture={handleWorkspaceShellPointerDownCapture}
        onPointerUpCapture={clearWorkspaceShellResize}
        onPointerCancelCapture={clearWorkspaceShellResize}
        onKeyDownCapture={handleWorkspaceShellKeyDownCapture}
      >
        <WorkspaceShell
          ref={workspaceShellRef}
          className="workspace-shell--editor"
          labels={EDITOR_WORKSPACE_SHELL_LABELS}
          stageElementId="workspace-viewport"
          panelState={effectiveWorkspacePanelState}
          onPanelStateChange={handleWorkspacePanelStateChange}
          header={
            <div className="toolbar" aria-label="Toolbar">
              <div className="titlebar">
          <span className="brand">
            <span className="brand-mark" aria-hidden="true" />
            {APP_NAME}
          </span>
          <span className="titlebar-note">Low-poly workstation</span>
          {/* 15i: project + save state + active job live in the titlebar,
              outside both sidebar tab bodies, so they stay visible with
              Parts scrolled or Agent open. */}
          <span
            className="titlebar-project"
            data-project-chrome=""
            title={projectChrome.label}
          >
            <span
              className="titlebar-project-name"
              data-project-name=""
              title={projectChrome.name}
            >
              {projectChrome.name}
            </span>
            <span
              className={`titlebar-save-state titlebar-save-state--${projectChrome.tone}`}
              data-project-save-state={projectChrome.tone}
            >
              {projectChrome.tone === 'unsaved' ? '● Unsaved' : projectChrome.stateLabel}
            </span>
            {/* X13: recovery health is separate from explicit Save state and
                only reads existing coordinator counters (no new writes). */}
            {(() => {
              const health = describeRecoveryHealth({
                isDirty: projectIsDirty,
                hasPersistedState: recoveryCoordinator.hasPersistedState,
                pendingCount: recoveryCoordinator.pendingCount,
                inFlight: recoveryCoordinator.inFlight,
                storageFailureCount: recoveryCoordinator.storageFailureCount,
                storageAvailable: browserUnsavedRecoveryStorage() !== null,
                lastPersistedAt: recoveryCoordinator.lastPersistedAt,
                lastFailureAt: recoveryCoordinator.lastFailureAt,
                lastPersistedSequence: recoveryCoordinator.lastPersistedSequence,
                lastFailureSequence: recoveryCoordinator.lastFailureSequence,
              })
              return (
                <span
                  className="titlebar-recovery-health"
                  data-recovery-health={health.state}
                  role="status"
                >
                  {health.label}
                </span>
              )
            })()}
            {/* fpi: a project folded back from the recovery snapshot says so
                and offers the explicit discard; saving or replacing clears
                both the banner and the stored snapshot. */}
            {recoveredBanner !== null && projectIsDirty && (
              <span
                className="titlebar-unsaved-recovery"
                data-unsaved-recovery=""
                title={`Recovered unsaved work for ${recoveredBanner}`}
              >
                <span>Recovered unsaved project</span>
                <span>See File for recovery options</span>
              </span>
            )}
            {currentActiveOperation !== null && (
              <span
                className="titlebar-active-operation"
                data-active-operation=""
                aria-busy="true"
              >
                {currentActiveOperation}
              </span>
            )}
            {currentActiveOperation === null &&
              currentOperation.tone === 'error' && (
                <span
                  className="titlebar-active-operation titlebar-active-operation--error"
                  data-active-operation-error=""
                >
                  Error
                </span>
              )}
            {currentActiveOperation === null &&
              currentOperation.tone === 'cancelled' && (
                <span
                  className="titlebar-active-operation titlebar-active-operation--cancelled"
                  data-active-operation-cancelled=""
                >
                  Cancelled
                </span>
              )}
          </span>
          <CommandSearch commands={editorCommands} />
          {contextMenu !== null && (
            <ViewportContextMenu
              commands={contextCommandsForTarget(editorCommands, contextMenu.target)}
              x={Math.min(contextMenu.x, window.innerWidth - 340)}
              y={Math.min(contextMenu.y, window.innerHeight - 320)}
              onClose={closeContextMenu}
            />
          )}
          <span className="titlebar-status">
            <span className="status-led" aria-hidden="true" />
            {desktopRuntime ? 'Desktop' : 'WebGL'}
          </span>
            <button
              type="button"
              data-project-save=""
              data-project-dirty={projectIsDirty ? 'true' : 'false'}
              aria-busy={savingProject}
              title={
                savingProject
                  ? 'Saving…'
                  : projectIsDirty
                    ? 'Save project (unsaved changes)'
                    : 'Save project'
              }
              disabled={savingProject}
              onClick={handleSaveProject}
            >
              Save
            </button>
            <button
              type="button"
              aria-keyshortcuts="Meta+Z Control+Z"
              onClick={handleUndo}
              disabled={!canUndo && !session.isEditing}
            >
              Undo
            </button>
            <button
              type="button"
              aria-keyshortcuts="Meta+Shift+Z Control+Shift+Z"
              data-redo=""
              onClick={handleRedo}
              disabled={!canRedo || session.isEditing}
            >
              Redo
            </button>
          <button
            type="button"
            className="toolbar-add-action"
            data-toolbar-add=""
            data-open-add-browser=""
            aria-label="Add"
            aria-haspopup="dialog"
            aria-expanded={addOpen}
            title="Add a shape or prop"
            onClick={(event) => { addOpenerRef.current = event.currentTarget; setAddOpen((open) => !open) }}
          >
            + Add
          </button>
        </div>

        {(addOpen || browserTransitionActive || (keepAddBrowserOpen && propPlacement.ghost !== null)) && (
          <div ref={addMenuRef} className="add-drawer" hidden={!addOpen && !browserTransitionActive}>
            <PropBrowser
              entries={browserPropEntries}
              previewRevision={BUILT_IN_CATALOG_PREVIEW_REVISION}
              previewGeneration={projectLifecycle.generation}
              onLoadThumbnail={loadCatalogThumbnail}
              onInsertEntry={handleBrowserEntryInsert}
              onPlaceEntry={browserBrowseOnly ? undefined : handleBrowserEntryPlace}
              onPlaceWheel={(options) => beginPlacement(createConfiguredWheel(options))}
              primitiveOptions={primitiveOptions}
              addSegments={addSegments}
              addSmoothShading={addSmoothShading}
              setAddSegments={setAddSegments}
              setAddSmoothShading={setAddSmoothShading}
              handleAdd={handleAdd}
              browseOnly={browserBrowseOnly}
              selectedBrowseId={browserBrowseSelection?.id ?? null}
              selectedBrowseKey={browserBrowseSelection?.provider ? `${browserBrowseSelection.provider}:${browserBrowseSelection.id}` : null}
              onChooseForBuild={chooseBrowserEntryForBuild}
              onSwitchToBuild={beginBrowserWorkspaceSwitch}
              query={browserQuery}
              category={browserCategory}
              onQueryChange={(query) => { setBrowserQuery(query); setBrowserFocusKey(null) }}
              onCategoryChange={(category) => { setBrowserCategory(category); setBrowserFocusKey(null) }}
              onFocusKeyChange={setBrowserFocusKey}
              focusKey={browserFocusKey}
              gridScrollTop={browserGridScrollTop}
              onGridScrollChange={setBrowserGridScrollTop}
              keepOpen={keepAddBrowserOpen}
              onKeepOpenChange={setKeepAddBrowserOpen}
              recentlyAddedName={recentlyAddedPropName}
              onFrameAddedProp={() => viewportRef.current?.frameSelection()}
              visible={addOpen}
              onClose={() => setAddOpen(false)}
            />
          </div>
        )}

        <WorkspaceBar
          workspace={workspaceState}
          panelState={workspacePanelState}
          onSelectModelObject={selectModelObjectFromBar}
          onSelectModelShape={toggleShapeMode}
          onTogglePaint={togglePaintMode}
          onToggleAnimate={toggleAnimateMode}
          onSelectRender={selectRenderWorkspace}
          onReturnFromRender={returnFromRender}
          onTogglePanel={toggleWorkspacePanel}
        />

        {animationDockActive && (
          <div
            className="workspace-dock-toggle"
            role="group"
            aria-label="Animation timeline dock"
            data-workspace-dock-toggle-group=""
          >
            <button
              type="button"
              data-workspace-panel-toggle="dock"
              aria-expanded={!workspacePanelState.dock.collapsed}
              aria-label={
                workspacePanelState.dock.collapsed
                  ? 'Show timeline dock'
                  : 'Hide timeline dock'
              }
              title={
                workspacePanelState.dock.collapsed
                  ? 'Show timeline dock (keeps its height)'
                  : 'Hide timeline dock (double-click or Enter on its separator also toggles)'
              }
              onClick={() => toggleWorkspacePanel('dock')}
            >
              {workspacePanelState.dock.collapsed
                ? 'Show Timeline'
                : 'Timeline'}
            </button>
          </div>
        )}

        <WorkspaceRenderBar
          active={workspaceState.workspace === 'render'}
          lightingPanelProps={lightingPanelProps}
          cameraControls={<WorkspaceCameraManager {...cameraManagerProps} />}
          exporting={exporting}
          exportError={exportError}
          exportGlbButtonRef={exportGlbButtonRef}
          exportSpriteButtonRef={exportSpriteButtonRef}
          exportGifButtonRef={exportGifButtonRef}
          onOpenGlbExport={handleOpenGlbExport}
          onOpenTurntable={handleOpenTurntable}
          onOpenGifExport={handleOpenGifExport}
          exportSummary={renderExportSummary}
        />

        <div className="toolbar-controls">
          <details name="project-toolbar" className="toolbar-menu toolbar-menu--file" data-toolbar-menu="file">
            <summary>File</summary>
          <div
            className="toolbar-group toolbar-group--files"
            aria-label="Project files"
          >
            <button
              type="button"
              data-project-new-session=""
              title="Start a new session (unsaved changes ask first)"
              onClick={handleNewSessionClick}
            >
              New Session
            </button>
            <button
              type="button"
              data-project-open=""
              onClick={handleOpenProjectClick}
            >
              Open
            </button>
            <button
              type="button"
              data-import-model=""
              aria-busy={importing}
              title="Import an editable .glb, or a .gltf with its .bin and image files"
              onClick={handleImportModelClick}
            >
              Import Model
            </button>
            <label
              className="import-simplify-toggle"
              title="Merge and pack only the newly imported parts into one editable texture sheet as part of the import"
            >
              <input
                type="checkbox"
                data-simplify-on-import=""
                checked={simplifyOnImport}
                disabled={importing}
                onChange={(event) => {
                  setSimplifyOnImport(event.currentTarget.checked)
                  setPendingSimplifyImport(null)
                }}
              />
              Simplify on Import
            </label>
            {/* 15i: import failures stay beside Import Model, not only in
                the sidebar status block at the end of the Parts scroll. */}
            {importError !== null && (
              <span
                className="toolbar-operation-error"
                data-import-error-inline=""
              >
                {importError}
              </span>
            )}
            {/* 15i: save/open failures stay beside the file actions. */}
            {fileError !== null && (
              <span
                className="toolbar-operation-error"
                data-file-error-inline=""
              >
                {fileError}
              </span>
            )}
            <button
              type="button"
              data-simplify-model=""
              aria-label="Simplify Model"
              title="Preview seam merges separately from the optional editable texture sheet pack"
              disabled={simplifyModelControl.disabled}
              onClick={() => handleSimplifyModel()}
            >
              Simplify Model
            </button>
            {simplifyPreview !== null && (
              <div
                className="simplify-preview"
                data-simplify-panel=""
                role="group"
                aria-label="Simplify Model preview"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  flexWrap: 'wrap',
                }}
              >
                <span data-simplify-geometry="">
                  {formatSimplifyGeometry(simplifyPreview.geometry)}
                </span>
                <span data-simplify-sheet="">
                  {formatSimplifyPacking(simplifyPreview.packing)}
                </span>
                {simplifyPreviewIsStale(
                  simplifyPreview,
                  session.revision,
                  session.generation,
                ) ? (
                  <span data-simplify-stale="">
                    Preview stale · reopen Simplify Model
                  </span>
                ) : (
                  <>
                    {simplifyPreview.canApplyGeometry && (
                      <button
                        type="button"
                        data-simplify-apply-geometry=""
                        aria-label="Apply Simplify Model geometry changes only"
                        title="Merge seams without changing texture layout"
                        disabled={simplifyModelControl.disabled}
                        onClick={() =>
                          handleApplySimplifyPreview('geometry')
                        }
                      >
                        Apply geometry only
                      </button>
                    )}
                    {simplifyPreview.canApplyPacking && (
                      <button
                        type="button"
                        data-simplify-apply-pack=""
                        aria-label={
                          simplifyPreview.geometry.changed
                            ? 'Apply Simplify Model geometry and pack one sheet'
                            : 'Pack visible unlocked parts into one editable texture sheet'
                        }
                        title={
                          simplifyPreview.geometry.changed
                            ? 'Merge seams and repack the scope into one editable sheet'
                            : 'Geometry is unchanged; this only changes texture layout'
                        }
                        disabled={simplifyModelControl.disabled}
                        onClick={() => handleApplySimplifyPreview('pack')}
                      >
                        {simplifyPreview.geometry.changed
                          ? 'Apply geometry + pack sheet'
                          : 'Pack texture sheet only'}
                      </button>
                    )}
                  </>
                )}
                <button
                  type="button"
                  data-simplify-cancel=""
                  aria-label="Cancel Simplify Model preview"
                  title="Cancel without changing the document, selection, textures or links"
                  onClick={handleCancelSimplifyPreview}
                >
                  Cancel
                </button>
              </div>
            )}
            {pendingSimplifyImport !== null && (
              <>
                <button
                  type="button"
                  data-import-without-simplify=""
                  aria-label="Import the pending model without Simplify on Import"
                  title="Import the same model unsimplified"
                  disabled={importing}
                  onClick={handleImportWithoutSimplify}
                >
                  Import without Simplify
                </button>
                <button
                  type="button"
                  data-import-simplify-retry="16"
                  aria-label="Retry the pending import with 16 pixel solid islands"
                  title="Retry the import with 16 px solid islands"
                  disabled={importing}
                  onClick={() => handleRetrySimplifyImport(16)}
                >
                  Retry import 16 px
                </button>
                <button
                  type="button"
                  data-import-simplify-retry="8"
                  aria-label="Retry the pending import with 8 pixel solid islands"
                  title="Retry the import with 8 px solid islands"
                  disabled={importing}
                  onClick={() => handleRetrySimplifyImport(8)}
                >
                  Retry import 8 px
                </button>
              </>
            )}
            {simplifyOverflow !== null && (
              <>
                <button
                  type="button"
                  data-simplify-retry="16"
                  aria-label="Retry Simplify Model with 16 pixel solid islands"
                  title="Retry with 16 px solid islands"
                  disabled={simplifyModelControl.disabled}
                  onClick={() => handleRetrySimplifyModel(16)}
                >
                  Retry 16 px
                </button>
                <button
                  type="button"
                  data-simplify-retry="8"
                  aria-label="Retry Simplify Model with 8 pixel solid islands"
                  title="Retry with 8 px solid islands"
                  disabled={simplifyModelControl.disabled}
                  onClick={() => handleRetrySimplifyModel(8)}
                >
                  Retry 8 px
                </button>
              </>
            )}
            {recoveredBanner !== null && projectIsDirty && (
                <button
                  type="button"
                  data-unsaved-recovery-discard=""
                  title="Discard the recovered unsaved project and start a new session"
                  onClick={handleDiscardRecoveredProject}
                >
                  Discard recovery
                </button>
            )}
            <CheckpointPanel session={session} />
            <input
              ref={projectFileInputRef}
              type="file"
              accept=".lowpoly,application/zip"
              hidden
              data-project-file-input=""
              onChange={handleProjectFileChange}
            />
            <input
              ref={(node) => {
                importFileInputRef.current = node
                if (node === null) {
                  return
                }
                // Native picker cancel (no change event fires): release a
                // pending MCP import pick as an empty selection.
                const onCancel = (): void => {
                  const resolvePick = mcpImportPickRef.current
                  if (resolvePick !== null) {
                    mcpImportPickRef.current = null
                    resolvePick([])
                  }
                }
                node.addEventListener('cancel', onCancel)
                return () => node.removeEventListener('cancel', onCancel)
              }}
              type="file"
              accept=".glb,.gltf,.bin,.png,.jpg,.jpeg"
              multiple
              hidden
              aria-label="Import model files"
              data-import-file-input=""
              onChange={handleImportFileChange}
            />
            {importing && (
              <span
                className="import-progress"
                data-import-progress=""
                data-import-phase={importPhase ?? ''}
              >
                {importPhase === null
                  ? 'Importing…'
                  : `${importPhaseLabels[importPhase]}…`}
              </span>
            )}
          </div>
          </details>

          <details name="project-toolbar" className="toolbar-menu toolbar-menu--view" data-toolbar-menu="view">
            <summary>View</summary>
          <div
            className="toolbar-group toolbar-group--view"
            aria-label="View and history"
          >
            <div
              className="toolbar-group camera-group"
              role="group"
              aria-label="Camera views"
            >
              <span className="camera-group-label">View</span>
              <button
                type="button"
                aria-pressed={cameraView === 'perspective'}
                data-camera-view="3d"
                onClick={() => viewportRef.current?.setPerspectiveView()}
              >
                3D
              </button>
              <button
                type="button"
                aria-pressed={cameraView === 'front'}
                data-camera-view="front"
                onClick={() => viewportRef.current?.setNamedView('front')}
              >
                Front
              </button>
              <button
                type="button"
                aria-pressed={cameraView === 'side'}
                data-camera-view="side"
                onClick={() => viewportRef.current?.setNamedView('side')}
              >
                Side
              </button>
              <button
                type="button"
                aria-pressed={cameraView === 'top'}
                data-camera-view="top"
                onClick={() => viewportRef.current?.setNamedView('top')}
              >
                Top
              </button>
              <select
                className="named-camera-select"
                aria-label="Saved camera"
                data-named-camera-select=""
                value={
                  selectedNamedCameraId !== null &&
                  namedCameras(document).some(
                    (c) => c.id === selectedNamedCameraId,
                  )
                    ? selectedNamedCameraId
                    : ''
                }
                onChange={(event) => {
                  if (event.target.value !== '') {
                    handleRecallNamedCamera(event.target.value)
                  }
                }}
              >
                <option value="">Saved camera…</option>
                {namedCameras(document).map((camera) => (
                  <option key={camera.id} value={camera.id}>
                    {camera.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="toolbar-group camera-navigation" role="group" aria-label="Camera navigation">
              <button
                type="button"
                aria-pressed={interactionMode === 'orbit'}
                data-camera-nav="orbit"
                title="Orbit mode: drag to rotate around the chosen orbit pivot."
                onClick={() => setInteractionMode('orbit')}
              >
                Orbit
              </button>
              <button
                type="button"
                aria-pressed={interactionMode === 'fly'}
                data-camera-nav="fly"
                title="Fly mode: drag to free-look with the eye fixed; WASD move locally, Q/E down/up, [ ] speed, F focus."
                onClick={() =>
                  setInteractionMode((mode) =>
                    mode === 'fly' ? 'orbit' : 'fly',
                  )
                }
              >
                Fly
              </button>
              <button
                type="button"
                aria-pressed={interactionMode === 'pan'}
                title="Pan mode: drag to pan. Shortcuts: right-drag or Alt+drag to pan, middle-drag or drag to orbit, wheel or pinch to zoom."
                onClick={() =>
                  setInteractionMode((mode) =>
                    mode === 'pan' ? 'orbit' : 'pan',
                  )
                }
              >
                Pan
              </button>
              <button
                type="button"
                onClick={() => viewportRef.current?.frameSelection()}
                disabled={primaryPartId === null && selectedGroupId === null}
              >
                Frame Selection
              </button>
              <button
                type="button"
                data-frame-scene=""
                disabled={!sceneHasVisibleGeometry}
                onClick={() => viewportRef.current?.frameScene()}
              >
                Frame Scene
              </button>
            </div>
          </div>
          </details>

        </div>
            </div>
          }
          leftTools={
            <WorkspaceToolRail
              workspace={workspaceState}
              transformTool={transformTool}
              animateTool={animateTool}
              transformTools={transformTools}
              snapEnabled={snapEnabled}
              snapSettings={snapSettings}
              onChooseTransformTool={chooseTransformTool}
              onToggleSnap={() => setSnapEnabled((enabled) => !enabled)}
              onCommitSnapSetting={handleSnapSettingCommit}
              onRestoreSnapDefaults={handleRestoreSnapDefaults}
              onSuggestPrecisionStep={handleSuggestPrecisionStep}
              snapSuggestionAvailable={
                selectedPartIds.length > 0 || selectedGroupId !== null
              }
              surfaceChannel={surfaceChannel}
              paintColor={paintColor}
              heightValue={heightValue}
              paintTool={paintTool}
              paintBrushSize={paintBrushSize}
              maxBrushSize={MAX_BRUSH_SIZE}
              currentTextureSize={currentTextureSize}
              textureSizePresets={TEXTURE_SIZE_PRESETS}
              textureSizeDisabled={session.isEditing || exporting}
              canMakePaintable={canMakePaintable}
              makePaintableLabel={MAKE_PAINTABLE_LABEL}
              onSurfaceChannelChange={handleSurfaceChannelSelect}
              onPaintColorChange={setPaintColor}
              onHeightValueChange={setHeightValue}
              onPaintToolChange={setPaintTool}
              onPaintBrushSizeChange={(size) =>
                setPaintBrushSize(
                  Math.min(MAX_BRUSH_SIZE, Math.max(1, Math.round(size))),
                )
              }
              onMakePaintable={handleMakePaintable}
              onTextureSizeChange={handleTextureSizeChange}
              externalTexturePanelProps={{
                status: asepriteStatus,
                pairing: asepritePairing,
                targetLabel:
                  asepritePinnedTarget?.textureId ?? asepriteTexture?.id ?? null,
                targetSize:
                  asepritePinnedTarget !== null
                    ? {
                        width: asepritePinnedTarget.width,
                        height: asepritePinnedTarget.height,
                      }
                    : asepriteTexture === null
                      ? null
                      : {
                          width: asepriteTexture.width,
                          height: asepriteTexture.height,
                        },
                sharedParts:
                  asepritePinnedTarget?.referencingPartIds.length ??
                  asepriteTargetPreview?.referencingPartIds.length ??
                  0,
                lastApply: asepriteLastApply,
                busy: asepriteBusy,
                onStart: () => {
                  void handleStartAseprite()
                },
                onCopyCode: handleCopyAsepriteCode,
                onDisconnect: handleDisconnectAseprite,
              }}
              presentationAntialias={presentationAntialias}
              presentationOutlines={presentationOutlines}
              presentationDisabled={session.isEditing}
              backgroundControl={{
                selectValue: backgroundControl.selectValue,
                showCustomPicker: backgroundControl.showCustomPicker,
                customHex: backgroundControl.customHex,
              }}
              onToggleAntialias={() =>
                patchPresentation({ antialias: !presentationAntialias })
              }
              onToggleOutlines={() =>
                patchPresentation({ outlines: !presentationOutlines })
              }
              onBackgroundSelectChange={handlePresentationBackgroundSelect}
              onBackgroundColorChange={handlePresentationBackgroundColor}
            />
          }
          viewportStrip={
            <ViewportDisplayStrip
              state={viewportDisplay}
              onAction={applyViewportDisplayAction}
              capabilities={VIEWPORT_DISPLAY_CAPABILITIES}
              rigPreferences={rigViewportPreferences}
              onRigPreferencesChange={applyRigViewportPreferences}
              rigDisplayScope={rigDisplayScope}
              selectedRigScope={selectedRigScope}
              onRigDisplayScopeChange={setRigDisplayScope}
              onFrameSelection={handleStripFrameSelection}
              onFrameScene={() => viewportRef.current?.frameScene()}
              canFrameSelection={stripFrameAction === 'selection'}
              canFrameScene={sceneHasVisibleGeometry}
              soloActive={effectiveSoloTarget !== null}
              canSolo={soloCandidate.ok}
              soloDisabledReason={
                soloCandidate.ok ? null : SOLO_BLOCK_REASONS[soloCandidate.reason]
              }
              soloTargetLabel={
                effectiveSoloTarget === null
                  ? null
                  : soloDisplayName(document, effectiveSoloTarget)
              }
              onToggleSolo={handleToggleStripSolo}
              lightingDialOpen={lightingDialOpen}
              onToggleLightingDial={() => setLightingDialOpen((v) => !v)}
              onResetWorkspaceLayout={handleResetWorkspaceLayout}
              resetWorkspaceLayoutDisabledReason={
                layoutCanPersist ? null : WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING
              }
            />
          }
          stage={
            <>
            <LiveAnimationStage
              workspace={animationWorkspace}
              activeClip={activeClip}
              document={document}
              baseline={transformPosePreview?.baseline}
              resolver={textureKeyResolverRef.current!}
              workspaceActive={workspaceAnimationActive}
              currentPlan={currentPlan}
              motionReviewActive={motionReviewEnabled && editorMode === 'animate'}
              motionReviewOffset={motionReviewOffset}
              motionReviewCount={motionReviewCount}
              selectedNodeId={selectedNodeId}
              baseHiddenPartIds={effectiveHiddenPartIds}
            >
              {(live) => (
            <>
          <Viewport
            ref={viewportRef}
            document={propPlacement.ghost ?? (editorMode === 'animate' && animationEditSubmode === 'rig' && !live.playing ? bonePreview : null) ?? live.propertyDocument}
            hiddenPartIds={live.propertyHiddenPartIds}
            lockedPartIds={lockedPartIds}
            selectedPartId={primaryPartId}
            selectedPartIds={selectedPartIds}
            selectedGroupId={selectedGroupId}
            interactionMode={interactionMode}
            transformTool={transformTool}
            animateTool={
              editorMode === 'animate' &&
              animationEditSubmode === 'pose' &&
              animation.activeClipId !== null &&
              !setPivotEnabled
                ? animateTool
                : null
            }
            poseOverrides={live.poseOverrides}
            motionReview={live.motionReview}
            transformPosePreview={transformPosePreview}
            snapEnabled={snapEnabled}
            snapSettings={snapSettings}
            vertexSnap={
              vertexSnapActive && viewportDisplayEffective.editorOverrides
            }
            previewOverrides={sheetPreviewOverrides}
            viewportDisplay={viewportDisplayEffective}
            rigPreferences={rigViewportPreferences}
            rigIkJointIds={rigIkJointIds}
            rigHiddenJointIds={rigViewportMasks.hiddenJointIds}
            rigHiddenSegmentIds={rigViewportMasks.hiddenSegmentIds}
            rigVisibleJointIds={rigViewportMasks.visibleJointIds}
            rigIsolatedJointId={rigViewportIsolatedJointId}
            rigLockedJointIds={rigViewportMasks.lockedJointIds}
            rigLockedSegmentIds={rigViewportMasks.lockedSegmentIds}
            onSelectRigJoint={handleSelectRigJoint}
            onTwoBoneDragPreview={handleTwoBoneDragPreview}
            onTwoBoneDragCommit={handleTwoBoneDragCommit}
            onTwoBoneDragCancel={handleTwoBoneDragCancel}
            twoBoneDragContext={
              timelinePoseMode && activeClip !== null
                ? {
                    frame: Math.round(animation.frame),
                    playing: animation.playing,
                    clipId: activeClip.id,
                    revision: session.revision,
                  }
                : null
            }
            mode={editorMode}
            selectedFaceId={effectiveFaceId}
            selectedFaceIds={effectiveFaceIds}
            selectedCornerIds={effectiveCornerIds}
            cutFacePreview={cutFacePreviewLine}
            bevelPreview={bevelPreviewOverlay}
            highlightFace={hoveredFace}
            intersectionPair={focusedIntersectionPair?.partIds ?? null}
            diagnosticOverlays={diagnosticOverlays}
            onHoverFace={handleHoverFace}
            pointEditing={shapePointEditing}
            onTogglePointEditing={toggleShapePointEditing}
            onSelectPart={handleViewportSelectPart}
            onContextMenuTarget={(target, x, y) => openContextMenu(target, x, y)}
            onDoubleActivatePart={handleDoubleActivatePart}
            socketSelectionEnabled={pickPropSocket && !session.isEditing}
            onSelectSocketGroup={(groupId) => {
              setPickPropSocket(false)
              selectOnly(null)
              setSelectedGroupId(groupId)
              setCollapsedGroupIds((current) =>
                expandAncestorsForNodeIds(current, document, [groupId]),
              )
              pendingRevealRef.current = { kind: 'group', id: groupId }
              setRevealRequest((current) => current + 1)
            }}
            onPickShape={handlePickShape}
            onJoinFaces={handleJoinFaces}
            onSimplifyModel={handleSimplifyModel}
            autoJoinOnPull={autoJoinOnPull}
            onToggleAutoJoinOnPull={handleToggleAutoJoinOnPull}
            onToggleCorner={handleToggleCorner}
            onShapeDragStart={handleShapeDragStart}
            onCornerDragPreview={handleCornerDragPreview}
            onPullPreview={handlePullPreview}
            onShapeDragEnd={handleShapeDragEnd}
            onShapeDragCancel={handleShapeDragCancel}
            onCapScale={handleCapScale}
            onInsetFace={handleInsetFace}
            onTransformStart={handleTransformStart}
            onTransformPreview={handleTransformPreview}
            onTransformEnd={handleTransformEnd}
            onTransformMultiPreview={handleTransformMultiPreview}
            onTransformCancel={handleTransformCancel}
            onTransformBlocked={handleTransformBlocked}
            setPivotEnabled={setPivotEnabled}
            onPivotStart={handlePivotStart}
            onPivotPreview={handlePivotPreview}
            onPivotEnd={handlePivotEnd}
            onPaintStart={handlePaintStart}
            onPaintSample={handlePaintSample}
            onPaintEnd={handlePaintEnd}
            onPaintCancel={handlePaintCancel}
            paintTool={paintTool}
            onEyedrop={handleEyedropSample}
            onFillFace={handleFillFace}
            onBlockedPaint={handleBlockedPaint}
            onCameraViewChange={setCameraView}
            onCameraChange={handleViewportCameraChange}
            onCameraSpeedChange={handleViewportCameraSpeedChange}
            onOrbitPivotPick={handleOrbitPivotPicked}
            cameraNavigationEnabled={
              !session.isEditing &&
              paintStrokeRef.current === null &&
              !turntableOpen &&
              !gifOpen &&
              glbExportSnapshot === null &&
              dirtyReplacement === null &&
              !addOpen &&
              simplifyPreview === null &&
              cutFacePreview === null &&
              bevelPreview === null &&
              renamingId === null
            }
            ditheredLighting={ditheredLighting}
            continuousLighting={
              normalLitPreview && viewportDisplayEffective.editorOverrides
            }
            lightingPreviewActive={
              normalLitPreview && viewportDisplayEffective.editorOverrides
            }
            onExitLightingPreview={exitLightingPreview}
            background={presentationBackground}
            antialias={presentationAntialias}
            outlines={presentationOutlines}
            documentRevision={session.revision}
            projectGeneration={projectLifecycle.generation}
            playbackActive={live.playing && !gifOpen}
            playbackDiagnostics={playbackRecorder}
            animationSample={
              live.active && live.activeClipId !== null
                ? {
                    clipId: live.activeClipId,
                    frame: live.frame,
                    publishSequence: live.publishSequence,
                    propertyOverlay: live.propertyOverlay,
                  }
                : null
            }
            cameraHelpers={viewportCameraHelpers}
            pointLights={lightingValues.pointLights}
            selectedPointLightId={selectedPointLightId}
            onSelectPointLight={setSelectedPointLightId}
            helpersVisible={helpersVisible}
            lightGesture={lightGesture}
            onLightingPatch={patchPresentation}
            pointLightGizmoDisabled={session.isEditing}
          />
          {propPlacement.controls}
          <div className="viewport-corner-controls">
            {effectiveViewportHelpersVisible && lightingDialOpen && (
              <div className="viewport-sun-overlay" data-sun-overlay="">
                <SunControl
                  variant="overlay"
                  direction={lightingValues.directional.direction}
                  color={lightingValues.directional.color}
                  intensity={lightingValues.directional.intensity}
                  customized={lightingValues.directional.customized}
                  disabled={session.isEditing}
                  helpersVisible={effectiveViewportHelpersVisible}
                  lightGesture={lightGesture}
                  onPatch={patchPresentation}
                  onReset={() =>
                    patchPresentation({ directional: null, directionSpace: null })
                  }
                />
              </div>
            )}
            <OutputMonitorPanel
              key={projectLifecycle.generation}
              open={outputMonitorOpen}
              onToggle={handleToggleOutputMonitor}
              document={live.renderedDocument}
              activeClip={activeClip}
              hiddenPartIds={composeCaptureHiddenPartIds(
                hiddenPartIds,
                effectiveSoloTarget,
              )}
              outputCameraId={selectedOutputCameraId}
              viewportPose={outputMonitorViewportPose}
              onCaptureCurrentView={handleCaptureOutputMonitorView}
              revision={session.revision}
              generation={projectLifecycle.generation}
              playheadClipId={live.activeClipId}
              playheadFrame={live.frame}
              ditheredLighting={ditheredLighting}
              cameraHelpersMode={cameraHelpersMode}
              onToggleCameraHelpers={() => setCameraHelpersMode((v) => !v)}
            />
          </div>
            </>
              )}
            </LiveAnimationStage>
          {cameraPilot !== null && (
            <div
              className="viewport-camera-pilot-banner"
              data-camera-pilot-banner=""
            >
              <span
                className="viewport-camera-pilot-label"
                data-camera-pilot-banner-label=""
              >
                Piloting {cameraPilot.cameraName} · draft
              </span>
              <span
                className="viewport-camera-pilot-speed"
                data-camera-pilot-banner-speed=""
              >
                {cameraMoveSpeed.toFixed(2)}×
              </span>
              <button
                type="button"
                data-camera-pilot-banner-focus=""
                disabled={primaryPartId === null && selectedGroupId === null}
                onClick={handleFocusSelectionFromCamera}
              >
                Focus
              </button>
              <button
                type="button"
                data-camera-pilot-banner-pick-pivot=""
                onClick={handleBeginOrbitPivotPick}
              >
                Pick Pivot
              </button>
              <button
                type="button"
                data-camera-pilot-banner-apply=""
                disabled={session.isEditing}
                onClick={handleApplyCameraPilot}
              >
                Apply
              </button>
              <button
                type="button"
                data-camera-pilot-banner-cancel=""
                onClick={handleCancelCameraPilot}
              >
                Cancel
              </button>
            </div>
          )}
          <div
            className="paint-workspace-layer"
            hidden={editorMode !== 'paint'}
            data-paint-workspace-layer=""
          >
            <TextureCanvas
              document={document}
              partId={primaryPartId}
              hiddenPartIds={hiddenPartIds}
              lockedPartIds={lockedPartIds}
              selectedFaceId={effectiveFaceId}
              hoveredFaceId={hoveredFace?.faceId ?? null}
              onHoverFace={handleHoverFace}
              onInspectFace={handleInspectFace}
              tool={paintTool}
              onEyedrop={handleEyedropSample}
              onFillFace={handleFillFace}
              onDrawShape={handleDrawShape}
              onShapeStart={handleShapeStart}
              onBlockedEdit={handleBlockedPaint}
              onPaintStart={handlePaintStart}
              onPaintSample={handlePaintSample}
              onPaintEnd={handlePaintEnd}
              onPaintCancel={handlePaintCancel}
              onActiveTextureChange={setAsepriteTextureId}
              uvSelectionFaceIds={selectedFaceIds}
              uvSelectionPartIds={selectedPartIds}
              onApplyUvDocument={(next) => session.apply(() => next, 'Edit UVs')}
              {...createNormalMapSessionHandlers(session, () => ({
                hiddenPartIds,
                lockedPartIds,
              }))}
              {...createHeightSessionHandlers(session, () => ({
                hiddenPartIds,
                lockedPartIds,
              }))}
              {...createHeightSeedSessionHandlers(session, () => ({
                hiddenPartIds,
                lockedPartIds,
              }))}
              onMakeFacePaintable={handleMakePaintable}
              canMakeFacePaintable={canMakePaintable}
              surfaceChannel={surfaceChannel}
              onSurfaceChannelChange={(channel) => {
                setSurfaceChannel(channel)
                setStatus(
                  channel === 'height'
                    ? 'Height channel · tools paint elevation only'
                    : 'Color channel',
                )
              }}
              heightValue={heightValue}
              onHeightValueChange={setHeightValue}
              normalMapRevision={session.revision}
              normalMapGeneration={session.generation}
              normalLitPreview={normalLitPreview}
              onNormalLitPreviewChange={setNormalLitPreview}
              normalLitLight={normalLitLight}
              onNormalLitLightChange={setNormalLitLight}
              sheetPreviewGeneration={session.generation}
              sheetPreviewLinkTextureId={
                asepritePinnedTarget?.textureId ?? null
              }
              onSheetPreviewChange={(preview) => {
                for (const texture of sheetPreviewOverridesRef.current.values()) {
                  texture.dispose()
                }
                const next = new Map<string, THREE.Texture>()
                if (preview !== null) {
                  next.set(
                    preview.textureId,
                    createSheetPreviewTexture(
                      preview.pixels,
                      preview.width,
                      preview.height,
                    ),
                  )
                }
                sheetPreviewOverridesRef.current = next
                setSheetPreviewOverrides(next)
              }}
            />
          </div>
            </>
          }
          inspector={
        <aside
          className="parts-panel"
          id="workspace-sidebar"
          aria-label="Editor sidebar"
          ref={sidebarRef}
          onScroll={(event) => {
            sidebarScroll.current[sidebarTab] = event.currentTarget.scrollTop
          }}
          data-editor-mode={editorMode}
          data-desktop-sidebar={desktopRuntime ? 'true' : undefined}
        >
          <div className="sidebar-tabs" role="tablist" aria-label="Sidebar views">
            {sidebarTabs.map((tab) => (
              <button
                key={tab}
                type="button"
                id={`sidebar-tab-${tab}`}
                className="sidebar-tab"
                role="tab"
                aria-selected={sidebarTab === tab}
                aria-controls={`sidebar-panel-${tab}`}
                tabIndex={sidebarTab === tab ? 0 : -1}
                data-sidebar-tab={tab}
                data-agent-attention={tab === 'agent' && agentPendingCount > 0 ? 'true' : undefined}
                ref={(node) => {
                  sidebarTabRefs.current[tab] = node
                }}
                onClick={() => setSidebarTab(tab)}
                onKeyDown={handleSidebarTabKeyDown}
              >
                {SIDEBAR_TAB_LABELS[tab]}
                {tab === 'agent' && agentPendingCount > 0 && (
                  <span
                    className="sidebar-tab-badge"
                    data-agent-attention-count={agentPendingCount}
                    aria-label={agentAttentionLabel(agentPendingCount)}
                  >
                    {agentPendingCount}
                  </span>
                )}
              </button>
            ))}
          </div>

          <div
            id="sidebar-panel-parts"
            className="sidebar-tab-body"
            role="tabpanel"
            aria-labelledby="sidebar-tab-parts"
            data-sidebar-panel="parts"
            data-animate-pane={editorMode === 'animate' ? animatePane : undefined}
            hidden={sidebarTab !== 'parts'}
            inert={sidebarTab !== 'parts'}
          >
          {editorMode === 'animate' && (
            <nav className="animate-views" aria-label="Animation inspector">
              {['Scene', 'Rig tree', 'Properties', 'Keys', 'Cameras', 'Rig', 'Motion'].map(view => (
                <button type="button" key={view} aria-pressed={animatePane === view}
                  onClick={() => {
                    const pane = sidebarRef.current?.querySelector<HTMLElement>('.inspector-properties-pane')
                    if (pane && animatePane !== 'Scene') animateScroll.current.set(animatePane, pane.scrollTop)
                    setAnimatePane(view)
                  }}>{view}</button>
              ))}
            </nav>
          )}
          <section
            className="inspector-scene-pane"
            data-inspector-pane="scene"
            aria-label="Scene"
            style={{ height: inspectorSceneHeight }}
          >
          <div className="panel-heading">
            <nav className="panel-jumps" aria-label="Jump to sidebar section">
              <SidebarJump target="[data-parts-navigation]">Scene</SidebarJump>
              {selectedPartIds.length >= 2 && (
                <SidebarJump target="[data-part-selection-actions]">Selection</SidebarJump>
              )}
              {recipePanelTarget !== null && recipePanelDraft !== null && (
                <SidebarJump target="[data-recipe-panel]">Radial</SidebarJump>
              )}
              {editorMode === 'shape' && <SidebarJump target="[data-shape-hud]">Shape</SidebarJump>}
              {editorMode === 'paint' && paintLinkedModel.kind !== 'none' && (
                <SidebarJump target="[data-paint-linked-panel]">Linked paint</SidebarJump>
              )}
              {editorMode === 'object' && selectedGroupId === null && primaryPart !== null && selectedPartIds.length === 1 && (
                <SidebarJump target="[data-transform-section]">Transform</SidebarJump>
              )}
              <SidebarJump target="[data-part-tools]">Part actions</SidebarJump>
              {editorMode === 'object' && socketDockPanelMounted && (
                <SidebarJump target="[data-socket-dock-panel]">Dock</SidebarJump>
              )}
              {workspaceState.workspace === 'paint' && (
                <SidebarJump target="[data-paint-bake-panel]">Bake</SidebarJump>
              )}
              {editorMode === 'animate' && (
                <>
                  <SidebarJump target=".timeline-key-actions">Keys</SidebarJump>
                  {activeClip && (
                    <SidebarJump target="[data-animation-cut-lane]">Cameras</SidebarJump>
                  )}
                  <SidebarJump target="[data-rig-tree]">Rig tree</SidebarJump>
                  <SidebarJump target="[data-rig-panel]">Rig</SidebarJump>
                  <SidebarJump target="[data-motion-review]">Motion</SidebarJump>
                </>
              )}
            </nav>
          </div>

          <div className="parts-navigation" data-parts-navigation="">
            <button
              type="button"
              className="parts-add-prop"
              data-scene-add-prop=""
              data-open-add-browser=""
              aria-haspopup="dialog"
              aria-expanded={addOpen}
              onClick={(event) => { addOpenerRef.current = event.currentTarget; setAddOpen(true) }}
            >
              + Add prop
            </button>
            <label className="parts-search">
              <span className="parts-search-label">Find</span>
              <input
                type="search"
                className="parts-search-input"
                value={partsSearch}
                placeholder="Search parts"
                aria-label="Search parts and groups by name"
                data-parts-search=""
                onChange={handlePartsSearchChange}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && partsSearch !== '') {
                    event.preventDefault()
                    handleClearPartsSearch()
                  }
                }}
              />
            </label>
            {partsSearch !== '' && (
              <button
                type="button"
                className="parts-search-clear"
                data-parts-search-clear=""
                aria-label="Clear parts search"
                onClick={handleClearPartsSearch}
              >
                Clear
              </button>
            )}
            <button
              type="button"
              className="parts-reveal"
              data-reveal-selection=""
              disabled={primaryPartId === null && selectedGroupId === null}
              title="Expand the selected part's groups and scroll it into view"
              onClick={handleRevealSelection}
            >
              Reveal
            </button>
            <button
              type="button"
              className="parts-reveal"
              data-restore-hidden-subset=""
              disabled={restorableHiddenCount === 0}
              title="Restore the last hidden multi-part selection without touching the project or export"
              onClick={handleRestoreHiddenSubset}
            >
              Restore{restorableHiddenCount > 0 ? ` (${restorableHiddenCount})` : ''}
            </button>
            <span
              className="parts-search-count"
              data-parts-match-count={partsFilter.visiblePartIds.size}
              aria-live="polite"
            >
              {partsTreeFilterActive
                ? `${partsFilter.visiblePartIds.size} of ${document.parts.length}`
                : `${document.parts.length} ${document.parts.length === 1 ? 'part' : 'parts'}`}
            </span>
          </div>

          <div
            className="parts-filters"
            data-parts-filters=""
            role="group"
            aria-label="Parts visibility filters"
          >
            {(
              [
                ['selected', `Selected (${selectedPartIds.length})`],
                ['hidden', `Hidden (${partsHiddenCount})`],
                ['locked', `Locked (${partsLockedCount})`],
              ] as [PartsTreeFilterName, string][]
            ).map(([name, label]) => (
              <button
                key={name}
                type="button"
                className="parts-filter-toggle"
                data-parts-filter={name}
                aria-pressed={partsVisibilityFilters[name]}
                title={`Show only ${name} parts`}
                onClick={() => handleTogglePartsFilter(name)}
              >
                {label}
              </button>
            ))}
            <span className="parts-target-line" data-parts-target-line="">
              <span data-parts-selection-count="">
                {selectedPartIds.length} selected
                {selectedGroupId !== null ? ' · group selected' : ''}
              </span>
              {' · '}
              <span
                data-parts-primary-target={partsPrimaryTarget?.id ?? ''}
                data-parts-primary-path={partsPrimaryTargetPath}
              >
                {partsPrimaryTargetName === null
                  ? 'No target'
                  : `Target: ${partsPrimaryTargetName}`}
                {partsPrimaryTargetName !== null
                  ? ` · ${partsPrimaryTargetPath}`
                  : ''}
              </span>
              {partsRevealOverride !== null && partsTreeFilterActive && (
                <span data-parts-reveal-override=""> · revealed</span>
              )}
            </span>
          </div>

          <div className="parts-list-scroll" id="parts-list" data-parts-list-scroll="">
            <ul className="parts-list" aria-label="Parts and groups">
              {document.parts.length === 0 && document.groups.length === 0 && (
                <li className="parts-empty">
                  {workspaceState.workspace === 'model' && editorMode === 'object' ? (
                    <button type="button" className="add-button" onClick={() => setAddOpen(true)}>Add your first object</button>
                  ) : 'Choose Build to add an object.'}
                </li>
              )}
              {partsSearchActive &&
                !partsFilter.hasMatches &&
                (document.parts.length > 0 || document.groups.length > 0) && (
                  <li className="parts-empty" data-parts-no-matches="">
                    No parts or groups match “{partsSearch.trim()}”.
                  </li>
                )}
              {renderLevel(null, 0)}
            </ul>
          </div>
          </section>

          <div
            className="inspector-pane-divider"
            role="separator"
            aria-label="Resize Scene and Properties panels"
            aria-orientation="horizontal"
            aria-valuenow={inspectorSceneHeight}
            aria-valuemin={120}
            aria-valuemax={Math.max(120, (sidebarRef.current?.clientHeight ?? 560) - 180)}
            tabIndex={0}
            data-inspector-divider=""
            onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
              inspectorDividerDrag.current = {
                startY: event.clientY,
                startHeight: inspectorSceneHeight,
              }
              event.currentTarget.setPointerCapture(event.pointerId)
            }}
            onPointerMove={(event: ReactPointerEvent<HTMLDivElement>) => {
              const drag = inspectorDividerDrag.current
              if (drag !== null && event.buttons !== 0) {
                const max = Math.max(120, event.currentTarget.parentElement!.clientHeight - 180)
                setInspectorSceneHeight(Math.min(max, Math.max(120, drag.startHeight + event.clientY - drag.startY)))
              }
            }}
            onPointerUp={() => { inspectorDividerDrag.current = null }}
            onPointerCancel={() => { inspectorDividerDrag.current = null }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                event.preventDefault()
                const max = Math.max(120, event.currentTarget.parentElement!.clientHeight - 180)
                setInspectorSceneHeight(height => Math.min(max, Math.max(120, height + (event.key === 'ArrowUp' ? -16 : 16))))
              }
            }}
          />

          <section className="inspector-properties-pane" data-inspector-pane="properties" aria-label="Properties">
          <h2 className="inspector-pane-heading">{editorMode === 'animate' ? animatePane : 'Properties'}</h2>
          {editorMode === 'shape' && (
            <section
              className="panel-section shape-dock"
              aria-label="Shape tools"
              data-shape-hud=""
            >
              <div className="shape-mode-tabs" role="group" aria-label="Shape selection">
                <button type="button" aria-pressed={!shapePointEditing}
                  onClick={() => shapePointEditing && toggleShapePointEditing()}>Faces</button>
                <button type="button" data-edit-points="" aria-label="Edit Points"
                  aria-pressed={shapePointEditing} disabled={selectedPartLocked}
                  onClick={toggleShapePointEditing}>Points</button>
                <button type="button" onClick={selectModelObjectFromBar}>Done</button>
              </div>
              <div className="shape-dock-status" data-shape-status="">
                {shapeStatus}
              </div>
              {shapePointEditing && (
                <div className="edge-length-control" data-proportional-vertex-control="" role="group" aria-label="Proportional Vertex Move">
                  <label><input type="checkbox" checked={proportionalEnabled} onChange={(event) => setProportionalEnabled(event.target.checked)} /> Proportional drag</label>
                  {proportionalEnabled && <>
                    <label>Falloff radius<input className="transform-input" type="number" min="0.001" step="0.1" value={proportionalRadius} onChange={(event) => setProportionalRadius(event.target.value)} /></label>
                    <label><input type="checkbox" checked={proportionalSymmetry} onChange={(event) => setProportionalSymmetry(event.target.checked)} /> Local X symmetry</label>
                  </>}
                </div>
              )}
              <div
                className="shape-dock-actions"
                role="group"
                aria-label="Face actions"
              >
                {bevelEdgeControl.visible && (
                  <button
                    type="button"
                    data-bevel-edge=""
                    aria-label="Bevel Edge"
                    aria-pressed={bevelPreview !== null}
                    title={bevelEdgeControl.hint}
                    disabled={bevelEdgeControl.disabled || bevelPreview !== null}
                    onClick={handleOpenBevelPreview}
                  >
                    Bevel Edge
                  </button>
                )}
                <button
                  type="button"
                  data-join-faces=""
                  aria-label="Join Faces"
                  disabled={effectiveFaceIds.length < 2 || selectedPartLocked}
                  onClick={handleJoinFaces}
                >
                  Join Faces
                </button>
                <button
                  type="button"
                  aria-pressed={autoJoinOnPull}
                  data-auto-join-pull=""
                  aria-label="Auto-Join on Pull"
                  title="Merge new Pull Face side quads into coplanar neighbours · session only"
                  onClick={handleToggleAutoJoinOnPull}
                >
                  Auto-Join on Pull
                </button>
                {faceShadingControl.visible && (
                  <>
                    <button
                      type="button"
                      data-smooth-shading=""
                      aria-label="Smooth Shading"
                      title={faceShadingControl.hint}
                      disabled={faceShadingControl.disabled}
                      onClick={() => handleFaceShading(true)}
                    >
                      Smooth Shading
                    </button>
                    <button
                      type="button"
                      data-flat-shading=""
                      aria-label="Flat Shading"
                      title={faceShadingControl.hint}
                      disabled={faceShadingControl.disabled}
                      onClick={() => handleFaceShading(false)}
                    >
                      Flat Shading
                    </button>
                  </>
                )}
                {insetControl.visible && (
                  <button
                    type="button"
                    data-inset-face=""
                    aria-label="Inset Face"
                    title={insetControl.hint}
                    disabled={insetControl.disabled}
                    onClick={handleInsetFace}
                  >
                    Inset Face
                  </button>
                )}
                {cutFaceControl.visible && (
                  <button
                    type="button"
                    data-cut-face=""
                    aria-label="Cut Face"
                    aria-pressed={cutFacePreview !== null}
                    title={cutFaceControl.hint}
                    disabled={cutFaceControl.disabled || cutFacePreview !== null}
                    onClick={handleOpenCutFacePreview}
                  >
                    Cut Face
                  </button>
                )}
                {committedCutAdjust !== null && cutFacePreview === null && (
                  <button
                    type="button"
                    data-cut-face-adjust=""
                    aria-label="Adjust last cut"
                    title="Re-tune the last cut from its original face · one undo step"
                    disabled={session.isEditing}
                    onClick={handleAdjustLastCut}
                  >
                    Adjust last cut
                  </button>
                )}
                {effectiveFaceIds.length < 2 &&
                  SHAPE_FACE_ACTIONS.map((action) => (
                    <button
                      key={action.id}
                      type="button"
                      data-cap-scale={action.factor}
                      data-face-action={action.id}
                      aria-label={action.label}
                      disabled={
                        effectiveFaceId === null || selectedPartLocked
                      }
                      onClick={() => handleCapScale(action.factor)}
                    >
                      {action.label}
                    </button>
                  ))}
              </div>
              {edgeLengthControl.visible && (
                <div
                  className="edge-length-control"
                  data-edge-length-control=""
                  role="group"
                  aria-label="Edge Length"
                >
                  <label>
                    Edge Length
                    <input
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      spellCheck={false}
                      className="transform-input"
                      data-edge-length-input=""
                      aria-label="Edge Length"
                      aria-invalid={
                        edgeLengthProbe?.ok &&
                        parseEdgeLengthValue(edgeLengthDraft) === null
                      }
                      value={edgeLengthDraft}
                      disabled={edgeLengthControl.fieldDisabled}
                      onFocus={() => {
                        edgeLengthFieldFocusedRef.current = true
                      }}
                      onChange={(event) =>
                        setEdgeLengthDraft(event.target.value)
                      }
                      onBlur={() => {
                        edgeLengthFieldFocusedRef.current = false
                        if (parseEdgeLengthValue(edgeLengthDraft) === null) {
                          setEdgeLengthDraft(edgeLengthDraftSeed)
                        }
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          handleEdgeLengthApply()
                        } else if (event.key === 'Escape') {
                          event.preventDefault()
                          setEdgeLengthDraft(edgeLengthDraftSeed)
                          event.currentTarget.blur()
                        }
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    data-edge-length-apply=""
                    aria-label="Apply Edge Length"
                    disabled={edgeLengthControl.disabled}
                    onClick={handleEdgeLengthApply}
                  >
                    Apply
                  </button>
                  <span
                    className="shape-dock-hint"
                    data-edge-length-hint=""
                    role="status"
                  >
                    {edgeLengthControl.hint}
                  </span>
                </div>
              )}
              {cutFacePreview !== null && (
                <div
                  className="edge-length-control cut-face-control"
                  data-cut-face-control=""
                  role="group"
                  aria-label="Cut Face preview"
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      handleCancelCutFace()
                    }
                  }}
                >
                  <label>
                    Direction
                    <select
                      aria-label="Cut Face direction"
                      data-cut-face-direction=""
                      value={cutFaceDirection}
                      onChange={(event) =>
                        setCutFaceDirection(
                          Number(event.target.value) as CutFaceDirection,
                        )
                      }
                    >
                      <option value={0}>Direction 1</option>
                      <option value={1}>Direction 2</option>
                    </select>
                  </label>
                  <label>
                    Position %
                    <input
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      spellCheck={false}
                      className="transform-input"
                      data-cut-face-input=""
                      aria-label="Cut Face position percent"
                      aria-invalid={cutFaceFraction === null}
                      value={cutFaceDraft}
                      onChange={(event) => setCutFaceDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          handleCutFaceApply()
                        }
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    data-cut-face-apply=""
                    aria-label="Apply Cut Face"
                    disabled={
                      cutFaceFraction === null ||
                      cutFaceProbe?.ok !== true ||
                      selectedPartLocked ||
                      session.isEditing
                    }
                    onClick={handleCutFaceApply}
                  >
                    Apply
                  </button>
                  <button
                    type="button"
                    data-cut-face-cancel=""
                    aria-label="Cancel Cut Face"
                    onClick={handleCancelCutFace}
                  >
                    Cancel
                  </button>
                  <span
                    className="shape-dock-hint"
                    data-cut-face-preview-hint=""
                    role="status"
                  >
                    {cutFaceFraction === null
                      ? 'Enter a position between 5% and 95%'
                      : cutFaceProbe?.ok === true
                        ? `${cutFacePreview.postCommit !== undefined ? 'Adjusting from the original face · ' : ''}Affects ${cutFaceAffectedCount(cutFaceProbe.preview)} face(s) · Cut from (${cutFaceProbe.preview.newVertexPositions[0].x.toFixed(2)}, ${cutFaceProbe.preview.newVertexPositions[0].y.toFixed(2)}, ${cutFaceProbe.preview.newVertexPositions[0].z.toFixed(2)}) to (${cutFaceProbe.preview.newVertexPositions[1].x.toFixed(2)}, ${cutFaceProbe.preview.newVertexPositions[1].y.toFixed(2)}, ${cutFaceProbe.preview.newVertexPositions[1].z.toFixed(2)})`
                        : (cutFaceProbe?.reason ?? 'Cut Face unavailable')}
                  </span>
                </div>
              )}
              {bevelPreview !== null && (
                <div
                  className="edge-length-control"
                  data-bevel-edge-control=""
                  role="group"
                  aria-label="Bevel Edge preview"
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      handleCancelBevel()
                    }
                  }}
                >
                  <label>
                    Width
                    <input
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      spellCheck={false}
                      className="transform-input"
                      data-bevel-width-input=""
                      aria-label="Bevel width"
                      aria-invalid={
                        bevelWidth === null || bevelProbe?.ok === false
                      }
                      value={bevelWidthDraft}
                      onChange={(event) =>
                        setBevelWidthDraft(event.target.value)
                      }
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          handleBevelApply()
                        }
                      }}
                    />
                  </label>
                  <label>
                    Segments
                    <select
                      aria-label="Bevel segments"
                      data-bevel-segments=""
                      value={bevelSegments}
                      onChange={(event) =>
                        setBevelSegments(
                          Number(event.target.value) as BevelSegments,
                        )
                      }
                    >
                      <option value={1}>1</option>
                      <option value={2}>2</option>
                      <option value={3}>3</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    data-bevel-apply=""
                    aria-label="Apply Bevel Edge"
                    disabled={
                      bevelWidth === null ||
                      bevelProbe?.ok !== true ||
                      selectedPartLocked ||
                      session.isEditing
                    }
                    onClick={handleBevelApply}
                  >
                    Apply
                  </button>
                  <button
                    type="button"
                    data-bevel-cancel=""
                    aria-label="Cancel Bevel Edge"
                    onClick={handleCancelBevel}
                  >
                    Cancel
                  </button>
                  <span
                    className="shape-dock-hint"
                    data-bevel-preview-hint=""
                    role="status"
                  >
                    {bevelWidth === null
                      ? 'Enter a positive width'
                      : bevelProbe?.ok === true
                        ? `Bevel ${bevelProbe.preview.segments} segment${bevelProbe.preview.segments === 1 ? '' : 's'} · largest fit ${bevelProbe.preview.maxWidth.toFixed(3)} · strip stays paintable`
                        : (bevelProbe?.reason ?? 'Bevel Edge unavailable')}
                  </span>
                </div>
              )}
              {faceShadingControl.visible && faceShadingControl.wholePartScope && (
                <p className="shape-dock-hint" data-face-shading-scope="">
                  Smooth/Flat Shading applies to the whole part
                </p>
              )}
              <p className="shape-dock-hint">
                {shapePointEditing
                  ? 'Click corners to add or remove · Shift-click also works · camera drags stay on empty space'
                  : 'Click a face to replace the selection · Shift-click to toggle faces on the same part · Join Faces merges selected coplanar faces · Simplify Model removes redundant seams · drag the Pull arrow to lengthen one face'}
              </p>
            </section>
          )}

          <MyProps
            document={document}
            selectedIds={[...selectedPartIds, ...(selectedGroupId === null ? [] : [selectedGroupId])]}
            onInsert={(source) => insertProp(source)}
            onStatus={setStatus}
          />
          {activeProp && (
            <button type="button" className="prop-edit-parts" onClick={() => {
              if (selectedGroupId === activeProp) {
                const first = document.parts.find(part => propRootFor(document, part.id) === activeProp)
                if (first) {
                  selectOnly(first.id)
                  revealNodeInPartsTree('part', first.id)
                }
              } else {
                selectGroupOnly(activeProp)
                revealNodeInPartsTree('group', activeProp)
              }
            }}>
              {selectedGroupId === activeProp ? 'Edit parts' : 'Back to whole prop'}
            </button>
          )}
          {activeProp && workspaceState.workspace === 'model' && (
            <button type="button" className="prop-pose" onClick={poseActiveProp}>
              Pose {document.groups.find((group) => group.id === activeProp)?.name ?? 'prop'}
            </button>
          )}

          {selectedPartIds.length >= 2 && (
            <div
              className="parts-navigation"
              data-part-selection-actions=""
              role="group"
              aria-label="Part selection actions"
            >
              <span className="panel-hint" data-group-selection-count="">
                {selectedPartIds.length} selected
              </span>
              <button
                type="button"
                data-hide-selected-parts=""
                aria-label="Hide selected parts"
                title="Hide the selected parts in the editor only; they stay saved and exported. Restore brings this exact subset back."
                onClick={handleHideSelectedParts}
              >
                Hide
              </button>
              <button
                type="button"
                data-group-parts=""
                aria-label="Group"
                title={
                  groupBlockReason ?? 'Group selected parts as a new group'
                }
                disabled={!canGroup}
                onClick={handleGroup}
              >
                Group
              </button>
              {groupBlockReason !== null && (
                <span className="panel-hint" data-group-block-reason="">
                  {groupBlockReason}
                </span>
              )}
              {/* 15i: Join and Weld together with scope, destination and
                  effects before either runs, plus each attempt's outcome
                  beside its own action. Guards/buttons unchanged. */}
              <div
                className="join-weld-panel"
                role="group"
                aria-label="Join and weld parts"
                data-join-weld-panel=""
                data-join-parts-panel=""
              >
                <span className="join-weld-scope" data-join-weld-scope="">
                  {joinWeldCopy.scopeLabel}
                </span>
                <span className="join-weld-effects" data-join-effects="">
                  {joinWeldCopy.joinEffects}
                </span>
                <span className="join-weld-effects" data-weld-effects="">
                  {joinWeldCopy.weldEffects}
                </span>
                <div className="join-weld-row">
                  <span
                    className="join-parts-label"
                    data-weld-destination-label=""
                  >
                    Weld into
                  </span>
                  <select
                    data-weld-destination=""
                    className="weld-destination-select"
                    aria-label="Weld destination part"
                    value={weldDestinationPart?.id ?? ''}
                    disabled={selectedParts.length < 2 || weldBusy}
                    onChange={(event) =>
                      setWeldDestinationId(event.target.value || null)
                    }
                  >
                    {selectedParts.map((part) => (
                      <option key={part.id} value={part.id}>
                        {part.name}
                      </option>
                    ))}
                  </select>
                  <span
                    className="join-weld-destination"
                    data-weld-destination-summary=""
                  >
                    {joinWeldCopy.weldDestinationLabel}
                  </span>
                  <button
                    type="button"
                    data-weld-parts=""
                    aria-label="Weld Parts"
                    title={
                      weldPartsBlockReason ??
                      `Weld selected parts into ${
                        weldDestinationPart?.name ?? 'the destination'
                      }`
                    }
                    disabled={weldPartsBlockReason !== null}
                    onClick={handleWeldParts}
                  >
                    Weld
                  </button>
                  {weldBusy && (
                    <button
                      type="button"
                      data-weld-cancel=""
                      aria-label="Cancel Weld"
                      onClick={handleCancelWeld}
                    >
                      Cancel Weld
                    </button>
                  )}
                </div>
                {weldPartsBlockReason !== null && !weldBusy && (
                  <span className="panel-hint" data-weld-block-reason="">
                    {weldPartsBlockReason}
                  </span>
                )}
                {visibleWeldOutcome !== null && (
                  <span
                    className={`join-weld-outcome join-weld-outcome--${visibleWeldOutcome.tone}`}
                    data-weld-outcome=""
                    data-weld-outcome-tone={visibleWeldOutcome.tone}
                  >
                    {visibleWeldOutcome.message}
                  </span>
                )}
                <div className="join-weld-row">
                  <span
                    className="join-parts-label"
                    data-join-destination-label=""
                  >
                    Join into
                  </span>
                  <select
                    data-join-destination=""
                    aria-label="Join destination part"
                    value={joinDestinationPart?.id ?? ''}
                    disabled={selectedParts.length < 2}
                    onChange={(event) => {
                      setJoinDestinationId(event.target.value || null)
                      setJoinPartsPreview(null)
                    }}
                  >
                    {selectedParts.map((part) => (
                      <option key={part.id} value={part.id}>
                        {part.name}
                      </option>
                    ))}
                  </select>
                  <span
                    className="join-weld-destination"
                    data-join-destination-summary=""
                  >
                    {joinWeldCopy.joinDestinationLabel}
                  </span>
                  <button
                    type="button"
                    data-join-parts=""
                    aria-label="Join Parts"
                    title={
                      joinPartsBlockReason ??
                      `Join selected parts into ${
                        joinDestinationPart?.name ?? 'the destination'
                      }`
                    }
                    disabled={joinPartsBlockReason !== null}
                    onClick={handleJoinParts}
                  >
                    Join Parts
                  </button>
                  <button
                    type="button"
                    data-join-parts-preview=""
                    aria-label="Preview Join Parts"
                    title="Inspect the destructive join before applying it"
                    disabled={
                      joinPartsBlockReason !== null ||
                      joinPartsPreview !== null
                    }
                    onClick={handleOpenJoinPartsPreview}
                  >
                    Preview join
                  </button>
                </div>
                {joinPartsPreview !== null && (
                  <div
                    className="join-preview-control"
                    data-join-preview-control=""
                    role="group"
                    aria-label="Join Parts preview"
                  >
                    <span className="panel-hint" data-join-preview-hint="">
                      {joinPartsProbe?.ok === true
                        ? `Join affects ${joinPartsProbe.preview.affectedPartCount} parts · removes ${joinPartsProbe.preview.removedPartCount} · destination keeps ${joinPartsProbe.preview.destinationFaceCount} faces`
                        : (joinPartsProbe?.reason ?? 'Join preview unavailable')}
                    </span>
                    <button
                      type="button"
                      data-join-preview-apply=""
                      aria-label="Apply Join Parts preview"
                      disabled={
                        joinPartsProbe?.ok !== true ||
                        session.revision !== joinPartsPreview.revision ||
                        joinPartsPreview.partIds.join('\u0000') !==
                          selectedPartIds.join('\u0000') ||
                        joinPartsPreview.destinationId !==
                          joinDestinationPart?.id
                      }
                      onClick={() => {
                        setJoinPartsPreview(null)
                        handleJoinParts()
                      }}
                    >
                      Apply join
                    </button>
                    <button
                      type="button"
                      data-join-preview-cancel=""
                      aria-label="Cancel Join Parts preview"
                      onClick={handleCancelJoinPartsPreview}
                    >
                      Cancel
                    </button>
                  </div>
                )}
                {joinPartsBlockReason !== null && (
                  <span className="panel-hint" data-join-block-reason="">
                    {joinPartsBlockReason}
                  </span>
                )}
                {visibleJoinOutcome !== null && (
                  <span
                    className={`join-weld-outcome join-weld-outcome--${visibleJoinOutcome.tone}`}
                    data-join-outcome=""
                    data-join-outcome-tone={visibleJoinOutcome.tone}
                  >
                    {visibleJoinOutcome.message}
                  </span>
                )}
              </div>
            </div>
          )}

          {recipePanelTarget !== null && recipePanelDraft !== null && (
            <RadialAssemblyPanel
              key={`${recipePanelTarget.kind}:${
                recipePanelTarget.kind === 'radial'
                  ? recipePanelTarget.sourceGroupId
                  : recipePanelTarget.partId
              }`}
              target={recipePanelTarget}
              recipeSignature={recipePanelTarget.recipe.signature}
              initialDraft={recipePanelDraft}
              preview={handleRecipePreview}
              commit={handleRecipeCommit}
              cancel={handleRecipeCancel}
              bake={handleRecipeBake}
            />
          )}

          {paintLinkedModel.kind !== 'none' && (
            <div
              className="paint-linked-workspace-layer"
              data-paint-linked-workspace-layer=""
              hidden={editorMode !== 'paint'}
            >
              <LinkedPaintPanel
                key={
                  paintLinkedModel.kind === 'copy'
                    ? `copy:${paintLinkedModel.copy.copyRootId}`
                    : `source:${paintLinkedModel.sourceGroupId}`
                }
                model={paintLinkedModel}
                onProtectFaces={handleProtectPaintFaces}
                onResetFaces={handleResetPaintFaces}
                onRefresh={handleRefreshPaintLink}
                onDetach={handleDetachPaintLink}
                onSelectSource={handleGoToInstanceSource}
                onSelectCopy={handleSelectPaintLinkCopy}
              />
            </div>
          )}

          <PropPalette
            key={JSON.stringify([session.generation, session.revision, palettePartIds])}
            document={session.committedDocument}
            partIds={palettePartIds}
            disabled={paletteDisabled || session.isEditing && !palettePreviewActiveRef.current}
            onPreview={(theme) => handlePropPalettePreview(palettePartIds, theme)}
            onApply={handlePropPaletteApply}
          />

          {selectedGroupId === null &&
            primaryPart !== null &&
            selectedPartIds.length === 1 && (
              <div
                className="transform-workspace-layer"
                data-transform-workspace-layer=""
                hidden={editorMode !== 'object'}
              >
                <TransformFields
                  key={primaryPart.id}
                  part={primaryPart}
                  parentGroup={primaryPartParentGroup}
                  disabled={!primaryPartEditable}
                  onCommit={handleTransformFieldCommit}
                  onInvalid={handleTransformFieldInvalid}
                />
              </div>
            )}

          <div className="panel-section" data-part-tools="">
            <div className="panel-section-heading">
              <h3>Part actions</h3>
              <span className="tool-readout" data-snap-readout="">
                {toolLabel} · Snap{' '}
                {snapEnabled
                  ? `${snapSettings.distance} m · ${snapSettings.angleDegrees}° · ${snapSettings.scale * 100}%`
                  : 'off'}
                {vertexSnapActive ? ' · Vertex Snap' : ''}
              </span>
            </div>
            <p className="panel-hint" data-selection-count={selectedPartIds.length}>
              {selectedGroupId !== null
                ? 'Group selected · Shape and Paint still target individual parts'
                : selectedPartIds.length === 0
                  ? 'No part selected'
                  : `${selectedPartIds.length} selected`}
            </p>
            <div className="parts-actions" role="group" aria-label="Part actions">
              <button
                type="button"
                disabled={primaryPart === null}
                title={
                  primaryPart === null
                    ? 'Select a part first — Rename then edits its name'
                    : 'Rename the selected part'
                }
                onClick={() => {
                  if (primaryPart !== null) {
                    startRename(primaryPart)
                  }
                }}
              >
                Rename
              </button>
              <button
                type="button"
                data-drop-to-ground=""
                disabled={
                  editorMode !== 'object' ||
                  (selectedPartIds.length === 0 && selectedGroupId === null)
                }
                title={
                  editorMode !== 'object'
                    ? 'Switch to Build first — Drop to Ground acts on whole parts'
                    : selectedPartIds.length === 0 && selectedGroupId === null
                      ? 'Select a part or group first — Drop to Ground then rests it on Y = 0'
                      : 'Rest the selection on the ground plane Y = 0'
                }
                onClick={handleDropToGround}
              >
                Drop to Ground
              </button>
              <button
                type="button"
                disabled={primaryPart === null}
                title={
                  primaryPart === null
                    ? 'Select a part first — Duplicate then copies it'
                    : 'Duplicate the selected part'
                }
                onClick={handleDuplicate}
              >
                Duplicate
              </button>
              <button
                type="button"
                disabled={
                  selectedPartIds.length === 0 && selectedGroupId === null
                }
                title={
                  selectedPartIds.length === 0 && selectedGroupId === null
                    ? 'Select a part or group first — Delete then removes it (Cmd/Ctrl+Z to undo)'
                    : 'Delete the selection (Cmd/Ctrl+Z to undo)'
                }
                onClick={handleDelete}
              >
                Delete
              </button>
            </div>
            {/* 15i: Join Parts moved beside Weld in the selection-actions
                panel above the Parts list (data-join-weld-panel). */}
            <div
              className="intersection-actions"
              role="group"
              aria-label="Check intersections"
              data-intersection-actions=""
            >
              <span className="intersection-label">Intersections</span>
              <button
                type="button"
                data-check-intersections="selection"
                title={
                  selectedPartIds.length === 0
                    ? 'Select parts first — Check Selected then compares them against the scene'
                    : 'Check the selected parts against the scene without changing anything'
                }
                disabled={selectedPartIds.length === 0}
                onClick={() => handleCheckIntersections('selection')}
              >
                Check Selected
              </button>
              <button
                type="button"
                data-check-intersections="scene"
                title="Check every part pair in the scene without changing anything"
                onClick={() => handleCheckIntersections('scene')}
              >
                Check Scene
              </button>
            </div>
            {intersectionFeedback !== null && (
              <div
                className="intersection-results"
                data-intersection-results=""
                data-intersection-result-scope={intersectionFeedback.scope}
              >
                <p className="panel-hint" data-intersection-summary="">
                  {intersectionFeedback.status}
                </p>
                {intersectionFeedback.pairs.length === 0 ? (
                  <p className="panel-hint" data-intersection-empty="">
                    No confirmed triangle intersections to highlight.
                  </p>
                ) : (
                  <ul
                    className="intersection-pairs"
                    aria-label="Intersecting pairs"
                  >
                    {intersectionFeedback.pairs.map((pair) => (
                      <li
                        key={pair.pairId}
                        className={
                          focusedIntersectionPairId === pair.pairId
                            ? 'intersection-pair intersection-pair--focused'
                            : 'intersection-pair'
                        }
                        data-intersection-pair={pair.pairId}
                        data-intersection-triangles={
                          pair.triangleIntersections
                        }
                        data-intersection-axis={pair.axis}
                        data-intersection-depth={pair.depth}
                      >
                        <span className="intersection-pair-label">
                          {pair.label}
                        </span>
                        <span className="intersection-pair-meta">
                          {pair.triangleIntersections} tri ·{' '}
                          {formatSeparation(pair)}
                        </span>
                        <button
                          type="button"
                          data-focus-intersection-pair={pair.pairId}
                          aria-pressed={
                            focusedIntersectionPairId === pair.pairId
                          }
                          title="Frame this pair in the viewport without transforming it"
                          onClick={() => handleFocusIntersectionPair(pair)}
                        >
                          Focus pair
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <div className="mirror-actions" role="group" aria-label="Mirror axis">
              <span className="mirror-label">Mirror</span>
              {mirrorAxes.map((axis) => (
                <button
                  key={axis}
                  type="button"
                  disabled={duplicateTargetId === null}
                  title="Create a guarded mirrored counterpart through the parent origin (locked, keyed and Shared Rig sources are rejected)"
                  onClick={() => handleMirror(axis)}
                >
                  {axis.toUpperCase()}
                </button>
              ))}
            </div>
            <div
              className="duplicate-along-actions"
              role="group"
              aria-label="Duplicate along axis"
            >
              <span className="duplicate-along-label">Duplicate along</span>
              {mirrorAxes.map((axis) => (
                <button
                  key={axis}
                  type="button"
                  aria-pressed={duplicateRowAxis === axis}
                  onClick={() => setDuplicateRowAxis(axis)}
                >
                  {axis.toUpperCase()}
                </button>
              ))}
              <label>
                Count{' '}
                <input
                  type="number"
                  aria-label="Duplicate along axis count including source"
                  min={1}
                  max={MAX_DUPLICATE_ALONG_AXIS_TOTAL}
                  step={1}
                  value={duplicateRowCount}
                  onChange={(event) => setDuplicateRowCount(event.target.value)}
                />
              </label>
              <label>
                Spacing{' '}
                <input
                  type="number"
                  aria-label="Duplicate along axis spacing per step"
                  step="any"
                  value={duplicateRowSpacing}
                  onChange={(event) => setDuplicateRowSpacing(event.target.value)}
                />
              </label>
              <span className="duplicate-along-hint">
                parent-space · negative = opposite direction
              </span>
              <span data-duplicate-along-preview="">
                {(() => {
                  const count = Number(duplicateRowCount)
                  const spacing = Number(duplicateRowSpacing)
                  if (
                    !Number.isInteger(count) ||
                    count < 1 ||
                    count > MAX_DUPLICATE_ALONG_AXIS_TOTAL ||
                    !Number.isFinite(spacing) ||
                    spacing === 0
                  ) {
                    return `Invalid: count 1-${MAX_DUPLICATE_ALONG_AXIS_TOTAL} (incl. source), spacing non-zero`
                  }
                  if (duplicateTargetId === null) {
                    return 'Select a part or group to duplicate'
                  }
                  let expansion: ReturnType<typeof duplicateAlongAxisExpansion>
                  try {
                    expansion = duplicateAlongAxisExpansion(
                      document,
                      duplicateTargetId,
                      count,
                    )
                  } catch {
                    return 'Select a part or group to duplicate'
                  }
                  if (
                    expansion.newNodes >
                    MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES
                  ) {
                    return `Too large: ${expansion.newNodes} new nodes exceeds the ${MAX_DUPLICATE_ALONG_AXIS_EXPANDED_NODES}-node expanded cap`
                  }
                  return `${count} total · ${expansion.newRoots} new roots · ${expansion.newNodes} new nodes · ${expansion.newFaces} new faces · span (signed) ${((count - 1) * spacing).toFixed(3)}`
                })()}
              </span>
              <button
                type="button"
                data-duplicate-along-apply=""
                disabled={duplicateTargetId === null}
                onClick={handleDuplicateAlongAxis}
              >
                Duplicate row
              </button>
            </div>
            <div className="align-actions" role="group" aria-label="Align parts">
              <span
                className="align-label"
                data-align-anchor={alignAnchor?.name ?? ''}
                title={
                  alignAnchor === null
                    ? 'Select two or more parts'
                    : `Align other parts to ${alignAnchor.name}`
                }
              >
                {alignAnchor === null
                  ? 'Align'
                  : `Align to ${alignAnchor.name}`}
              </span>
              {ALIGN_AXES.map((axis) => (
                <button
                  key={axis}
                  type="button"
                  data-align-axis={axis}
                  disabled={!canAlign}
                  aria-label={
                    alignAnchor === null
                      ? `Align ${axis.toUpperCase()}`
                      : `Align to ${alignAnchor.name} on ${axis.toUpperCase()}`
                  }
                  onClick={() => handleAlign(axis)}
                >
                  {axis.toUpperCase()}
                </button>
              ))}
            </div>
            <div
              className="align-distribute-preview"
              data-align-distribute-preview=""
              role="group"
              aria-label="Preview align or distribute"
            >
              <span className="align-label">Preview</span>
              {ALIGN_AXES.map((axis) => (
                <button
                  key={axis}
                  type="button"
                  data-align-distribute-axis={axis}
                  aria-pressed={alignDistributeAxis === axis}
                  disabled={!canAlign}
                  aria-label={`Preview on ${axis.toUpperCase()}`}
                  onClick={() =>
                    handleAlignDistributePreview(
                      alignDistributePreviewState?.kind ?? 'align',
                      axis,
                    )
                  }
                >
                  {axis.toUpperCase()}
                </button>
              ))}
              <button
                type="button"
                data-align-distribute-kind="align"
                disabled={!canAlign}
                onClick={() =>
                  handleAlignDistributePreview('align', alignDistributeAxis)
                }
              >
                Align preview
              </button>
              <button
                type="button"
                data-align-distribute-kind="distribute"
                disabled={!canAlign}
                onClick={() =>
                  handleAlignDistributePreview(
                    'distribute',
                    alignDistributeAxis,
                  )
                }
              >
                Distribute preview
              </button>
              {alignDistributeReason !== null && (
                <span
                  className="panel-hint"
                  data-align-distribute-reason=""
                >
                  {alignDistributeReason}
                </span>
              )}
              {alignDistributePlan !== null && alignDistributePlan.ok && (
                <div data-align-distribute-plan="">
                  <p className="panel-hint" data-align-distribute-summary="">
                    {describeAlignDistributePlan(alignDistributePlan.plan)}
                    {alignDistributePlan.plan.alreadyPlaced
                      ? ' · already placed'
                      : ''}
                  </p>
                  <ul className="align-distribute-rows">
                    {alignDistributePlan.plan.rows.map((row) => (
                      <li key={row.partId} data-align-distribute-row={row.partId}>
                        {row.partName}
                        {row.fixed ? ' (fixed)' : ''}:{' '}
                        {row.currentCenter.toFixed(3)} →{' '}
                        {row.targetCenter.toFixed(3)} (Δ{' '}
                        {row.delta >= 0 ? '+' : ''}
                        {row.delta.toFixed(3)})
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    data-align-distribute-apply=""
                    disabled={alignDistributePlan.plan.alreadyPlaced}
                    onClick={handleAlignDistributeApply}
                  >
                    Apply
                  </button>{' '}
                  <button
                    type="button"
                    data-align-distribute-cancel=""
                    onClick={handleAlignDistributeCancel}
                  >
                    Cancel
                  </button>
                </div>
              )}
              {alignDistributePlan !== null && !alignDistributePlan.ok && (
                <p className="panel-hint" data-align-distribute-reason="">
                  {alignDistributePlan.reason}
                </p>
              )}
            </div>
            <p className="panel-hint">
              Cmd/Ctrl-click rows to add to the selection.
            </p>
            {editorMode === 'object' && socketDockPanelMounted && (
              <>
              <button type="button" aria-pressed={pickPropSocket}
                onClick={() => setPickPropSocket(!pickPropSocket)}>
                {pickPropSocket ? 'Cancel socket pick' : 'Pick a prop socket'}
              </button>
              <SocketDockingPanel
                document={document}
                viewState={partViewState}
                selection={{ partId: primaryPartId, groupId: selectedGroupId }}
                preview={handleSocketDockPreview}
                apply={handleSocketDockApply}
                attach={handleSocketDockAttach}
                cancel={handleSocketDockCancel}
              />
              </>
            )}
          </div>

          <div
            className="paint-bake-panel"
            data-paint-bake-panel=""
            hidden={workspaceState.workspace !== 'paint'}
          >
            <NormalBakePanel
              api={liveApi}
              revision={session.revision}
              parts={document.parts}
              selectedPartIds={selectedPartIds}
              onStatus={setStatus}
            />
          </div>

          <div
            className="paint-solid-palette-panel"
            data-paint-solid-palette-panel=""
            hidden={workspaceState.workspace !== 'paint'}
          >
            {/* Keyed by generation + revision + selection (oxt0): any
                project replacement, commit or selection change remounts
                the panel and discards its draft. The panel pins the same
                context internally and re-validates before apply. */}
            <SolidPalettePanel
              key={JSON.stringify([session.generation, session.revision, selectedPartIds])}
              api={liveApi}
              document={session.committedDocument}
              revision={session.revision}
              partIds={selectedPartIds}
              onApplied={() => setStatus('Solid palette applied · Cmd/Ctrl+Z to undo')}
            />
          </div>

          <div
            className="animation-workspace-body"
            data-animation-workspace-body=""
            data-animation-inspector-slot=""
            hidden={editorMode !== 'animate'}
          >
            {animatePane === 'Cameras' && !activeClip && <p>Create or choose a clip to edit camera cuts.</p>}
            <RigTree
              model={rigDisplayModel}
              state={rigTreeDisplayState}
              document={document}
              onAction={handleRigTreeAction}
              onClearPrimaryTarget={handleClearRigPrimaryTarget}
              primaryTargetReason={selectedNodeRigReason}
            />
            {editorMode === 'animate' && animatePane === 'Rig' && animationEditSubmode === 'rig' && (
              <AutoBone
                preview={setBonePreview}
                viewport={viewportRef.current}
                key={JSON.stringify([session.generation, session.revision, selectedPartIds, selectedGroupId])}
                assembly={selectedGroupId}
                doc={session.committedDocument} ids={selectedPartIds}
                blocked={selectedNodeRigReason ?? (document.parts.some(part =>
                  (selectedPartIds.includes(part.id) || (selectedGroupId && part.parentGroupId === selectedGroupId)) &&
                  (hiddenPartIds.has(part.id) || lockedPartIds.has(part.id)))
                  ? 'Reveal and unlock selected parts first.'
                  : session.isEditing || animation.playing || animationStaged || chainPlan || setPivotEnabled || attachPending
                    ? 'Stop playback and finish the current edit.' : null)}
                applyBoth={(sourceChain, mirrorChain) => {
                  const decision = evaluateAnimationPolicy('rig-add-pivot', animationEditTargetForNode(selectedNodeId))
                  if (!decision.allowed) { setStatus(decision.reason); return }
                  applyAction(() => {
                    if (session.apply(current => applyChainPair(current, sourceChain, mirrorChain, createNodeId('auto-bone'), createNodeId('auto-bone-mirror')))) {
                      setAnimatePane('Rig tree')
                      setStatus('Added both rigs · choose a bone to pose')
                    }
                  }, 'Add mirrored rigs')
                }}
                apply={chain => {
                  const decision = evaluateAnimationPolicy('rig-add-pivot', animationEditTargetForNode(selectedNodeId))
                  if (!decision.allowed) { setStatus(decision.reason); return }
                  applyAction(() => {
                    const root = createNodeId('auto-bone')
                    if (session.apply(current => rigBody(current,root,chain))) {
                      selectGroupOnly(root)
                      setAnimatePane('Rig tree')
                      setStatus('Added rig · choose a bone to pose')
                    }
                  }, 'Add rig')
                }}
              />
            )}
            {desktopRuntime && (
              <button
                type="button"
                data-pick-rig-project-source-native=""
                onClick={() => void handlePickRigProjectSourceNative()}
              >
                Pick rig source project…
              </button>
            )}
            <RigComponentReplacementPanel
              key={[
                session.generation,
                session.revision,
                rigReplacementPreferredSlotId ?? '',
                rigReplacementSources.map((s) => `${s.id}@${s.revision ?? ''}:${s.document.id}`).join('|'),
                rigReplacementApplyCount,
              ].join(':')}
              document={document}
              revision={session.revision}
              generation={session.generation}
              slots={orderSlotsForRigReplacement(
                document.sharedRig?.slots ?? [],
                rigReplacementPreferredSlotId,
              )}
              sources={rigReplacementSources}
              onApply={handleApplyRigComponentReplacement}
              onCancel={handleCancelRigComponentReplacement}
            />
            {rigReplacementSourceError !== null && (
              <p role="status" data-r5-source-load-error="">
                {rigReplacementSourceError}
              </p>
            )}
            <AnimationRigPanel
              document={document}
              selectedNodeId={selectedNodeId}
              rigProjectSourceDocument={rigProjectSourceDocument}
              onPickRigProjectSource={handlePickRigProjectSource}
              onCreateRigProject={handleCreateRigProject}
              onCancelRigProject={handleCancelRigProject}
              rigProjectClipIds={rigProjectClipIds}
              onRigProjectClipIdsChange={setRigProjectClipIds}
              onRemoveRigReferenceGeometry={handleRemoveRigReferenceGeometry}
              rigProjectLibraryClipIds={rigProjectLibraryClipIds}
              onRigProjectLibraryClipIdsChange={setRigProjectLibraryClipIds}
              rigProjectIncludeReferenceGeometry={rigProjectIncludeReferenceGeometry}
              onRigProjectIncludeReferenceGeometryChange={setRigProjectIncludeReferenceGeometry}
              decodeRigProjectArchive={decodeProjectArchive}
              onDeclareRigSlot={handleDeclareRigSlot}
              onApplySkeletalPlan={handleApplySkeletalPlan}
              setPivotEnabled={setPivotEnabled}
              attachPending={attachPending}
              preserveMotionOnReparent={preserveMotionOnReparent}
              onPreserveMotionOnReparentChange={setPreserveMotionOnReparent}
              onToggleSetPivot={toggleSetPivot}
              onAddPivot={handleAddPivot}
              onBeginAttach={handleBeginAttach}
              onCancelAttach={handleCancelAttach}
              onDetach={handleDetach}
              sharedRigNamespace={sharedRigNamespace}
              onSharedRigNamespaceChange={setSharedRigNamespace}
              onCreateSharedRig={handleCreateSharedRig}
              onReviseSharedRig={handleReviseSharedRig}
              onClearSharedRig={handleClearSharedRig}
              reusablePoseNames={savedPoses(document).map(({ id, name }) => ({ id, name }))}
              onCapturePose={handleCaptureReusablePose}
              onRemovePose={handleRemoveReusablePose}
              onPreviewPose={handlePreviewReusablePose}
              onApplyPose={handleApplyReusablePose}
              onMirrorPose={handleMirrorReusablePose}
              lockedPoseNodeIds={new Set([...rigControlsMask.lockedIds, ...rigMeshMask.lockedIds])}
              editSubmode={animationEditSubmode}
              switchBlockReason={animationEditSwitchReason}
              onSelectEditSubmode={selectAnimationEditSubmode}
              actionReasons={animationPanelActionReasons}
              autoKey={animation.autoKey}
              onToggleAutoKey={handleAnimationToggleAutoKey}
              onSetKey={handleAnimationSetKey}
              stagedPose={animationStaged}
              onDiscardStagedPose={handleDiscardStagedPose}
              onStageBranchReset={handleStageBranchReset}
              onApplyBranchReset={handleApplyBranchReset}
              branchResetSummary={branchResetPlan === null
                ? null
                : `Reset ${branchResetPlan.plan.nodeIds.map(id => animationNodeName(id)).join(', ')} to authored rest at frame ${branchResetPlan.plan.frame}.`}
              targetPreview={<TwoBoneTargetPreview
                key={JSON.stringify([projectLifecycle.generation, activeClip?.id])}
                document={document} clip={activeClip} frame={animation.frame}
                selectedNodeId={selectedNodeId} revision={session.revision}
                disabled={!canSolve || bakePreviewBlockReason !== null}
                disabledReason={twoBoneDisabledReason}
                commitDisabledReason={twoBoneCommitDisabledReason}
                preview={currentPlan}
                onPreview={(plan) => {
                  if (!plan) {
                    setChainPlan(null)
                    setStatus('IK preview cancelled · no keys written')
                    return
                  }
                  const blockReason = rigEditBlockReason(
                    'bake-preview',
                    plan.affectedNodeIds,
                  )
                  if (blockReason !== null) {
                    setStatus(blockReason)
                    throw new Error(blockReason)
                  }
                  setChainPlan(plan)
                  animationWorkspace.setFrame(plan.keys[0].key.frame)
                }}
                onCommit={(plan) => applyAction(() => {
                  if (plan !== currentPlan || !canSolve) throw new Error('Preview the range again')
                  const blockReason = rigEditBlockReason(
                    'bake-commit',
                    plan.affectedNodeIds,
                  )
                  if (blockReason !== null) throw new Error(blockReason)
                  const applied = session.apply(bakeTargetKeysEdit(plan, session.revision))
                  setChainPlan(null)
                  setStatus(
                    applied
                      ? `Committed ${plan.keys.length} pose keys · Cmd/Ctrl+Z to undo`
                      : 'Bake unchanged · no keys written',
                  )
                }, 'Bake pose keys')}
              />}
            />
            <section data-skin-deformation-preview-host="" aria-label="Skin deformation preview">
              {skinPreviewVisible ? (
                skinPreviewTarget.partId !== null && skinPreviewTarget.rows !== null ? (
                  <>
                    <p role="status">
                      {skinPreviewTarget.source === 'persistent'
                        ? 'Skin preview · persistent skin weights for selected part (read-only)'
                        : 'Skin preview · transient two-joint preview, not saved (read-only)'}
                    </p>
                    <SkinDeformationPreview
                      document={document}
                      partId={skinPreviewTarget.partId}
                      rows={skinPreviewTarget.rows}
                      clipId={activeClip?.id}
                      projectGeneration={projectGeneration}
                      revision={session.revision}
                      cache={skinFrameCache}
                      frame={skinPreviewFrame}
                      onFrameChange={setSkinPreviewFrame}
                      onCancel={handleCancelSkinPreview}
                    />
                  </>
                ) : (
                  <p role="status" data-skin-preview-unavailable="">
                    {skinPreviewTarget.reason ?? 'Skin preview unavailable for the current selection.'}
                  </p>
                )
              ) : (
                <button type="button" data-show-skin-preview="" onClick={() => setSkinPreviewVisible(true)}>
                  Show skin preview
                </button>
              )}
            </section>
            <section data-bind-space-edit-host="" aria-label="Bind-space editing host">
              <BindSpaceEditPanel
                partId={bindSpaceTarget.partId ?? '(no skinned part)'}
                mode={editSpaceMode}
                onModeChange={handleBindSpaceModeChange}
                plan={bindSpacePlan}
                onApplyPlan={handleApplyBindSpacePlan}
                onCancelPlan={handleCancelBindSpacePlan}
                vertices={bindSpaceTarget.vertices}
                onAuthorEdit={handleAuthorBindSpaceEdit}
                disabledReason={bindSpaceTarget.reason}
                previewSummary={bindSpacePreviewSummary(document, bindSpacePlan)}
              />
            </section>
            <section data-weight-authoring-host="" aria-label="Weight authoring host">
              <p data-weight-vertex-selection-count="">
                {`${weightTarget.selectedVertexIds.length} vertex(es) selected for weight authoring`}
              </p>
              <div>
                <button type="button" data-weight-select-all-vertices=""
                  disabled={weightTarget.partId === null || weightTarget.allVertexIds.length === 0}
                  onClick={handleWeightSelectAllVertices}>
                  Select all vertices
                </button>
                <button type="button" data-weight-clear-vertex-selection=""
                  disabled={weightTarget.transientVertexIds.length === 0}
                  onClick={() => setWeightTransientVertexIds([])}>
                  Clear vertex selection
                </button>
              </div>
              <label>
                Vertex range (1-based, e.g. 2-3)
                <input type="text" aria-label="Weight vertex range" data-weight-vertex-range=""
                  value={weightVertexRangeText} onChange={(event) => setWeightVertexRangeText(event.target.value)}
                  placeholder="1-2" />
              </label>
              <button type="button" data-weight-select-range=""
                disabled={weightTarget.partId === null || weightVertexRangeText.trim() === '' || weightVertexRange.error !== null}
                onClick={handleWeightSelectRange}>
                Select vertex range
              </button>
              {weightVertexRange.error !== null
                ? <p role="alert">{weightVertexRange.error}</p> : null}
              <label>
                Vertex ids to select (comma-separated)
                <input type="text" aria-label="Weight vertex ids" data-weight-vertex-ids=""
                  value={weightVertexIdsText} onChange={(event) => setWeightVertexIdsText(event.target.value)}
                  placeholder="v-elbow, v-tip" />
              </label>
              <button type="button" data-weight-select-vertex-ids=""
                disabled={weightTarget.partId === null || weightVertexIdsText.trim() === ''}
                onClick={handleWeightSelectIdsFromText}>
                Select listed vertices
              </button>
              {/* Lock controls live in WeightAuthoringPanel's Weight locks
                  fieldset (data-weight-panel-locked-*); callbacks below
                  mirror them into weightLockedText/weightLockedChannelsText
                  host state, reset on target/project change above. */}
              <label>
                Mirror pairs (source&gt;target, …)
                <input type="text" aria-label="Mirror pairs" data-weight-mirror-pairs=""
                  value={weightMirrorPairsText} onChange={(event) => setWeightMirrorPairsText(event.target.value)}
                  placeholder="v-left>v-right" />
              </label>
              <label>
                Mirror binding map (from:to, …)
                <input type="text" aria-label="Mirror binding map" data-weight-mirror-binding-map=""
                  value={weightMirrorBindingText} onChange={(event) => setWeightMirrorBindingText(event.target.value)}
                  placeholder="shoulder:shoulder" />
              </label>
              {weightMirrorPairs.error !== null
                ? <p role="alert">{weightMirrorPairs.error}</p> : null}
              {weightMirrorBindingMap.error !== null
                ? <p role="alert">{weightMirrorBindingMap.error}</p> : null}
              <WeightAuthoringPanel
                key={`${projectGeneration}:${weightTarget.partId ?? 'none'}`}
                document={document}
                revision={session.revision}
                partId={weightTarget.partId}
                selectedVertexIds={weightTarget.selectedVertexIds}
                availableVertexIds={weightTarget.allVertexIds}
                onSelectedVertexIdsChange={(vertexIds) => setWeightTransientVertexIds([...vertexIds])}
                lockedVertexIds={parseLockedVertexIds(weightLockedText)}
                onLockedVertexIdsChange={(vertexIds) => setWeightLockedText(vertexIds.join(', '))}
                {...(weightLockedChannels.error === null && weightLockedChannels.channels.length > 0
                  ? { lockedChannels: weightLockedChannels.channels } : {})}
                onLockedChannelsChange={(channels) => setWeightLockedChannelsText(
                  channels.map((c) => `${c.vertexId}:${c.joint}:${c.weight}`).join(', '),
                )}
                segments={weightTarget.segments}
                {...(weightMirrorPairs.error === null && weightMirrorPairs.pairs.length > 0
                  ? { mirrorPairs: weightMirrorPairs.pairs } : {})}
                {...(weightMirrorBindingMap.error === null && Object.keys(weightMirrorBindingMap.map).length > 0
                  ? { mirrorBindingMap: weightMirrorBindingMap.map } : {})}
                posedPreview={activeClip !== null
                  ? { clipId: activeClip.id, frame: animation.frame } : null}
                disabledReason={weightDisabledReason}
                onApplyEdit={handleWeightApplyEdit}
                onCancel={handleWeightCancel}
              />
            </section>
            <section data-animated-clearance-host="" aria-label="Animated clearance review host">
              <h2>Animated clearance review</h2>
              <button type="button" data-run-animated-clearance=""
                onClick={handleRunAnimatedClearance}>
                Run animated clearance review
              </button>
              {animatedClearanceStatus !== null ? (
                <p role="status" data-clearance-app-status="">{animatedClearanceStatus}</p>
              ) : null}
              <AnimatedClearanceReviewPanel
                review={animatedClearanceReview}
                onJumpToFrame={handleClearanceJumpToFrame}
              />
            </section>
            <section data-diagnostics-host="" aria-label="Scoped diagnostics host">
              <h2>Scoped diagnostics</h2>
              <button type="button" data-run-diagnostics=""
                onClick={handleRunDiagnosticsUi}>
                Run scoped diagnostics
              </button>
              {diagnosticsStatus !== null ? (
                <p role="status" data-diagnostics-app-status="">{diagnosticsStatus}</p>
              ) : null}
              <DiagnosticsPanel
                events={diagnosticsRun?.events ?? null}
                incompleteReasons={diagnosticsRun?.coverage.incompleteReasons ?? []}
                suppressedEvents={diagnosticsRun?.suppressedEvents ?? 0}
                selectedKeys={selectedDiagnosticKeys}
                onSelect={handleDiagnosticsSelect}
                onJumpToWorst={(target) => handleDiagnosticsJump(target)}
                onJumpToFirst={(target) => handleDiagnosticsJump(target)}
                onIsolate={(target) => handleDiagnosticsIsolate(target)}
                onRerun={handleDiagnosticsRerun}
                onAnnotateIntentional={handleDiagnosticsAnnotate}
              />
            </section>
            <PoseMotionAuthoringPanel
              document={document}
              revision={session.revision}
              activeClipId={animation.activeClipId}
              selectedNodeId={selectedNodeId}
              lockedNodeIds={[...lockedPartIds, ...rigControlsMask.lockedIds, ...rigMeshMask.lockedIds]}
              {...(poseMotionDisabledReason !== undefined ? { disabledReason: poseMotionDisabledReason } : {})}
              onBake={handlePoseMotionBake}
            />
            <div
              className="animation-inspector-panel"
              data-animation-inspector=""
            >
              <AnimationTimelineEditGuard
                reasons={animationTimelineEditReasons}
                keyActionReason={animationTimelineKeyActionReason}
                selectedKeyTarget={animationTimelineSelectedKeyTarget}
                showNotice={false}
                onBlockedAction={setStatus}
              >
                <AnimationTimelineInspector
                  controller={animationTimelineController}
                />
              </AnimationTimelineEditGuard>
            </div>
            <section className="panel-section" aria-label="Motion Review" data-motion-review="">
              <h3>Motion review</h3>
              <label>
                <input type="checkbox" checked={motionReviewEnabled}
                  onChange={(event) => setMotionReviewEnabled(event.target.checked)} />
                Show motion trail and onion poses
              </label>
              <label>
                Neighbor frames
                <input type="number" min="0" max="12" step="1" value={motionReviewCount}
                  onChange={(event) => setMotionReviewCount(Math.max(0, Math.min(12, Number(event.target.value) || 0)))} />
              </label>
              <fieldset>
                <legend>Local offset</legend>
                {(['x', 'y', 'z'] as const).map((axis) => (
                  <label key={axis}>
                    {axis.toUpperCase()}
                    <input type="number" step="0.1" aria-label={`Local Offset ${axis.toUpperCase()}`}
                      value={motionReviewOffset[axis]}
                      onChange={(event) => {
                        const value = Number(event.target.value) || 0
                        setMotionReviewOffset((current) => ({ ...current, [axis]: value }))
                      }} />
                  </label>
                ))}
              </fieldset>
            </section>
          </div>

          {!desktopRuntime && <BridgePanel api={liveApi} />}
          </section>
          </div>

          {desktopRuntime && (
            <div
              id="sidebar-panel-agent"
              className="sidebar-tab-body"
              role="tabpanel"
              aria-labelledby="sidebar-tab-agent"
              data-sidebar-panel="agent"
              hidden={sidebarTab !== 'agent'}
              inert={sidebarTab !== 'agent'}
            >
              {desktopSceneClient !== null ? (
                <>
                  <AgentAccessPanel client={desktopSceneClient} />
                  <AgentSessionPanel
                    scene={desktopSceneClient}
                    onAttentionChange={setAcpAttention}
                  />
                </>
              ) : (
                <p className="panel-hint">
                  Agent tools load when the desktop scene bridge is ready.
                </p>
              )}
            </div>
          )}

          {(status !== null ||
            fileError !== null ||
            exportError !== null ||
            importError !== null ||
            canMakePaintable) && (
            <div
              className="panel-section sidebar-global-status"
              data-sidebar-status=""
            >
              {status !== null && (
                /* X1: visual echo only — the single operation live region is
                   the status-hints span in the shell footer. */
                <p className="panel-status" data-operation-status-echo="">
                  {status}
                </p>
              )}
              {canMakePaintable && (
                <button
                  type="button"
                  data-make-paintable-context=""
                  onClick={handleMakePaintable}
                >
                  {MAKE_PAINTABLE_LABEL}
                </button>
              )}
              {fileError !== null && (
                <p
                  className="panel-status panel-status--error"
                  data-project-error=""
                >
                  {fileError}
                </p>
              )}
              {exportError !== null && (
                <p
                  className="panel-status panel-status--error"
                  data-export-error=""
                >
                  {exportError}
                </p>
              )}
              {importError !== null && (
                <p
                  className="panel-status panel-status--error"
                  data-import-error=""
                  data-import-missing={missingImportFiles.join(',')}
                >
                  {importError}
                </p>
              )}
            </div>
          )}

          {/* 15i: the sticky footer is outside both tab bodies, so the
              current operation (busy / error / cancelled / last status)
              and the project save state stay visible with Parts scrolled
              or Agent active, instead of the footer always saying Ready. */}
          <div
            className="panel-footer"
            data-panel-footer=""
            data-operation-tone={currentOperation.tone}
          >
            {currentOperation.message !== null && (
              <span
                className={`panel-footer-operation panel-footer-operation--${currentOperation.tone}`}
                data-operation-chrome=""
                data-operation-tone={currentOperation.tone}
                title={currentOperation.message}
              >
                {currentOperation.message}
              </span>
            )}
            <span
              className={`panel-footer-state panel-footer-state--${currentOperation.tone}`}
              data-footer-operation-state=""
            >
              <span className="status-led" aria-hidden="true" />
              {currentOperation.shortLabel}
            </span>{' '}
            <span>
              {document.parts.length}{' '}
              {document.parts.length === 1 ? 'part' : 'parts'} ·{' '}
              {selectedGroupId !== null
                ? 'group selected'
                : `${selectedPartIds.length} selected`}
            </span>{' '}
            <span
              className="panel-footer-project"
              data-footer-project-save-state={projectChrome.tone}
              title={projectChrome.label}
            >
              {projectChrome.stateLabel}
            </span>
          </div>
        </aside>
          }
          dock={
            <>
              {!animationDockActive && (
                <div
                  className="workspace-dock-placeholder"
                  data-workspace-dock-placeholder=""
                >
                  <p>
                    Animate playback and tracks live in the lower timeline
                    dock. Select Animate (6) to open it.
                  </p>
                </div>
              )}
              <div
                className="animation-timeline-dock"
                data-animation-dock=""
                hidden={!animationDockActive}
              >
                <AnimationTimelineEditGuard
                  reasons={animationTimelineEditReasons}
                  keyActionReason={animationTimelineKeyActionReason}
                  selectedKeyTarget={animationTimelineSelectedKeyTarget}
                  notice={animationTimelineBlockNotice}
                  onBlockedAction={setStatus}
                >
                  <AnimationTimelineDock
                    controller={animationTimelineController}
                  />
                </AnimationTimelineEditGuard>
              </div>
            </>
          }
          status={
            <WorkspaceStatusHints
              workspace={workspaceState}
              toolLabel={toolLabel}
              selectionLabel={selectionLabel}
              statusMessage={currentOperation.message}
            />
          }
        />
      </div>

      {dirtyReplacement !== null && (
        <DirtyProjectDialog
          projectName={dirtyReplacement.confirmation.document.name}
          replacementLabel={
            dirtyReplacement.kind === 'open'
              ? `opening ${dirtyReplacement.prepared.filename}`
              : 'starting a new session'
          }
          busy={dirtySaveBusy}
          message={dirtySaveMessage}
          onSave={() => void handleDirtySave()}
          onDiscard={handleDirtyDiscard}
          onCancel={handleDirtyCancel}
        />
      )}

      {turntableOpen && turntableSnapshot !== null && (
        <TurntableDialog
          snapshot={turntableSnapshot}
          projectName={turntableSnapshot.document.name}
          onClose={() => {
            if (isTurntableSnapshotCurrent(turntableSnapshot)) {
              closeTurntableDialog()
            }
          }}
          onStatus={(message) => {
            if (isTurntableSnapshotCurrent(turntableSnapshot)) {
              setStatus(message)
            }
          }}
          savePng={(bytes) =>
            handleSaveTurntablePng(turntableSnapshot.document.name, bytes)
          }
        />
      )}

      {gifOpen && gifSnapshot !== null && (
        <GifExportDialog
          snapshot={gifSnapshot}
          onClose={() => {
            if (isGifSnapshotCurrent(gifSnapshot)) {
              closeGifExportDialog()
            }
          }}
          onStatus={(message) => {
            if (isGifSnapshotCurrent(gifSnapshot)) {
              setStatus(message)
            }
          }}
          saveGif={(bytes, filename) => handleSaveGif(filename, bytes)}
        />
      )}

      <button
        type="button"
        aria-label="Open mixed family delivery"
        onClick={() => setFamilyDeliveryOpen((v) => !v)}
        style={{ position: 'fixed', right: 12, bottom: 12, zIndex: 40 }}
      >
        Mixed family…
      </button>
      {familyDeliveryOpen && (
        <FamilyDeliveryPanel
          document={document}
          onClose={() => setFamilyDeliveryOpen(false)}
          onStatus={(message) => setStatus(message)}
        />
      )}

      {glbExportSnapshot !== null && (
        <GlbExportDialog
          snapshot={glbExportSnapshot}
          onClose={closeGlbExportDialog}
          onStatus={(message) => {
            if (projectLifecycle.generation === glbExportSnapshot.generation) {
              setStatus(message)
            }
          }}
          onFocusNode={handleFocusDeliveryTarget}
          onExport={(options) => runGlbExport(glbExportSnapshot, options)}
        />
      )}

      {starterSurfaceOpen && recoveredBanner === null && dirtyReplacement === null && (
        <StarterSurface
          onEmpty={() => { setStarterSurfaceOpen(false); handleNewSessionClick() }}
          onOpen={() => { setStarterSurfaceOpen(false); handleOpenProjectClick() }}
          onStarter={handleStartStarter}
          onClose={() => setStarterSurfaceOpen(false)}
          skipNextTime={skipStarterSurface}
          onSkipChange={(skip) => { setSkipStarterSurface(skip); saveSkip(STARTER_SKIP_KEY, skip) }}
        />
      )}
      {starterGuideOpen && recoveredBanner === null && dirtyReplacement === null && (
        <StarterGuide
          onClose={() => setStarterGuideOpen(false)}
          skipNextTime={skipStarterGuide}
          onSkipChange={(skip) => { setSkipStarterGuide(skip); saveSkip(GUIDE_SKIP_KEY, skip) }}
        />
      )}
    </div>
  )
}

/** Keep panels mounted so jumping between tools preserves pending edits. */
function SidebarJump({ target, children }: { target: string; children: string }) {
  return (
    <button
      type="button"
      data-sidebar-jump={target}
      onClick={(event) => {
        const panel = event.currentTarget.closest('[data-sidebar-panel="parts"]')
        const section = panel?.querySelector<HTMLElement>(target)
        const pane = section?.closest<HTMLElement>('[data-inspector-pane]')
        const heading = pane?.querySelector(':scope > .panel-heading, :scope > .inspector-pane-heading')
        if (!section || !pane || !heading) return
        if (section instanceof HTMLDetailsElement) section.open = true
        section.tabIndex = -1
        section.focus({ preventScroll: true })
        pane.scrollTop += section.getBoundingClientRect().top - heading.getBoundingClientRect().bottom
      }}
    >
      {children}
    </button>
  )
}
