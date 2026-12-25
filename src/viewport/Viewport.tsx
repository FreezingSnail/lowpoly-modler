/**
 * Three.js editor viewport.
 *
 * Changing antialiasing or recovering from persistent context loss
 * recreates the renderer (fresh
 * canvas/context) and rebuilds the scene from props, while the camera rig
 * is retained across the recreation. The plain project document is
 * synchronised into a `DocumentScene`, while the camera rig owns orbit,
 * pan, zoom and the orthographic named views. Pointer gestures
 * distinguish a click from a drag: a click selects (or clears, on the
 * background) without moving the camera, while a drag moves it by the
 * rules in `./cameraGesture` — left-drag anywhere past the drag threshold
 * orbits in object mode, middle-drag orbits, right/Alt-drag pans, wheel
 * (or a two-finger pinch) zooms.
 */

import {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import * as THREE from 'three'
import { ReferenceLayer, type ReferenceHandle } from '../ui/ReferenceLayer'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import type {
  NamedCameraRecord,
  PartRecord,
  PointLightRecord,
  ProjectDocument,
  ProjectPresentation,
  ProjectPresentationPatch,
  Vec3,
} from '../editor/document'
import type { LightGestureController } from '../ui/lightGesture'
import { collectGroupPartIds, findNode } from '../editor/groupNodes'
import { propRootFor } from '../editor/propInsert'
import { sampleCameraFlythroughPath } from '../editor/cameraFlythroughs'
import {
  canTransformNode,
  findPartContainingFace,
  isFacePaintable,
  isPartEditable,
  type PartViewState,
} from '../editor/editability'
import type { EyedropSample } from '../paint/eyedropper'
import type { StrokeSample } from '../paint/stroke'
import {
  ViewportCamera,
  type ActiveCameraView,
  type CameraInteractionMode,
  type NamedView,
  type ViewportCameraOrbitPivotInfo,
  type ViewportCameraPoseInput,
  type ViewportCameraRigSnapshot,
  type ViewportCameraState,
} from './cameraControls'
import {
  flyMovementFromKeys,
  isSocketPickEligible,
  isShiftOrbitTarget,
  pinchStep,
  resolveCameraDrag,
  resolveCameraKeyCommand,
  selectDragConvertsToOrbit,
  shiftOrbitThresholdReached,
  type PinchPose,
} from './cameraGesture'
import {
  resolveDoubleActivation,
  resolveRightClickOutcome,
} from '../ui/viewportContextMenuModel'
import {
  combinePartBounds,
  frameSelectionPartIds,
} from './frameSelection'
import {
  ContactOutlineReconciler,
  SelectionOutlineReconciler,
  type ComputeGroupBox,
  type ResolvePartObject,
} from './selectionHelperReconciler'
import {
  createNodeWorldMatrix,
  worldMatrixToLocalTransform,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import {
  pivotFromWorldPosition,
  pivotHandleMatrix,
  pivotWorldPosition,
} from './pivotHandle'
import { paintSampleFromHit } from './paintInteraction'
import {
  captureMultiPartMove,
  captureMultiPartTransform,
  mergePoseOverrides,
  multiPartTransformDelta,
  planMultiPartMove,
  planMultiPartTransform,
  type MultiPartMoveBaseline,
  type TransformPosePreview,
} from './partTransform'
import type { NodeLocalTransform } from '../scene/sceneMath'
import type { MotionReviewSample } from '../editor/animationMotionReview'
import type { SampledPropertyOverlay } from '../editor/propertyLanes'
import { DocumentScene, type DocumentSceneLightSample } from './sceneObjects'
import type { PlacementHit } from './propPlacement'
import {
  assertNoOverlayLeakage,
  stripOverlaysForCapture,
  type DiagnosticOverlayDescriptor,
} from '../scripting/diagnosticsExposure'
import {
  DEFAULT_EFFECTIVE_VIEWPORT_DISPLAY,
  ModelDisplayController,
  renderModelDisplayFrame,
  type RenderModelDisplayFrameOptions,
  type RenderModelDisplayFrameResult,
} from './modelDisplay'
import type { ModelEdgeMode } from './modelEdges'
import { RigOverlay } from './rigOverlay'
import {
  createTwoBoneDragSession,
  resolveTwoBoneDragChain,
  twoBoneBlurCancel,
  twoBoneDragCancelPayload,
  twoBoneDragPayload,
  type TwoBoneDragCancelPayload,
  type TwoBoneDragPayload,
  type TwoBoneDragSession,
} from './twoBoneDrag'
import { buildRigDisplay } from './rigDisplayModel'
import type { RigPickResult } from './rigPicking'
import {
  DEFAULT_RIG_VIEWPORT_PREFERENCES,
  pickRigViewportTarget,
  resolveRigSelectedIds,
  resolveRigViewportGate,
  resolveRigViewportMasks,
  type RigViewportPreferences,
} from './rigViewport'
import {
  createViewportDisplayState,
  reduceViewportDisplay,
  VIEWPORT_OVERLAYS,
  type EffectiveViewportDisplay,
  type ViewportDisplayState,
} from '../ui/viewportDisplay'
import { resolveLightingRig } from './ditheredLighting'
import { frameToSeconds, tryResolveClipFps } from '../editor/clipClock'
import { lampConePreview } from '../editor/lampAuthoring'
import {
  editorRendererCreationOptions,
  resolveEditorAntialias,
  buildCameraHelperFrustum,
  translateCameraTargetDrag,
} from './editorRenderer'
import {
  captureGestureSnapSteps,
  gestureSnapSteps,
  type GestureSnapSteps,
  type SnapBounds,
  type SnapSettings,
} from './snapSettings'
import {
  axisDragAmount,
  faceNormal,
  normalizedScreenDirection,
  pointCentroid,
  pullDragDistance,
  pullHandlePlacement,
} from './shapeMath'
import type { ShapeFaceHit } from './shapePicking'
import {
  canHoverShapeFace,
  CoalescedFrameScheduler,
  HoverPointerQueue,
  pivotDisplayCacheKey,
  selectedCornersMovable,
  shapeOverlayVisibility,
  type ViewportOverlayFlag,
} from './shapeSelection'
import {
  CornerOcclusionCache,
  cornerVisibilityCacheKey,
  queryCornerOcclusion,
  type PointOcclusionCounters,
} from './shapeVisibility'
import {
  createViewportFrameReceipt,
  PlaybackFrameRecorder,
  playbackContinuityKey,
  type PlaybackFrameSample,
  type ViewportFrameReceipt,
  type ViewportStatsObservation,
} from './viewportFrameReceipt'
import {
  animateControlsMode,
  animateControlsSpace,
  type AnimateTool,
} from './animateTool'
import {
  PointLightGizmoDragController,
  PointLightGizmoOverlay,
  attachPointLightGizmoCancelListeners,
  isPointLightGizmoEnabled,
  proxyWorldPosition,
  resolveSelectedPointLightId,
  setProxyWorldPosition,
  type PointLightGizmoCancelTarget,
} from './pointLightGizmo'

/** Visible transform tools backed by a Three.js handle. */
export type TransformTool = 'move' | 'rotate' | 'resize'

/** Object transforms parts; Shape picks faces; Paint brushes pixels; Animate rigs pivots. */
export type EditorMode = 'object' | 'shape' | 'paint' | 'animate'

/** Shared painter mode used by the 3D brush and 2D canvas. */
export type PaintTool =
  | 'pencil'
  | 'eraser'
  | 'eyedropper'
  | 'fill'
  | 'line'
  | 'rectangle'

export type ShapeAxis = 'x' | 'y' | 'z'

/** FL8.6: editable saved-camera helpers and target drag commit callback. */
export interface ViewportCameraHelperTargetDrag {
  readonly cameraId: string
  readonly target: Vec3
  readonly baselineRevision: number
  readonly baselineGeneration: number
}

/**
 * FL8.13 editable flythrough control points: world-space path preview plus
 * draggable point handles rendered on the viewport-only helper layer.
 */
export interface ViewportCameraPathEditor {
  readonly points: readonly Vec3[]
  readonly closed: boolean
  readonly selectedIndex: number | null
  /** When false the path preview still draws but point handles reject drags. */
  readonly editable?: boolean
  readonly onSelectPoint?: (index: number) => void
  readonly onMovePoint?: (index: number, point: Vec3) => void
}

export interface ViewportCameraHelpers {
  readonly cameras: readonly NamedCameraRecord[]
  readonly selectedCameraId: string | null
  readonly outputCameraId: string | null
  /** Dedicated camera mode: show and pick frusta and targets only here. */
  readonly cameraMode: boolean
  readonly onSelectCamera?: (cameraId: string) => void
  readonly onTargetDragEnd?: (drag: ViewportCameraHelperTargetDrag) => void
  /** FL8.13 flythrough control-point path preview/editing. */
  readonly path?: ViewportCameraPathEditor | null
}

export interface ViewportHandle {
  boneView?: () => { host: HTMLDivElement; camera: THREE.Camera } | null
  /** Raycast visible document geometry for transient prop placement. */
  placementHit: (clientX: number, clientY: number, excludedPartIds: ReadonlySet<string>) => PlacementHit | null
  /** Look along the requested document axis with the orthographic camera. */
  setNamedView: (view: NamedView) => void
  /** Restore the saved free-perspective 3D camera. */
  setPerspectiveView: () => void
  /** Fit the selected part, or the whole scene when nothing is selected. */
  frameSelection: () => void
  /** FL8.5: focus the selected part/group and make its centre the orbit pivot. */
  focusSelection: () => void
  /** FL8.5: complete mutable camera rig snapshot for reversible piloting. */
  captureRigSnapshot: () => ViewportCameraRigSnapshot | null
  /** FL8.5: restore a snapshot verbatim (Cancel restores the exact view). */
  restoreRigSnapshot: (snapshot: ViewportCameraRigSnapshot) => void
  /** FL8.5: stop held-key fly movement and its timer immediately. */
  stopCameraFlyMotion: () => void
  /** FL8.5: true while a viewport camera/gizmo pointer drag is active. */
  isCameraInteractionActive: () => boolean
  /** X5: true while any Viewport-internal Escape owner is active (drag,
   * gizmo/two-bone drag, point-light drag, pivot pick) so the host Escape
   * router defers to the existing bubble-phase cancel handlers. */
  isEscapePreviewActive: () => boolean
  /** FL8.5: current orbit pivot and whether it was explicitly picked. */
  getOrbitPivot: () => ViewportCameraOrbitPivotInfo | null
  setOrbitPivot: (point: Vec3 | null) => void
  clearOrbitPivot: () => void
  beginOrbitPivotPick: () => void
  cancelOrbitPivotPick: () => void
  isOrbitPivotPickArmed: () => boolean
  getMoveSpeed: () => number
  setMoveSpeed: (speed: number) => number
  adjustMoveSpeed: (direction: -1 | 1) => number
  /** Fit specific document parts, such as a freshly imported group. */
  framePartIds: (partIds: readonly string[]) => void
  /**
   * Fit all currently visible posed geometry (4yi.2), including locked
   * parts and excluding hidden ones; preserves selection, projection
   * and orientation. No-op when nothing is visible.
   */
  frameScene: () => void
  /** Capture the fixed camera heading and tilt used by turntable export. */
  getCaptureCamera: () => {
    headingDegrees: number
    tiltDegrees: number
  }
  /** Snapshot active camera position/target/aspect for view actions. */
  getCameraState: () => ViewportCameraState | null
  /**
   * Freeze the full rendered viewport camera for shot export: world pose,
   * effective up, active lens, clip planes and viewport aspect. Read-only.
   */
  getShotCamera: () => import('../export/shotResolution').ShotCameraPose | null
  /**
   * Camera placement context for a newly added point light (L02/z50): the
   * active view target, the active camera's world quaternion, the finite
   * visible bounding-sphere radius (null when no visible bounds), and the
   * projection metadata used to clamp the lamp inside the visible
   * viewport. Read-only snapshot; never moves the camera or touches the
   * document.
   */
  getPointLightPlacementContext: () => {
    target: Vec3
    cameraQuaternion: { x: number; y: number; z: number; w: number }
    boundsRadius: number | null
    aspect: number
    projection: 'perspective' | 'orthographic'
    fovDegrees: number
    orthoHeight?: number
    cameraDistance: number
  } | null
  /** Apply a pose (frameNodes view action); lens fields optional (R05). */
  setCameraState: (state: ViewportCameraPoseInput) => void
  /**
   * Uniform-only lighting preview (P03): resolve the supplied (possibly
   * uncommitted) presentation into the shared rig uniforms and redraw.
   * Never syncs the document or rebuilds geometry; the structural sync
   * effect remains the only document path (F05 split intact).
   */
  previewLighting: (presentation: ProjectPresentation | undefined) => void
  /**
   * Read-only live viewport observation for `viewport-stats`: the last
   * completed render receipt (or null), renderer availability and WebGL
   * context-loss state. Never forces a redraw or mutates scene state.
   */
  getViewportStats: () => ViewportStatsObservation | null
  /** X4: union world bounds of the current selection (or primary part), read-only. */
  getSelectionBounds?: () => SnapBounds | null
}

export interface ViewportProps {
  document: ProjectDocument
  /** Session-only parts that leave the viewport, picking and UV guides. */
  hiddenPartIds: ReadonlySet<string>
  /** Session-only parts that stay visible but reject edits and paint. */
  lockedPartIds: ReadonlySet<string>
  selectedPartId: string | null
  /** Every part selected in the Parts panel, including multi-selection. */
  selectedPartIds: readonly string[]
  /** Selected group row; kept separate from the mesh-part selection. */
  selectedGroupId: string | null
  /**
   * Candidate Cut Face segment in part-local coordinates, drawn only as a
   * preview line over the committed mesh; null clears it.
   */
  cutFacePreview?: { partId: string; positions: readonly [Vec3, Vec3] } | null
  /**
   * Candidate Bevel Edge rails and end arcs in part-local coordinates,
   * drawn only as preview lines over the committed mesh; null clears them.
   * Each rail is a two-point polyline along the edge and each arc the
   * ordered profile points at one end.
   */
  bevelPreview?: {
    partId: string
    rails: readonly (readonly Vec3[])[]
    arcs: readonly (readonly Vec3[])[]
  } | null
  interactionMode: CameraInteractionMode
  transformTool: TransformTool | null
  /** Move, rotate or resize while previewing a timeline clip; null hides handles. */
  animateTool?: AnimateTool | null
  /** Sampled clip poses merged with staging; never written to the document. */
  poseOverrides?: PoseOverrideMap
  /** Session-only trail and onion wireframes; never enter DocumentScene/picking. */
  motionReview?: { trail: readonly Vec3[]; previous: readonly MotionReviewSample[]; next: readonly MotionReviewSample[] } | null
  /**
   * Baseline-relative modeling transform preview (A7): absolute local
   * transforms from the gesture baseline + explicit node ids. While its
   * baseline matches `document`, the viewport renders it through
   * `DocumentScene.applyPose` instead of structurally syncing the document.
   */
  transformPosePreview?: TransformPosePreview | null
  snapEnabled: boolean
  /** Session-only Snap increments shared by every snapping gesture. */
  snapSettings: SnapSettings
  /** Preview vertex snapping on animated models; never touches the document. */
  vertexSnap?: boolean
  /**
   * Transient alternate-PNG preview overrides by texture id, consulted
   * only when building this viewport scene. Export and still renders
   * build their own scenes without them and never see previews.
   */
  previewOverrides?: ReadonlyMap<string, THREE.Texture>
  mode: EditorMode
  /** Primary face for single-face Pull, Shrink and Grow. */
  selectedFaceId: string | null
  /** Every face in the Shape-mode selection; highlighted together. */
  selectedFaceIds: readonly string[]
  selectedCornerIds: readonly string[]
  /** Face highlighted from the 2D texture canvas, linked back into 3D. */
  highlightFace?: ShapeFaceHit | null
  /**
   * Confirmed intersecting pair to bound in red. Read-only feedback from the
   * on-demand intersection check; null clears the highlight.
   */
  intersectionPair?: readonly [string, string] | null
  /**
   * G3 editor-only diagnostic overlays (witness markers only). Drawn on a
   * viewport-only layer OUTSIDE `DocumentScene.root` and outside the
   * document, so they never enter scene bounds, picks or clean capture —
   * capture/delivery build their own `DocumentScene` from the document
   * snapshot and never consume this prop (see the draw effect, which also
   * runs the explicit `stripOverlaysForCapture` exclusion). Omitted/null
   * draws nothing.
   */
  diagnosticOverlays?: readonly DiagnosticOverlayDescriptor[] | null
  /** Report the face under the pointer so the 2D canvas can mirror it. */
  onHoverFace?: (face: ShapeFaceHit | null) => void
  /** Faces is the default; Edit Points reveals the existing corner targets. */
  pointEditing: boolean
  onTogglePointEditing: () => void
  /**
   * Plain click replaces the part selection; Shift-click toggles the part
   * in the shared ordered selection. Shape mode uses onPickShape instead.
   */
  onSelectPart: (partId: string | null, additive: boolean) => void
  /** Select a socket group from its editor guide pick proxy (A2). */
  onSelectSocketGroup?: (groupId: string) => void
  /** Allow direct socket picks only during an explicit attachment action. */
  socketSelectionEnabled?: boolean
  /** Select a part and face together from a Shape-mode click. */
  onPickShape: (
    partId: string | null,
    faceId: string | null,
    additive: boolean,
  ) => void
  /** Merge the selected same-part coplanar faces into one editable face. */
  onJoinFaces?: () => void
  /** Remove redundant coplanar seams across every visible, unlocked part. */
  onSimplifyModel?: () => void
  /** Session-only pull setting: absorb coplanar new side quads. */
  autoJoinOnPull?: boolean
  onToggleAutoJoinOnPull?: () => void
  /** Add or remove one corner from the Shape-mode selection. */
  onToggleCorner: (vertexId: string) => void
  /**
   * Begin one undoable Shape drag and return the gesture token every callback
   * for this drag must present. A late callback from an earlier gesture must
   * not affect a newer one.
   */
  onShapeDragStart?: (kind: 'corners' | 'pull') => number | void
  /** Move selected corners along one part-local axis. */
  onCornerDragPreview?: (
    axis: ShapeAxis,
    delta: number,
    gestureId?: number,
  ) => void
  /** Pull the selected face along its normal; zero restores the preview. */
  onPullPreview?: (distance: number, gestureId?: number) => void
  /** Finish the Shape drag so the session records one history step. */
  onShapeDragEnd?: (gestureId?: number) => void
  /** Abandon the Shape drag and restore its pre-drag snapshot. */
  onShapeDragCancel?: (gestureId?: number) => void
  /** Scale the selected cap by a relative factor. */
  onCapScale?: (factor: number) => void
  /** Inset the selected face and keep its center selected for Pull Face. */
  onInsetFace?: () => void
  /** Begin one undoable transform gesture. */
  onTransformStart?: () => void
  /** Intermediate local transform while a handle is being dragged. */
  onTransformPreview?: (
    nodeId: string,
    transform: NodeLocalTransform,
  ) => void
  /** Finish the gesture so the session can record one history step. */
  onTransformEnd?: () => void
  /**
   * Shared Move gesture: one ID-addressed local transform per selected part,
   * planned from the gesture-start baseline and previewed as a single map.
   */
  onTransformMultiPreview?: (
    transforms: ReadonlyMap<string, NodeLocalTransform>,
  ) => void
  /**
   * Abandon a shared gesture (Escape, pointer cancellation, or release on a
   * rejected delta), restoring baseline. An optional reason replaces the
   * default cancellation status.
   */
  onTransformCancel?: (reason?: string) => void
  /** Report why a shared Move was rejected, for status feedback. */
  onTransformBlocked?: (reason: string) => void
  /** Animate Rig: expose the selected node's pivot marker and handle. */
  setPivotEnabled?: boolean
  /** Begin one undoable pivot drag. */
  onPivotStart?: () => void
  /** Move the saved pivot to a new local position without moving the mesh. */
  onPivotPreview?: (nodeId: string, pivot: Vec3) => void
  /** Finish the pivot drag so the session records one history step. */
  onPivotEnd?: () => void
  /** Begin one 3D paint gesture and return its token. */
  onPaintStart?: (sample: StrokeSample) => number | void
  /** Continue the active 3D paint gesture at a new mapped ray hit. */
  onPaintSample?: (sample: StrokeSample, gestureId?: number) => void
  /** Finish the paint gesture as one undo step. */
  onPaintEnd?: (gestureId?: number) => void
  /** Abandon a paint gesture and restore its starting pixels. */
  onPaintCancel?: (gestureId?: number) => void
  /** Active paint tool; the eyedropper uses a click-only gesture. */
  paintTool: PaintTool
  /** Report a click-only eyedropper sample from the hit face's own page. */
  onEyedrop?: (sample: EyedropSample) => void
  /** Fill the clicked mapped face with the current paint colour. */
  onFillFace?: (sample: StrokeSample) => void
  /** Report a locked or hidden 3D paint target so the panel can explain it. */
  onBlockedPaint?: (partId: string) => void
  /** Report which camera view control should appear active. */
  onCameraViewChange?: (view: ActiveCameraView) => void
  /** FL8.5: called after any rig pose/speed/pivot mutation (pilot draft sync). */
  onCameraChange?: () => void
  onCameraSpeedChange?: (speed: number) => void
  onOrbitPivotPick?: (pivot: Vec3 | null, partId: string | null) => void
  /** Gate keyboard camera commands on modal/edit state from the host. */
  cameraNavigationEnabled?: boolean
  /** Apply PS1 stepped shading to model materials; off shows authored colour. */
  ditheredLighting: boolean
  /**
   * 7t3.2 temporary continuous-light comparison: lit materials shade with
   * unbanded Lambert so normal-map relief is visible. Session-only preview
   * state, never persisted; omitted/false = ordinary appearance.
   */
  continuousLighting?: boolean
  /**
   * w7v: true while the temporary lit comparison preview is active. The
   * viewport renders an unmistakable "Lighting preview" banner with an
   * exit control so the preview never persists invisibly after Paint
   * unmounts. Session-only; never persisted.
   */
  lightingPreviewActive?: boolean
  /** Exit the temporary lighting preview, restoring the saved rig. */
  onExitLightingPreview?: () => void
  /**
   * Saved presentation (R13): clear colour (`transparent` = legacy
   * transparent clear). Omitted = transparent.
   */
  background?: readonly [number, number, number] | 'transparent'
  /**
   * Saved presentation (R13): renderer antialiasing. A creation-time GL
   * attribute, so changing it recreates the renderer with a fresh context
   * (camera rig retained; scene/selection re-pushed from props). Omitted =
   * true (legacy), equivalent to explicit true.
   */
  antialias?: boolean
  /** Saved presentation (R13): R11 edge-outline overlay. Omitted = false. */
  outlines?: boolean
  /**
   * Point lights for the viewport gizmo (L04). World positions from the
   * committed presentation; omitted = no point helpers. The overlay is
   * viewport-only (outside DocumentScene.root): never bounds/ID/export.
   */
  pointLights?: readonly PointLightRecord[]
  /**
   * Point selected for translation, separate from part selection.
   * Controlled when supplied; when undefined the viewport keeps its
   * own session-local point selection (marker clicks still work).
   */
  selectedPointLightId?: string | null
  onSelectPointLight?: (pointLightId: string | null) => void
  /** Session helpers visibility (L04); omitted = visible. */
  helpersVisible?: boolean
  /** Shared P03 gesture controller for gizmo drags (one undo). */
  lightGesture?: LightGestureController
  /** Legacy per-sample patch sink when no gesture controller is supplied. */
  onLightingPatch?: (patch: ProjectPresentationPatch) => void
  /** Session editing lock: hides/freezes the point gizmo when true. */
  pointLightGizmoDisabled?: boolean
  /** Committed session revision recorded into completed-frame receipts. */
  documentRevision?: number
  /** Host project lifecycle generation recorded into receipts. */
  projectGeneration?: number
  /** Active animation clip sample shown by the viewport, or null. */
  animationSample?: {
    clipId: string
    frame: number
    publishSequence?: number
    /** Sampled typed property lanes (1.3.1) for light/project/fog/VFX consumers. */
    propertyOverlay?: SampledPropertyOverlay
  } | null
  /** F1 opt-in per-viewport diagnostic recorder; omitted/disabled = no-op. */
  playbackDiagnostics?: PlaybackFrameRecorder | null
  /** True only while the host animation transport is actively advancing. */
  playbackActive?: boolean
  /**
   * FL8.6 saved-camera helper layer: selectable frusta/aim lines and editable
   * target handles. Rendered on a viewport-only helper layer outside
   * DocumentScene so it never enters scene bounds, picks or clean capture.
   * Omitted = no camera helpers.
   */
  cameraHelpers?: ViewportCameraHelpers
  /**
   * vxdf.2 session-only viewport display preferences resolved by the host.
   * Omitted = Solid without the editor wireframe overlay.
   */
  viewportDisplay?: EffectiveViewportDisplay
  /**
   * vxdf.2 wireframe topology source. Defaults to `boundary`, so modeled
   * quads keep their four face-loop edges without a triangulation diagonal.
   */
  modelEdgeMode?: ModelEdgeMode
  /**
   * vxdf.7 session-only editor rig overlay preferences (style, independent
   * bone X-Ray and names/joints/axes toggles). Never persisted.
   */
  rigPreferences?: RigViewportPreferences
  /** vxdf.7 active IK preview joints highlighted with the distinct IK state. */
  rigIkJointIds?: readonly string[]
  /** vxdf.7 optional rig-mask ids forwarded from the rig hierarchy (.8). */
  rigHiddenJointIds?: readonly string[]
  rigHiddenSegmentIds?: readonly string[]
  rigVisibleJointIds?: readonly string[]
  rigIsolatedJointId?: string | null
  rigLockedJointIds?: readonly string[]
  rigLockedSegmentIds?: readonly string[]
  /**
   * vxdf.7 forward a picked stable rig joint id to existing node selection
   * (group pivot or part) without touching the animation frame/workspace.
   */
  onSelectRigJoint?: (jointId: string, additive: boolean) => void
  /**
   * X5 trial: stationary right-button release (<4px, mouse only) reports the
   * picked target (existing precedence joint > part > face > empty) for the
   * host's shared-command context menu. Right-drag pan is unchanged.
   */
  onContextMenuTarget?: (
    target: { kind: 'part' | 'joint' | 'face' | 'empty'; id: string | null; partId?: string | null },
    x: number,
    y: number,
  ) => void
  /** X5 trial: second left click on the same part within the interval. */
  onDoubleActivatePart?: (partId: string) => void
  /**
   * X16 trial: Pose-submode endpoint drag routed through the two-bone
   * solver. Preview stages poses only; commit is the host's single apply;
   * cancel discards staging. Absent handlers disable the trial drag.
   */
  onTwoBoneDragPreview?: (payload: TwoBoneDragPayload) => void
  onTwoBoneDragCommit?: (payload: TwoBoneDragPayload) => void
  onTwoBoneDragCancel?: (payload: TwoBoneDragCancelPayload) => void
  /**
   * X16: whole frame + playing state captured by the host at press time.
   * A drag never starts while playing; the captured frame gates commit.
   * Null outside Pose (or without a clip) disables the trial drag.
   */
  twoBoneDragContext?: {
    readonly frame: number
    readonly playing: boolean
    /** Active clip + document revision at press time (commit gates on both). */
    readonly clipId: string
    readonly revision: number
  } | null
}

interface PaintTraceEntry {
  kind: 'start' | 'sample' | 'end' | 'cancel'
  sequence: number
  gestureId?: number
  pointerId: number
  clientX: number
  clientY: number
  sampled?: boolean
  faceId?: string
  x?: number
  y?: number
}

interface DragState {
  pointerId: number
  startX: number
  startY: number
  lastX: number
  lastY: number
  mode: 'orbit' | 'pan' | 'look' | 'select' | 'shift-orbit' | 'paint' | 'eyedropper' | 'fill' | 'two-bone'
  partId: string | null
  /** Stable rig joint id when the select gesture started on a bone (vxdf.7). */
  rigJointId: string | null
  additive: boolean
  moved: boolean
  pointerType: string
  /** Object-mode select drag: becomes orbit past the drag threshold. */
  convertibleToOrbit: boolean
  /** Pressed button; only button 0 clicks select/clear on release. */
  button: number
  /** Shift sampled at press time (X5: release-time modifiers must not reclassify). */
  shiftKey: boolean
  /** Gesture token returned by onPaintStart; late callbacks present it. */
  gestureId?: number
}

interface ViewportRuntime {
  renderer: THREE.WebGLRenderer
  scene: THREE.Scene
  cameraRig: ViewportCamera
  documentScene: DocumentScene
  requestRender: () => void
  invalidateCamera: () => void
  invalidateOccluders: () => void
  setSelection: (
    partIds: readonly string[],
    primaryPartId: string | null,
    groupId: string | null,
  ) => void
  setIntersectionHighlight: (
    partIds: readonly [string, string] | null,
  ) => void
  refreshSelectionPose: (
    partIds: readonly string[],
    primaryPartId: string | null,
    groupId: string | null,
  ) => void
  refreshIntersectionHighlightPose: (
    partIds: readonly [string, string] | null,
  ) => void
  syncTransform: () => void
  syncPointLightGizmo: () => void
  syncPointLightPreview: (presentation: ProjectPresentation | undefined) => void
  syncShapeScene: () => void
  syncShapeOverlay: () => void
  clearShapeHover: () => void
  setDitheredLighting: (enabled: boolean) => void
  setContinuousLighting: (enabled: boolean) => void
  setVertexSnap: (enabled: boolean) => void
  setBackground: (background: readonly [number, number, number] | 'transparent' | undefined) => void
  setOutlines: (enabled: boolean) => void
  focusSelection: () => void
  beginOrbitPivotPick: () => void
  cancelOrbitPivotPick: () => void
  isOrbitPivotPickArmed: () => boolean
  stopFlyMotion: () => void
  isCameraInteractionActive: () => boolean
  isEscapePreviewActive: () => boolean
  syncCameraHelpers: () => void
  setMotionReview: (review: ViewportProps['motionReview']) => void
  syncModelDisplay: () => void
  syncViewportDisplay: () => void
  syncRigOverlay: () => void
  restoreXrayMaterials: () => void
  getSelectionBounds: () => SnapBounds | null
}

/** Resolve a presentation background into linear working RGB + clear alpha. */
function resolveClearColor(
  background: readonly [number, number, number] | 'transparent' | undefined,
): { readonly color: THREE.Color; readonly alpha: number } {
  if (background === undefined || background === 'transparent') {
    return { color: new THREE.Color(0, 0, 0), alpha: 0 }
  }
  return {
    color: new THREE.Color().setRGB(
      background[0] / 255,
      background[1] / 255,
      background[2] / 255,
      THREE.SRGBColorSpace,
    ),
    alpha: 1,
  }
}

function applyClearColor(
  renderer: THREE.WebGLRenderer,
  background: readonly [number, number, number] | 'transparent' | undefined,
): void {
  const clear = resolveClearColor(background)
  renderer.setClearColor(clear.color, clear.alpha)
}

/**
 * vxdf.3: resolved overlay masks the viewport applies on top of the `.1`
 * effective display. Clean View already masks the effective display to false
 * for grid, X-Ray, overlays and editor overrides; this maps those masks onto
 * concrete editor layers (and keeps legacy helpersVisible independent).
 */
export interface ViewportOverlayVisibility {
  readonly grid: boolean
  readonly references: boolean
  readonly helpers: boolean
  readonly selection: boolean
  readonly rig: boolean
  readonly motion: boolean
  readonly xray: boolean
  readonly editorOverrides: boolean
}

export function resolveViewportOverlayVisibility(
  display: EffectiveViewportDisplay,
  helpersVisible: boolean | undefined = true,
): ViewportOverlayVisibility {
  const legacyHelpers = helpersVisible !== false
  return {
    grid: display.grid,
    references: display.overlays.references && legacyHelpers,
    helpers: display.overlays.helpers && legacyHelpers,
    selection: display.overlays.selection,
    rig: display.overlays.rig,
    motion: display.overlays.motion,
    xray: display.xray,
    editorOverrides: display.editorOverrides,
  }
}

/**
 * App preference baseline: the `.1` reducer defaults (Solid, grid on,
 * editor overrides off) plus every existing editor overlay visible. Clean
 * View still masks the effective copies without changing these choices.
 */
export function createDefaultViewportDisplayState(): ViewportDisplayState {
  let state = createViewportDisplayState()
  for (const overlay of VIEWPORT_OVERLAYS) {
    state = reduceViewportDisplay(state, {
      type: 'set-overlay',
      overlay,
      enabled: true,
    })
  }
  return state
}

/** Omitted `viewportDisplay` host fallback: preserve historical overlays. */
export const LEGACY_EFFECTIVE_VIEWPORT_DISPLAY: EffectiveViewportDisplay = {
  ...DEFAULT_EFFECTIVE_VIEWPORT_DISPLAY,
  overlays: {
    helpers: true,
    references: true,
    selection: true,
    rig: true,
    motion: true,
  },
  editorOverrides: true,
}

/** Editor-only surface opacity multiplier while mesh X-Ray is active. */
export const XRAY_SURFACE_OPACITY = 0.35

interface SavedXrayMaterialState {
  readonly material: THREE.Material
  readonly transparent: boolean
  readonly opacity: number
  readonly depthWrite: boolean
  readonly alphaTest: number
  readonly side: THREE.Side
  readonly shaderOpacity: number | undefined
  readonly shaderAlphaMode: number | undefined
}

function shaderUniformNumber(
  material: THREE.Material,
  name: string,
): number | undefined {
  const uniforms = (material as THREE.ShaderMaterial).uniforms
  if (uniforms === undefined || uniforms === null) {
    return undefined
  }
  const uniform = uniforms[name]
  return uniform !== undefined && typeof uniform.value === 'number'
    ? uniform.value
    : undefined
}

function restoreXrayMaterial(saved: SavedXrayMaterialState): void {
  const material = saved.material
  const programChanged =
    material.transparent !== saved.transparent ||
    material.alphaTest !== saved.alphaTest
  material.transparent = saved.transparent
  material.opacity = saved.opacity
  material.depthWrite = saved.depthWrite
  material.alphaTest = saved.alphaTest
  material.side = saved.side
  const uniforms = (material as THREE.ShaderMaterial).uniforms
  if (saved.shaderOpacity !== undefined && uniforms?.uOpacity !== undefined) {
    uniforms.uOpacity.value = saved.shaderOpacity
  }
  if (
    saved.shaderAlphaMode !== undefined &&
    uniforms?.uAlphaMode !== undefined
  ) {
    uniforms.uAlphaMode.value = saved.shaderAlphaMode
  }
  if (programChanged) {
    material.needsUpdate = true
  }
}

/**
 * Transient editor-only X-Ray material override (vxdf.3).
 *
 * Mutates only the rendered viewport meshes' material render state (never
 * the document), including translucent BLEND materials, MASK cutout alpha
 * modes, shader opacity uniforms and depth flags. `sync(root, false)` or
 * `restore()` puts every saved value back verbatim; repeated calls are
 * idempotent and safe after a throw or project replacement.
 */
export class XrayMaterialOverride {
  private readonly saved = new Map<THREE.Material, SavedXrayMaterialState>()
  private applied = false

  get active(): boolean {
    return this.applied
  }

  get materialCount(): number {
    return this.saved.size
  }

  /**
   * Reconcile the override with the currently rendered mesh materials.
   * `false` restores everything; `true` snapshots and ghosts new materials
   * and restores stale ones that left the root. Returns the live count.
   */
  sync(root: THREE.Object3D, enabled: boolean): number {
    if (!enabled) {
      this.restore()
      return 0
    }
    const seen = new Set<THREE.Material>()
    root.traverse((object) => {
      const material = (object as THREE.Mesh).material as
        | THREE.Material
        | THREE.Material[]
        | undefined
      if (material === undefined) {
        return
      }
      const list = Array.isArray(material) ? material : [material]
      for (const entry of list) {
        if (entry === undefined || seen.has(entry)) {
          continue
        }
        seen.add(entry)
        if (!this.saved.has(entry)) {
          this.saveAndMutate(entry)
        }
      }
    })
    for (const [material, saved] of [...this.saved]) {
      if (!seen.has(material)) {
        restoreXrayMaterial(saved)
        this.saved.delete(material)
      }
    }
    this.applied = true
    return this.saved.size
  }

  /** Snapshot and ghost every unique material under `root`; returns count. */
  apply(root: THREE.Object3D): number {
    return this.sync(root, true)
  }

  /** Restore every saved material state verbatim; idempotent. */
  restore(): boolean {
    const restored = this.saved.size > 0
    for (const saved of this.saved.values()) {
      restoreXrayMaterial(saved)
    }
    this.saved.clear()
    this.applied = false
    return restored
  }

  private saveAndMutate(material: THREE.Material): void {
    const shaderOpacity = shaderUniformNumber(material, 'uOpacity')
    const shaderAlphaMode = shaderUniformNumber(material, 'uAlphaMode')
    this.saved.set(material, {
      material,
      transparent: material.transparent,
      opacity: material.opacity,
      depthWrite: material.depthWrite,
      alphaTest: material.alphaTest,
      side: material.side,
      shaderOpacity,
      shaderAlphaMode,
    })
    const baseOpacity = shaderOpacity ?? material.opacity
    const xrayOpacity =
      Math.min(1, Math.max(0, baseOpacity)) * XRAY_SURFACE_OPACITY
    // Side stays untouched so Three's picking raycast (which honours
    // material.side) keeps the exact document-facing hit results. Switching
    // transparent changes the built-in OPAQUE shader define (alpha forced
    // to 1), so the material program must refresh once per X-Ray toggle.
    const programChanged = !material.transparent || material.alphaTest !== 0
    material.transparent = true
    material.opacity = xrayOpacity
    material.depthWrite = false
    material.alphaTest = 0
    const uniforms = (material as THREE.ShaderMaterial).uniforms
    if (shaderOpacity !== undefined && uniforms?.uOpacity !== undefined) {
      uniforms.uOpacity.value = xrayOpacity
    }
    // MASK would discard the ghosted alpha; OPAQUE forces alpha to 1.
    // Mode 0 lets the normal shader emit the translucent xray alpha.
    if (shaderAlphaMode !== undefined && uniforms?.uAlphaMode !== undefined) {
      uniforms.uAlphaMode.value = 0
    }
    if (programChanged) {
      material.needsUpdate = true
    }
  }
}

export interface ViewportDisplayFrameOptions
  extends Omit<RenderModelDisplayFrameOptions, 'meshMode'> {
  readonly display: EffectiveViewportDisplay
  readonly xrayOverride?: XrayMaterialOverride
}

/**
 * Render one editor frame with the effective display applied. Mesh X-Ray
 * ghosts document surfaces in Solid and Solid + Wireframe; in Wireframe Only
 * it disables the depth prepass so hidden wireframe segments stay visible.
 * Materials and depth flags are restored in every exit path; project data,
 * selection and export scenes are never touched.
 */
export function renderViewportDisplayFrame(
  options: ViewportDisplayFrameOptions,
): RenderModelDisplayFrameResult {
  const { display, depthMaterial } = options
  const persistent = options.xrayOverride !== undefined
  const xray = options.xrayOverride ?? new XrayMaterialOverride()
  const wireframeOnly = display.meshMode === 'wireframe'
  const ghostSurfaces = display.xray && !wireframeOnly
  const disableWireDepthPrepass = display.xray && wireframeOnly
  const previousDepthWrite = depthMaterial.depthWrite
  let rendered = false
  try {
    if (persistent || ghostSurfaces) {
      xray.sync(options.modelRoot, ghostSurfaces)
    }
    if (disableWireDepthPrepass) {
      depthMaterial.depthWrite = false
    }
    const result = renderModelDisplayFrame({
      renderer: options.renderer,
      scene: options.scene,
      camera: options.camera,
      modelRoot: options.modelRoot,
      overlayRoot: options.overlayRoot,
      meshMode: display.meshMode,
      depthMaterial,
    })
    rendered = true
    return result
  } finally {
    if (disableWireDepthPrepass) {
      depthMaterial.depthWrite = previousDepthWrite
    }
    if (ghostSurfaces && (!persistent || !rendered)) {
      xray.restore()
    }
  }
}

const CONTEXT_RESTORE_GRACE_MS = 2000
const AUTOMATIC_RESTART_COOLDOWN_MS = 30000
const EMPTY_POSE_OVERRIDES: PoseOverrideMap = new Map()

const AXIS_HANDLE_OFFSET_PX = 46
const PULL_HANDLE_OFFSET_PX = 72

const Viewport = forwardRef<ViewportHandle, ViewportProps>(function Viewport(
  props,
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null)
  const runtimeRef = useRef<ViewportRuntime | null>(null)
  const onSelectRef = useRef(props.onSelectPart)
  const onSelectSocketGroupRef = useRef(props.onSelectSocketGroup)
  const socketSelectionEnabledRef = useRef(props.socketSelectionEnabled ?? false)
  const selectedPartIdRef = useRef(props.selectedPartId)
  const selectedPartIdsRef = useRef(props.selectedPartIds)
  const selectedGroupIdRef = useRef(props.selectedGroupId)
  const interactionModeRef = useRef(props.interactionMode)
  const documentRef = useRef(props.document)
  const hiddenPartIdsRef = useRef(props.hiddenPartIds)
  const lockedPartIdsRef = useRef(props.lockedPartIds)
  const transformToolRef = useRef(props.transformTool)
  const animateToolRef = useRef(props.animateTool ?? null)
  const poseOverridesRef = useRef(
    props.poseOverrides ?? EMPTY_POSE_OVERRIDES,
  )
  const playbackActiveRef = useRef(props.playbackActive === true)
  const playbackEpochRef = useRef(0)
  if (playbackActiveRef.current !== (props.playbackActive === true)) {
    playbackEpochRef.current += 1
  }
  playbackActiveRef.current = props.playbackActive === true
  const snapEnabledRef = useRef(props.snapEnabled)
  const snapSettingsRef = useRef(props.snapSettings)
  const onTransformStartRef = useRef(props.onTransformStart)
  const onTransformPreviewRef = useRef(props.onTransformPreview)
  const onTransformEndRef = useRef(props.onTransformEnd)
  const onTransformMultiPreviewRef = useRef(props.onTransformMultiPreview)
  const onTransformCancelRef = useRef(props.onTransformCancel)
  const onTransformBlockedRef = useRef(props.onTransformBlocked)
  const setPivotEnabledRef = useRef(props.setPivotEnabled ?? false)
  const onPivotStartRef = useRef(props.onPivotStart)
  const onPivotPreviewRef = useRef(props.onPivotPreview)
  const onPivotEndRef = useRef(props.onPivotEnd)
  const modeRef = useRef(props.mode)
  const selectedFaceIdRef = useRef(props.selectedFaceId)
  const selectedFaceIdsRef = useRef(props.selectedFaceIds)
  const selectedCornerIdsRef = useRef(props.selectedCornerIds)
  const cutFacePreviewRef = useRef(props.cutFacePreview ?? null)
  const bevelPreviewRef = useRef(props.bevelPreview ?? null)
  const highlightFaceRef = useRef(props.highlightFace ?? null)
  const onHoverFaceRef = useRef(props.onHoverFace)
  const pointEditingRef = useRef(props.pointEditing)
  const onPickShapeRef = useRef(props.onPickShape)
  const onJoinFacesRef = useRef(props.onJoinFaces)
  const onToggleCornerRef = useRef(props.onToggleCorner)
  const onShapeDragStartRef = useRef(props.onShapeDragStart)
  const onCornerDragPreviewRef = useRef(props.onCornerDragPreview)
  const onPullPreviewRef = useRef(props.onPullPreview)
  const onShapeDragEndRef = useRef(props.onShapeDragEnd)
  const onShapeDragCancelRef = useRef(props.onShapeDragCancel)
  const onPaintStartRef = useRef(props.onPaintStart)
  const onPaintSampleRef = useRef(props.onPaintSample)
  const onPaintEndRef = useRef(props.onPaintEnd)
  const onPaintCancelRef = useRef(props.onPaintCancel)
  const paintToolRef = useRef(props.paintTool)
  const onEyedropRef = useRef(props.onEyedrop)
  const onFillFaceRef = useRef(props.onFillFace)
  const onBlockedPaintRef = useRef(props.onBlockedPaint)
  const onCameraViewChangeRef = useRef(props.onCameraViewChange)
  const onCameraChangeRef = useRef(props.onCameraChange)
  const onCameraSpeedChangeRef = useRef(props.onCameraSpeedChange)
  const onOrbitPivotPickRef = useRef(props.onOrbitPivotPick)
  const cameraNavigationEnabledRef = useRef(
    props.cameraNavigationEnabled ?? true,
  )
  const pointLightsRef = useRef<readonly PointLightRecord[]>(
    props.pointLights ?? [],
  )
  const selectedPointLightIdRef = useRef<string | null | undefined>(
    props.selectedPointLightId,
  )
  const onSelectPointLightRef = useRef(props.onSelectPointLight)
  const helpersVisibleRef = useRef<boolean | undefined>(props.helpersVisible)
  const cameraHelpersRef = useRef<ViewportCameraHelpers | undefined>(
    props.cameraHelpers,
  )
  const lightGestureRef = useRef(props.lightGesture ?? null)
  const onLightingPatchRef = useRef(props.onLightingPatch)
  const pointLightGizmoDisabledRef = useRef(
    props.pointLightGizmoDisabled ?? false,
  )
  const documentRevisionRef = useRef(props.documentRevision ?? 0)
  const projectGenerationRef = useRef(props.projectGeneration ?? 0)
  const animationSampleRef = useRef<{
    clipId: string
    frame: number
    publishSequence?: number
    propertyOverlay?: SampledPropertyOverlay
  } | null>(
    props.animationSample === null || props.animationSample === undefined
      ? null
      : {
          clipId: props.animationSample.clipId,
          frame: props.animationSample.frame,
          publishSequence: props.animationSample.publishSequence,
          propertyOverlay: props.animationSample.propertyOverlay,
        },
  )
  const playbackDiagnosticsRef = useRef<PlaybackFrameRecorder | null>(
    props.playbackDiagnostics ?? null,
  )
  playbackDiagnosticsRef.current = props.playbackDiagnostics ?? null
  const diagSeq = (): number | null =>
    animationSampleRef.current?.publishSequence ?? null
  // Live renderer observation getter; set by the mount effect and cleared
  // on dispose so the host reports unavailable when headless/unmounted.
  const viewportStatsRef = useRef<(() => ViewportStatsObservation) | null>(
    null,
  )
  const ditheredLightingRef = useRef(props.ditheredLighting)
  const continuousLightingRef = useRef(props.continuousLighting ?? false)
  // vxdf.2/.3 session-only display preferences and topology mode. Resolved
  // on every render so runtime sync/render reads the committed host values.
  const resolvedViewportDisplay =
    props.viewportDisplay ?? LEGACY_EFFECTIVE_VIEWPORT_DISPLAY
  const viewportDisplayRef = useRef<EffectiveViewportDisplay>(
    resolvedViewportDisplay,
  )
  viewportDisplayRef.current = resolvedViewportDisplay
  const currentOverlayVisibility = (): ViewportOverlayVisibility =>
    resolveViewportOverlayVisibility(
      viewportDisplayRef.current,
      helpersVisibleRef.current,
    )
  const resolvedOverlayVisibility = resolveViewportOverlayVisibility(
    resolvedViewportDisplay,
    props.helpersVisible,
  )
  const modelEdgeModeRef = useRef<ModelEdgeMode>(
    props.modelEdgeMode ?? 'boundary',
  )
  modelEdgeModeRef.current = props.modelEdgeMode ?? 'boundary'
  // vxdf.7 rig overlay preferences and optional rig masks resolved on every
  // render so the runtime always reads the latest host values.
  const rigPreferencesRef = useRef<RigViewportPreferences>(
    props.rigPreferences ?? DEFAULT_RIG_VIEWPORT_PREFERENCES,
  )
  rigPreferencesRef.current =
    props.rigPreferences ?? DEFAULT_RIG_VIEWPORT_PREFERENCES
  const rigIkJointIdsRef = useRef<readonly string[]>(
    props.rigIkJointIds ?? [],
  )
  rigIkJointIdsRef.current = props.rigIkJointIds ?? []
  const rigHiddenJointIdsRef = useRef<readonly string[]>(
    props.rigHiddenJointIds ?? [],
  )
  rigHiddenJointIdsRef.current = props.rigHiddenJointIds ?? []
  const rigHiddenSegmentIdsRef = useRef<readonly string[]>(
    props.rigHiddenSegmentIds ?? [],
  )
  rigHiddenSegmentIdsRef.current = props.rigHiddenSegmentIds ?? []
  const rigVisibleJointIdsRef = useRef<readonly string[] | undefined>(
    props.rigVisibleJointIds,
  )
  rigVisibleJointIdsRef.current = props.rigVisibleJointIds
  const rigIsolatedJointIdRef = useRef<string | null>(
    props.rigIsolatedJointId ?? null,
  )
  rigIsolatedJointIdRef.current = props.rigIsolatedJointId ?? null
  const rigLockedJointIdsRef = useRef<readonly string[]>(
    props.rigLockedJointIds ?? [],
  )
  rigLockedJointIdsRef.current = props.rigLockedJointIds ?? []
  const rigLockedSegmentIdsRef = useRef<readonly string[]>(
    props.rigLockedSegmentIds ?? [],
  )
  rigLockedSegmentIdsRef.current = props.rigLockedSegmentIds ?? []
  const onSelectRigJointRef = useRef(props.onSelectRigJoint)
  useEffect(() => {
    onSelectRigJointRef.current = props.onSelectRigJoint
  }, [props.onSelectRigJoint])
  const onContextMenuTargetRef = useRef(props.onContextMenuTarget)
  useEffect(() => {
    onContextMenuTargetRef.current = props.onContextMenuTarget
  }, [props.onContextMenuTarget])
  const onDoubleActivatePartRef = useRef(props.onDoubleActivatePart)
  useEffect(() => {
    onDoubleActivatePartRef.current = props.onDoubleActivatePart
  }, [props.onDoubleActivatePart])
  const onTwoBoneDragPreviewRef = useRef(props.onTwoBoneDragPreview)
  useEffect(() => {
    onTwoBoneDragPreviewRef.current = props.onTwoBoneDragPreview
  }, [props.onTwoBoneDragPreview])
  const onTwoBoneDragCommitRef = useRef(props.onTwoBoneDragCommit)
  useEffect(() => {
    onTwoBoneDragCommitRef.current = props.onTwoBoneDragCommit
  }, [props.onTwoBoneDragCommit])
  const onTwoBoneDragCancelRef = useRef(props.onTwoBoneDragCancel)
  useEffect(() => {
    onTwoBoneDragCancelRef.current = props.onTwoBoneDragCancel
  }, [props.onTwoBoneDragCancel])
  const twoBoneDragContextRef = useRef(props.twoBoneDragContext ?? null)
  twoBoneDragContextRef.current = props.twoBoneDragContext ?? null
  // Retained across antialias renderer recreations so the user's camera
  // (including orthographic named-view state) survives a fresh GL context.
  const referenceRef = useRef<ReferenceHandle>(null)
  const cameraRigRef = useRef<ViewportCamera | null>(null)
  // Replay every AA-dependent scene effect on recovery, without changing the
  // saved presentation or replacing the camera rig.
  const [rendererGeneration, setRendererGeneration] = useState(0)
  const [restartNeeded, setRestartNeeded] = useState(false)
  const nextAutomaticRestart = useRef(0)
  const antialiasKey = `${resolveEditorAntialias(props.antialias)}:${rendererGeneration}`
  // Diagnostic counters (lowpoly-modler-5sr.5): mirror the document-sync
  // and pose-sync effect executions onto the host dataset so the desktop
  // DOM selection-flow fixture can count them in a real browser. They
  // only advance when the structural/pose effects run, never per frame.
  const documentSyncCountRef = useRef(0)
  const poseSyncCountRef = useRef(0)
  // Uniform-only lighting previews (P03), mirrored like the sync counters
  // above so the desktop DOM harness can prove previews stay off the
  // document-sync path.
  const lightingPreviewCountRef = useRef(0)
  // Last (document, pose, antialias) triple applied to DocumentScene,
  // whether by the structural sync or a pose-only applyPose. The pose effect
  // uses it to skip a duplicate applyPose when a document edit and a pose
  // change (or an antialias renderer recreation) land in the same commit,
  // while still reapplying when a modeling preview returns to the baseline
  // pose (cancel/no-op) whose override map matches the last structural sync.
  const structuralPoseRef = useRef<{
    document: ProjectDocument
    poseOverrides: PoseOverrideMap
    antialiasKey: string
    /** R04: clip@frame of the last typed-light sample applied ('rest' when none). */
    lightKey: string
  } | null>(null)
  // A7 modeling-drag preview: explicit baseline + named nodes + absolute pose
  // overrides. Only active while the baseline still identities `props.document`
  // so a stale sample (e.g. release already committed) falls back to the
  // committed document path instead of re-posing a mismatched baseline.
  const requestedTransformPreview = props.transformPosePreview ?? null
  const activeTransformPreview =
    requestedTransformPreview !== null &&
    requestedTransformPreview.baseline === props.document &&
    requestedTransformPreview.nodeIds.length > 0 &&
    requestedTransformPreview.poseOverrides.size ===
      requestedTransformPreview.nodeIds.length &&
    requestedTransformPreview.nodeIds.every((nodeId) =>
      requestedTransformPreview.poseOverrides.has(nodeId),
    )
      ? requestedTransformPreview
      : null
  const effectivePoseOverrides = useMemo(() => {
    const animationOverrides = props.poseOverrides ?? EMPTY_POSE_OVERRIDES
    if (activeTransformPreview === null) {
      return animationOverrides
    }
    return mergePoseOverrides(
      animationOverrides,
      activeTransformPreview.poseOverrides,
    )
  }, [props.poseOverrides, activeTransformPreview])

  // R04: typed-lamp sampling follows the SAME animation sample seam as
  // pose playback (clip + frame from the host workspace) — light lanes
  // (R02 registry) evaluate through DocumentScene's clip branch. 1.3.1:
  // forward the sampled overlay so `DocumentScene` can consume light,
  // project and VFX/fog lanes without proxy geometry; node/material lanes
  // arrive on the effective document from the host.
  const lightSample: DocumentSceneLightSample | undefined = useMemo(() => {
    const sample = props.animationSample ?? null
    if (sample === null) return undefined
    const clip =
      props.document.clips.find((candidate) => candidate.id === sample.clipId) ??
      null
    return clip === null
      ? undefined
      : {
          clip,
          frame: sample.frame,
          ...(sample.propertyOverlay === undefined
            ? {}
            : { propertyOverlay: sample.propertyOverlay }),
        }
  }, [
    props.animationSample?.clipId,
    props.animationSample?.frame,
    props.animationSample?.propertyOverlay,
    props.document,
  ])
  const lightSampleKey =
    lightSample?.clip !== undefined && lightSample.frame !== undefined
      ? `${lightSample.clip.id}@${lightSample.frame}${(lightSample.propertyOverlay?.values.length ?? 0) > 0 ? `@${props.animationSample?.publishSequence ?? ''}` : ''}`
      : 'rest'

  useEffect(() => {
    onSelectRef.current = props.onSelectPart
  }, [props.onSelectPart])

  useEffect(() => {
    onSelectSocketGroupRef.current = props.onSelectSocketGroup
  }, [props.onSelectSocketGroup])

  useEffect(() => {
    socketSelectionEnabledRef.current = props.socketSelectionEnabled ?? false
  }, [props.socketSelectionEnabled])

  useEffect(() => {
    selectedPartIdRef.current = props.selectedPartId
  }, [props.selectedPartId])

  useEffect(() => {
    selectedPartIdsRef.current = props.selectedPartIds
  }, [props.selectedPartIds])

  useEffect(() => {
    selectedGroupIdRef.current = props.selectedGroupId
  }, [props.selectedGroupId])

  interactionModeRef.current = props.interactionMode

  useEffect(() => {
    runtimeRef.current?.stopFlyMotion()
  }, [props.interactionMode])

  useEffect(() => {
    documentRef.current = props.document
  }, [props.document])

  useEffect(() => {
    hiddenPartIdsRef.current = props.hiddenPartIds
  }, [props.hiddenPartIds])

  useEffect(() => {
    lockedPartIdsRef.current = props.lockedPartIds
  }, [props.lockedPartIds])

  useEffect(() => {
    transformToolRef.current = props.transformTool
  }, [props.transformTool])

  useEffect(() => {
    animateToolRef.current = props.animateTool ?? null
  }, [props.animateTool])

  useEffect(() => {
    poseOverridesRef.current = effectivePoseOverrides
  }, [effectivePoseOverrides])

  useEffect(() => {
    runtimeRef.current?.setMotionReview(props.motionReview ?? null)
  }, [props.motionReview, antialiasKey])

  useEffect(() => {
    snapEnabledRef.current = props.snapEnabled
  }, [props.snapEnabled])

  useEffect(() => {
    snapSettingsRef.current = props.snapSettings
  }, [props.snapSettings])

  useEffect(() => {
    onTransformStartRef.current = props.onTransformStart
  }, [props.onTransformStart])

  useEffect(() => {
    onTransformPreviewRef.current = props.onTransformPreview
  }, [props.onTransformPreview])

  useEffect(() => {
    onTransformEndRef.current = props.onTransformEnd
  }, [props.onTransformEnd])

  useEffect(() => {
    onTransformMultiPreviewRef.current = props.onTransformMultiPreview
  }, [props.onTransformMultiPreview])

  useEffect(() => {
    onTransformCancelRef.current = props.onTransformCancel
  }, [props.onTransformCancel])

  useEffect(() => {
    onTransformBlockedRef.current = props.onTransformBlocked
  }, [props.onTransformBlocked])

  useEffect(() => {
    setPivotEnabledRef.current = props.setPivotEnabled ?? false
  }, [props.setPivotEnabled])

  useEffect(() => {
    onPivotStartRef.current = props.onPivotStart
  }, [props.onPivotStart])

  useEffect(() => {
    onPivotPreviewRef.current = props.onPivotPreview
  }, [props.onPivotPreview])

  useEffect(() => {
    onPivotEndRef.current = props.onPivotEnd
  }, [props.onPivotEnd])

  useEffect(() => {
    modeRef.current = props.mode
  }, [props.mode])

  useEffect(() => {
    selectedFaceIdRef.current = props.selectedFaceId
  }, [props.selectedFaceId])

  useEffect(() => {
    selectedFaceIdsRef.current = props.selectedFaceIds
  }, [props.selectedFaceIds])

  useEffect(() => {
    selectedCornerIdsRef.current = props.selectedCornerIds
  }, [props.selectedCornerIds])

  useEffect(() => {
    cutFacePreviewRef.current = props.cutFacePreview ?? null
    runtimeRef.current?.syncShapeScene()
  }, [props.cutFacePreview])

  useEffect(() => {
    bevelPreviewRef.current = props.bevelPreview ?? null
    runtimeRef.current?.syncShapeScene()
  }, [props.bevelPreview])

  useEffect(() => {
    highlightFaceRef.current = props.highlightFace ?? null
    runtimeRef.current?.syncShapeScene()
  }, [props.highlightFace])

  useEffect(() => {
    onHoverFaceRef.current = props.onHoverFace
  }, [props.onHoverFace])

  useEffect(() => {
    pointEditingRef.current = props.pointEditing
  }, [props.pointEditing])

  useEffect(() => {
    onPickShapeRef.current = props.onPickShape
  }, [props.onPickShape])

  useEffect(() => {
    onJoinFacesRef.current = props.onJoinFaces
  }, [props.onJoinFaces])

  useEffect(() => {
    onToggleCornerRef.current = props.onToggleCorner
  }, [props.onToggleCorner])

  useEffect(() => {
    onShapeDragStartRef.current = props.onShapeDragStart
  }, [props.onShapeDragStart])

  useEffect(() => {
    onCornerDragPreviewRef.current = props.onCornerDragPreview
  }, [props.onCornerDragPreview])

  useEffect(() => {
    onPullPreviewRef.current = props.onPullPreview
  }, [props.onPullPreview])

  useEffect(() => {
    onShapeDragEndRef.current = props.onShapeDragEnd
  }, [props.onShapeDragEnd])

  useEffect(() => {
    onShapeDragCancelRef.current = props.onShapeDragCancel
  }, [props.onShapeDragCancel])

  useEffect(() => {
    onPaintStartRef.current = props.onPaintStart
  }, [props.onPaintStart])

  useEffect(() => {
    onPaintSampleRef.current = props.onPaintSample
  }, [props.onPaintSample])

  useEffect(() => {
    onPaintEndRef.current = props.onPaintEnd
  }, [props.onPaintEnd])

  useEffect(() => {
    onPaintCancelRef.current = props.onPaintCancel
  }, [props.onPaintCancel])

  useEffect(() => {
    paintToolRef.current = props.paintTool
  }, [props.paintTool])

  useEffect(() => {
    onEyedropRef.current = props.onEyedrop
  }, [props.onEyedrop])

  useEffect(() => {
    onFillFaceRef.current = props.onFillFace
  }, [props.onFillFace])

  useEffect(() => {
    onBlockedPaintRef.current = props.onBlockedPaint
  }, [props.onBlockedPaint])

  useEffect(() => {
    onCameraViewChangeRef.current = props.onCameraViewChange
  }, [props.onCameraViewChange])

  useEffect(() => {
    onCameraChangeRef.current = props.onCameraChange
  }, [props.onCameraChange])

  useEffect(() => {
    onCameraSpeedChangeRef.current = props.onCameraSpeedChange
  }, [props.onCameraSpeedChange])

  useEffect(() => {
    onOrbitPivotPickRef.current = props.onOrbitPivotPick
  }, [props.onOrbitPivotPick])

  useEffect(() => {
    cameraNavigationEnabledRef.current = props.cameraNavigationEnabled ?? true
  }, [props.cameraNavigationEnabled])

  useEffect(() => {
    pointLightsRef.current = props.pointLights ?? []
  }, [props.pointLights])

  useEffect(() => {
    selectedPointLightIdRef.current = props.selectedPointLightId
  }, [props.selectedPointLightId])

  useEffect(() => {
    onSelectPointLightRef.current = props.onSelectPointLight
  }, [props.onSelectPointLight])

  useEffect(() => {
    helpersVisibleRef.current = props.helpersVisible
  }, [props.helpersVisible])

  useEffect(() => {
    cameraHelpersRef.current = props.cameraHelpers
  }, [props.cameraHelpers])

  useEffect(() => {
    lightGestureRef.current = props.lightGesture ?? null
  }, [props.lightGesture])

  useEffect(() => {
    onLightingPatchRef.current = props.onLightingPatch
  }, [props.onLightingPatch])

  useEffect(() => {
    pointLightGizmoDisabledRef.current = props.pointLightGizmoDisabled ?? false
  }, [props.pointLightGizmoDisabled])

  useEffect(() => {
    documentRevisionRef.current = props.documentRevision ?? 0
  }, [props.documentRevision])

  useEffect(() => {
    projectGenerationRef.current = props.projectGeneration ?? 0
  }, [props.projectGeneration])

  useEffect(() => {
    const sample = props.animationSample ?? null
    animationSampleRef.current =
      sample === null
        ? null
        : {
            clipId: sample.clipId,
            frame: sample.frame,
            publishSequence: sample.publishSequence,
            propertyOverlay: sample.propertyOverlay,
          }
  }, [
    props.animationSample?.clipId,
    props.animationSample?.frame,
    props.animationSample?.publishSequence,
    props.animationSample?.propertyOverlay,
  ])

  // F1: committed layout effect mark — publish-to-commit latency ends here.
  useLayoutEffect(() => {
    const seq = props.animationSample?.publishSequence
    if (seq !== undefined) playbackDiagnosticsRef.current?.mark('commit', seq)
  }, [props.animationSample?.publishSequence])

  useEffect(() => {
    ditheredLightingRef.current = props.ditheredLighting
    runtimeRef.current?.setDitheredLighting(props.ditheredLighting)
  }, [props.ditheredLighting])

  useEffect(() => {
    continuousLightingRef.current = props.continuousLighting ?? false
    runtimeRef.current?.setContinuousLighting(
      (props.continuousLighting ?? false) &&
        viewportDisplayRef.current.editorOverrides,
    )
  }, [props.continuousLighting, props.viewportDisplay])

  useEffect(() => {
    runtimeRef.current?.setVertexSnap(
      props.vertexSnap === true && viewportDisplayRef.current.editorOverrides,
    )
  }, [props.vertexSnap, props.viewportDisplay])

  useEffect(() => {
    runtimeRef.current?.setBackground(props.background)
  }, [props.background])

  useEffect(() => {
    runtimeRef.current?.setOutlines(props.outlines ?? false)
  }, [props.outlines])

  // lowpoly-modler-8kv headless gesture probe: read-only camera snapshot so
  // the desktop DOM flow can distinguish orbit, pan and zoom. Distinct from
  // the l5j.1 performance hook; never mutates the document or the camera.
  // FL8.5 extends it with read-only pivot/speed/snapshot/projection reads.
  useEffect(() => {
    const target = window as typeof window & {
      __lowpolyViewportCamera8kv?: {
        getCameraState: () => ViewportCameraState | null
        getOrbitPivot: () => ViewportCameraOrbitPivotInfo | null
        getMoveSpeed: () => number
        getRigSnapshot: () => ViewportCameraRigSnapshot | null
        projectWorld: (point: Vec3) => {
          x: number
          y: number
          z: number
          visible: boolean
        } | null
      }
    }
    target.__lowpolyViewportCamera8kv = {
      getCameraState: () => cameraRigRef.current?.getCameraState() ?? null,
      getOrbitPivot: () => cameraRigRef.current?.getOrbitPivot() ?? null,
      getMoveSpeed: () => cameraRigRef.current?.moveSpeed ?? 1,
      getRigSnapshot: () =>
        cameraRigRef.current?.captureRigSnapshot() ?? null,
      projectWorld: (point: Vec3) => {
        const rig = cameraRigRef.current
        if (rig === null) return null
        const projected = new THREE.Vector3(
          point.x,
          point.y,
          point.z,
        ).project(rig.camera)
        return {
          x: projected.x,
          y: projected.y,
          z: projected.z,
          visible:
            [projected.x, projected.y, projected.z].every(Number.isFinite) &&
            projected.z >= -1 &&
            projected.z <= 1,
        }
      },
    }
    return () => {
      delete target.__lowpolyViewportCamera8kv
    }
  }, [])

  useEffect(() => {
    const host = hostRef.current
    if (host === null) {
      return
    }

    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer(
        editorRendererCreationOptions(props.antialias),
      )
    } catch (error) {
      console.error('Could not create the viewport renderer', error)
      setRestartNeeded(true)
      return
    }
    setRestartNeeded(false)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    // The frame receipt aggregates every pass submitted by the live viewport
    // flush and resets explicitly once per rendered frame.
    renderer.info.autoReset = false
    renderer.outputColorSpace = THREE.SRGBColorSpace
    let currentBackground = props.background
    let currentClear = resolveClearColor(currentBackground)
    applyClearColor(renderer, currentBackground)
    renderer.domElement.setAttribute('aria-label', '3D viewport')
    renderer.domElement.style.touchAction = 'none'
    host.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    scene.add(new THREE.HemisphereLight(0xdfe9ff, 0x1a2029, 1.15))

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.8)
    keyLight.position.set(6, 10, 8)
    scene.add(keyLight)

    const fillLight = new THREE.DirectionalLight(0x9bb7ff, 0.5)
    fillLight.position.set(-8, 5, -6)
    scene.add(fillLight)

    const grid = new THREE.GridHelper(20, 20, 0x5d7fa3, 0x2f3945)
    grid.material.transparent = true
    grid.material.opacity = 0.85
    grid.visible = currentOverlayVisibility().grid
    scene.add(grid)

    const documentScene = new DocumentScene({
      ditheredLighting: ditheredLightingRef.current,
      // continuousLighting handled via setContinuousLighting below (initial
      // ref value applied right after construction).
      vertexSnap:
        props.vertexSnap === true &&
        viewportDisplayRef.current.editorOverrides,
      vertexSnapAspect: host.clientWidth / Math.max(host.clientHeight, 1),
      previewOverrides: props.previewOverrides,
      outlines: props.outlines ?? false,
    })
    documentScene.setContinuousLightingEnabled(
      continuousLightingRef.current &&
        viewportDisplayRef.current.editorOverrides,
    )
    documentScene.guidesRoot.visible = currentOverlayVisibility().helpers
    scene.add(documentScene.root)
    scene.add(documentScene.guidesRoot)
    scene.add(documentScene.outlineRoot)
    // R10 wiring: seeded-particle pass root (sibling of root; never
    // bounds/picking/export). Transparent, renders after opaque.
    scene.add(documentScene.particleRoot)
    // 3.29: ordered-fog sky background pass (sibling of document roots).
    // Invisible unless the committed/preview fog opts into 'sky'.
    documentScene.setOrderedFogBackgroundScene(scene)

    // vxdf.2 editor-only wireframe overlay + depth occluder. Sibling of the
    // DocumentScene roots: never part of document bounds, picking or export.
    const modelDisplay = new ModelDisplayController({
      meshMode: viewportDisplayRef.current.meshMode,
      edgeStyle: viewportDisplayRef.current.edge,
      modelEdgeMode: modelEdgeModeRef.current,
      width: host.clientWidth,
      height: host.clientHeight,
      pixelRatio: renderer.getPixelRatio(),
      // S4: overlay samples the scene's shared skin provider (one palette
      // per rig/sample across surface + edges), not the singleton.
      skinProvider: documentScene.skinEvaluationProvider,
    })
    // vxdf.3: transient editor-only surface ghosting; restored after each
    // frame so document/export materials are never changed between frames.
    const xrayOverride = new XrayMaterialOverride()
    scene.add(modelDisplay.root)

    // vxdf.7 dedicated editor-only rig overlay, a sibling of DocumentScene
    // alongside motion review. Owns its buffers; recreated on project
    // replacement and disposed on antialias recreation/unmount.
    let rigOverlay: RigOverlay | null = null
    let rigOverlayGeneration: number | null = null
    let rigHoveredId: string | null = null
    const createRigOverlay = (): RigOverlay => {
      const prefs = rigPreferencesRef.current
      return new RigOverlay({
        style: prefs.style,
        xray: prefs.boneXray,
        showJoints: prefs.showJoints,
        showLabels: prefs.showLabels,
        showAxes: prefs.showAxes,
        width: host.clientWidth,
        height: host.clientHeight,
        pixelRatio: renderer.getPixelRatio(),
      })
    }
    const disposeRigOverlay = (): void => {
      if (rigOverlay === null) {
        return
      }
      rigOverlay.dispose()
      scene.remove(rigOverlay.root)
      rigOverlay = null
      rigOverlayGeneration = null
    }
    rigOverlay = createRigOverlay()
    rigOverlayGeneration = projectGenerationRef.current
    scene.add(rigOverlay.root)

    const shapeGroup = new THREE.Group()
    shapeGroup.name = 'ShapeOverlay'
    scene.add(shapeGroup)
    const motionReviewGroup = new THREE.Group()
    motionReviewGroup.name = 'MotionReviewOverlay'
    motionReviewGroup.userData.nonPickable = true
    motionReviewGroup.visible = currentOverlayVisibility().motion
    scene.add(motionReviewGroup)
    const clearMotionReview = (): void => {
      for (const child of [...motionReviewGroup.children]) {
        motionReviewGroup.remove(child)
        const object = child as THREE.LineSegments | THREE.Line
        object.geometry.dispose()
        const materials = Array.isArray(object.material) ? object.material : [object.material]
        materials.forEach((material) => material.dispose())
      }
    }
    const setMotionReview = (review: ViewportProps['motionReview']): void => {
      clearMotionReview()
      motionReviewGroup.visible = currentOverlayVisibility().motion
      if (!review) {
        requestRender()
        return
      }
      const line = (points: readonly Vec3[], color: number, opacity: number, mode: 'pairs' | 'strip'): void => {
        if (points.length < 2) return
        const geometry = new THREE.BufferGeometry()
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(points.flatMap((p) => [p.x, p.y, p.z]), 3))
        const material = new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity, depthTest: true, depthWrite: false })
        motionReviewGroup.add(mode === 'pairs' ? new THREE.LineSegments(geometry, material) : new THREE.Line(geometry, material))
      }
      line(review.trail, 0x52d4ff, 0.95, 'strip')
      for (const pose of review.previous) line(pose.wireSegments, 0x63a5ff, 0.24, 'pairs')
      for (const pose of review.next) line(pose.wireSegments, 0xffa85b, 0.24, 'pairs')
      requestRender()
    }

    const shapeOverlay = document.createElement('div')
    shapeOverlay.className = 'shape-overlay'
    shapeOverlay.dataset.shapeOverlay = ''
    host.appendChild(shapeOverlay)
    const orbitPivotIndicator = document.createElement('div')
    orbitPivotIndicator.className = 'orbit-pivot-indicator'
    orbitPivotIndicator.dataset.orbitPivotIndicator = ''
    orbitPivotIndicator.setAttribute('aria-hidden', 'true')
    orbitPivotIndicator.style.display = 'none'
    host.appendChild(orbitPivotIndicator)
    host.dataset.hoveredPartId = ''
    host.dataset.hoveredFaceId = ''
    host.dataset.selectionOutlinePartIds = ''
    host.dataset.transformTargetPartIds = ''
    host.dataset.orbitPivot = ''
    host.dataset.orbitPivotWorld = ''
    host.dataset.orbitPivotPicked = 'false'
    host.dataset.orbitPivotPickMode = ''

    if (cameraRigRef.current === null) {
      cameraRigRef.current = new ViewportCamera()
    }
    const cameraRig = cameraRigRef.current
    cameraRig.setViewportSize(host.clientWidth, host.clientHeight)

    const notifyCameraView = (): void => {
      onCameraViewChangeRef.current?.(cameraRig.view)
    }
    const notifyCameraChanged = (): void => {
      onCameraChangeRef.current?.()
    }
    const notifyCameraSpeed = (): void => {
      onCameraSpeedChangeRef.current?.(cameraRig.moveSpeed)
    }

    // FL8.6 helper layer: saved-camera frusta, aim lines and DOM target
    // handles. Stored outside DocumentScene (separate scene child), shown and picked
    // only while cameraMode is on, and never part of clean shot capture.
    const cameraHelperGroup = new THREE.Group()
    cameraHelperGroup.name = 'CameraHelperLayer'
    scene.add(cameraHelperGroup)
    const cameraHelperOverlay = document.createElement('div')
    cameraHelperOverlay.className = 'camera-helper-overlay'
    cameraHelperOverlay.dataset.cameraHelperOverlay = ''
    host.appendChild(cameraHelperOverlay)
    host.dataset.cameraHelpers = 'none'
    host.dataset.cameraHelpersMode = 'false'
    host.dataset.cameraHelperCount = '0'
    host.dataset.cameraHelperSelected = ''
    host.dataset.cameraHelperOutput = ''
    host.dataset.cameraHelperDragging = ''
    let cameraHelperFrustums = new Map<
      string,
      {
        cameraId: string
        segments: readonly number[]
        aimLine: readonly number[]
        target: Vec3
      }
    >()
    const cameraHelperButtons = new Map<string, HTMLButtonElement>()
    let cameraHelperDrag: {
      cameraId: string
      pointerId: number
      startX: number
      startY: number
      originalTarget: Vec3
      target: Vec3
      baselineRevision: number
      baselineGeneration: number
      moved: boolean
      detach: () => void
    } | null = null
    let cameraHelperDragPreview: { cameraId: string; target: Vec3 } | null =
      null
    const cameraPathButtons = new Map<number, HTMLButtonElement>()
    let cameraPathDrag: {
      index: number
      pointerId: number
      startX: number
      startY: number
      original: Vec3
      point: Vec3
      moved: boolean
      detach: () => void
    } | null = null
    let cameraPathDragPreview: { index: number; point: Vec3 } | null = null
    host.dataset.cameraPath = 'none'
    host.dataset.cameraPathEditable = 'false'
    host.dataset.cameraPathDragging = ''
    host.dataset.cameraPathPointCount = '0'
    host.dataset.cameraPathActivePoint = ''
    host.dataset.cameraPathLoopClosed = 'false'

    const disposeCameraHelperGeometry = (): void => {
      for (const child of [...cameraHelperGroup.children]) {
        const line = child as THREE.LineSegments
        line.geometry.dispose()
        const material = line.material as THREE.Material
        material.dispose()
        cameraHelperGroup.remove(line)
      }
      cameraHelperFrustums = new Map()
    }

    const rebuildCameraHelperGeometry = (): void => {
      disposeCameraHelperGeometry()
      const helpers = cameraHelpersRef.current
      if (!currentOverlayVisibility().helpers || helpers === undefined) return
      const aspect = Math.max(host.clientWidth, 1) / Math.max(host.clientHeight, 1)
      for (const record of helpers.cameraMode ? helpers.cameras : []) {
        const preview =
          cameraHelperDragPreview?.cameraId === record.id
            ? cameraHelperDragPreview.target
            : null
        const effective: NamedCameraRecord =
          preview === null ? record : { ...record, target: preview }
        const frustum = buildCameraHelperFrustum(effective, aspect)
        if (frustum === null) continue
        cameraHelperFrustums.set(record.id, {
          cameraId: record.id,
          segments: frustum.segments,
          aimLine: frustum.aimLine,
          target: frustum.target,
        })
        const combined = [...frustum.segments, ...frustum.aimLine]
        const geometry = new THREE.BufferGeometry()
        geometry.setAttribute(
          'position',
          new THREE.Float32BufferAttribute(combined, 3),
        )
        const selected = helpers.selectedCameraId === record.id
        const output = helpers.outputCameraId === record.id
        const material = new THREE.LineBasicMaterial({
          color: selected ? 0xffc857 : output ? 0x7fe7ff : 0x9fb6d9,
          transparent: true,
          opacity: selected ? 0.95 : output ? 0.8 : 0.55,
          depthTest: false,
        })
        const lines = new THREE.LineSegments(geometry, material)
        lines.name = `CameraHelper:${record.id}`
        lines.renderOrder = 12
        lines.frustumCulled = false
        cameraHelperGroup.add(lines)
      }
      const path = helpers.path
      if (path !== undefined && path !== null && path.points.length >= 2) {
        try {
          const effectivePoints = path.points.map((point, index) =>
            cameraPathDragPreview?.index === index
              ? cameraPathDragPreview.point
              : point,
          )
          const preview = sampleCameraFlythroughPath(
            effectivePoints,
            path.closed,
            64,
          )
          const segments: number[] = []
          for (let index = 1; index < preview.path.length; index += 1) {
            const a = preview.path[index - 1]!
            const b = preview.path[index]!
            segments.push(a.x, a.y, a.z, b.x, b.y, b.z)
          }
          if (segments.length > 0) {
            const geometry = new THREE.BufferGeometry()
            geometry.setAttribute(
              'position',
              new THREE.Float32BufferAttribute(segments, 3),
            )
            const material = new THREE.LineBasicMaterial({
              color: 0xffc857,
              transparent: true,
              opacity: 0.9,
              depthTest: false,
            })
            const line = new THREE.LineSegments(geometry, material)
            line.name = 'CameraPathPreview'
            line.renderOrder = 11
            line.frustumCulled = false
            cameraHelperGroup.add(line)
          }
        } catch {
          // Invalid/repeated draft points simply skip the preview line.
        }
      }
    }

    const cancelCameraPathDrag = (): void => {
      const drag = cameraPathDrag
      if (drag === null) return
      drag.detach()
      cameraPathDrag = null
      cameraPathDragPreview = null
      host.dataset.cameraPathDragging = ''
      rebuildCameraHelperGeometry()
      updateCameraHelperOverlayNow()
      requestRender()
    }

    const beginCameraPathPointDrag = (
      index: number,
      event: PointerEvent,
      button: HTMLButtonElement,
    ): void => {
      const helpers = cameraHelpersRef.current
      const path = helpers?.path
      if (
        !currentOverlayVisibility().helpers ||
        helpers === undefined ||
        path === undefined ||
        path === null ||
        path.editable === false ||
        path.points[index] === undefined ||
        cameraPathDrag !== null
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      path.onSelectPoint?.(index)
      const original = { ...path.points[index] }
      const onMove = (moveEvent: PointerEvent): void => {
        const drag = cameraPathDrag
        if (drag === null || moveEvent.pointerId !== drag.pointerId) return
        const deltaX = moveEvent.clientX - drag.startX
        const deltaY = moveEvent.clientY - drag.startY
        if (Math.hypot(deltaX, deltaY) > 0.5) drag.moved = true
        const state = cameraRig.getCameraState()
        const quaternion = cameraRig.camera.quaternion
        const rightVec = new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion)
        const upVec = new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion)
        const projection = state.projection ?? 'perspective'
        const moved = translateCameraTargetDrag(
          drag.original,
          deltaX,
          deltaY,
          {
            cameraPosition: state.position,
            target: drag.original,
            right: { x: rightVec.x, y: rightVec.y, z: rightVec.z },
            up: { x: upVec.x, y: upVec.y, z: upVec.z },
            viewportHeight: Math.max(host.clientHeight, 1),
            projection,
            ...(projection === 'perspective'
              ? { fovDegrees: state.fovDegrees ?? 45 }
              : { orthoHeight: state.orthoHeight ?? 4 }),
          },
        )
        if (moved === null) return
        moveEvent.preventDefault()
        drag.point = moved
        cameraPathDragPreview = { index, point: moved }
        rebuildCameraHelperGeometry()
        updateCameraHelperOverlayNow()
        requestRender()
      }
      const finish = (commit: boolean, endEvent: PointerEvent): void => {
        const drag = cameraPathDrag
        if (drag === null || endEvent.pointerId !== drag.pointerId) return
        drag.detach()
        cameraPathDrag = null
        cameraPathDragPreview = null
        host.dataset.cameraPathDragging = ''
        rebuildCameraHelperGeometry()
        updateCameraHelperOverlayNow()
        requestRender()
        const point = drag.point
        const changed =
          Math.abs(point.x - drag.original.x)
            + Math.abs(point.y - drag.original.y)
            + Math.abs(point.z - drag.original.z) >
          1e-9
        if (commit && drag.moved && changed) {
          cameraHelpersRef.current?.path?.onMovePoint?.(drag.index, {
            ...point,
          })
        }
      }
      const onUp = (upEvent: PointerEvent): void => finish(true, upEvent)
      const onCancel = (cancelEvent: PointerEvent): void =>
        finish(false, cancelEvent)
      const onBlur = (): void => cancelCameraPathDrag()
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onBlur)
      const detach = (): void => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onBlur)
      }
      cameraPathDrag = {
        index,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        original,
        point: original,
        moved: false,
        detach,
      }
      cameraPathDragPreview = { index, point: original }
      host.dataset.cameraPathDragging = String(index)
      rebuildCameraHelperGeometry()
      updateCameraHelperOverlayNow()
      requestRender()
      void button
    }

    const cancelCameraHelperDrag = (): void => {
      const drag = cameraHelperDrag
      if (drag === null) return
      drag.detach()
      cameraHelperDrag = null
      cameraHelperDragPreview = null
      host.dataset.cameraHelperDragging = ''
      rebuildCameraHelperGeometry()
      updateCameraHelperOverlayNow()
      requestRender()
    }

    const beginCameraHelperDrag = (
      cameraId: string,
      event: PointerEvent,
      button: HTMLButtonElement,
    ): void => {
      const helpers = cameraHelpersRef.current
      const record = helpers?.cameras.find((camera) => camera.id === cameraId)
      if (
        !currentOverlayVisibility().helpers ||
        helpers === undefined ||
        helpers.cameraMode !== true ||
        record === undefined ||
        record.locked === true ||
        cameraHelperDrag !== null
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      helpers.onSelectCamera?.(cameraId)
      const originalTarget = { ...record.target }
      const onMove = (moveEvent: PointerEvent): void => {
        const drag = cameraHelperDrag
        if (drag === null || moveEvent.pointerId !== drag.pointerId) return
        const deltaX = moveEvent.clientX - drag.startX
        const deltaY = moveEvent.clientY - drag.startY
        if (Math.hypot(deltaX, deltaY) > 0.5) drag.moved = true
        const state = cameraRig.getCameraState()
        const quaternion = cameraRig.camera.quaternion
        const rightVec = new THREE.Vector3(1, 0, 0).applyQuaternion(quaternion)
        const upVec = new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion)
        const projection = state.projection ?? 'perspective'
        const moved = translateCameraTargetDrag(
          drag.originalTarget,
          deltaX,
          deltaY,
          {
            cameraPosition: state.position,
            target: state.target,
            right: { x: rightVec.x, y: rightVec.y, z: rightVec.z },
            up: { x: upVec.x, y: upVec.y, z: upVec.z },
            viewportHeight: Math.max(host.clientHeight, 1),
            projection,
            ...(projection === 'perspective'
              ? { fovDegrees: state.fovDegrees ?? 45 }
              : { orthoHeight: state.orthoHeight ?? 4 }),
          },
        )
        if (moved === null) return
        moveEvent.preventDefault()
        drag.target = moved
        cameraHelperDragPreview = { cameraId, target: moved }
        rebuildCameraHelperGeometry()
        updateCameraHelperOverlayNow()
        requestRender()
      }
      const finish = (commit: boolean, endEvent: PointerEvent): void => {
        const drag = cameraHelperDrag
        if (drag === null || endEvent.pointerId !== drag.pointerId) return
        drag.detach()
        cameraHelperDrag = null
        cameraHelperDragPreview = null
        host.dataset.cameraHelperDragging = ''
        rebuildCameraHelperGeometry()
        updateCameraHelperOverlayNow()
        requestRender()
        const target = drag.target
        const changed =
          Math.abs(target.x - drag.originalTarget.x) +
            Math.abs(target.y - drag.originalTarget.y) +
            Math.abs(target.z - drag.originalTarget.z) >
          1e-9
        if (commit && drag.moved && changed) {
          cameraHelpersRef.current?.onTargetDragEnd?.({
            cameraId: drag.cameraId,
            target: { ...target },
            baselineRevision: drag.baselineRevision,
            baselineGeneration: drag.baselineGeneration,
          })
        }
      }
      const onUp = (upEvent: PointerEvent): void => finish(true, upEvent)
      const onCancel = (cancelEvent: PointerEvent): void =>
        finish(false, cancelEvent)
      const onBlur = (): void => cancelCameraHelperDrag()
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('blur', onBlur)
      const detach = (): void => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('blur', onBlur)
      }
      cameraHelperDrag = {
        cameraId,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originalTarget,
        target: originalTarget,
        baselineRevision: documentRevisionRef.current,
        baselineGeneration: projectGenerationRef.current,
        moved: false,
        detach,
      }
      cameraHelperDragPreview = { cameraId, target: originalTarget }
      host.dataset.cameraHelperDragging = cameraId
      rebuildCameraHelperGeometry()
      updateCameraHelperOverlayNow()
      requestRender()
      void button
    }

    const rebuildCameraHelperButtons = (): void => {
      cameraHelperOverlay.textContent = ''
      cameraHelperButtons.clear()
      cameraPathButtons.clear()
      const helpers = cameraHelpersRef.current
      if (!currentOverlayVisibility().helpers || helpers === undefined) return
      for (const record of helpers.cameraMode ? helpers.cameras : []) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'camera-helper-target'
        button.dataset.cameraHelperHandle = record.id
        button.dataset.cameraHelperSelected =
          helpers.selectedCameraId === record.id ? 'true' : 'false'
        button.dataset.cameraHelperOutput =
          helpers.outputCameraId === record.id ? 'true' : 'false'
        button.dataset.cameraHelperLocked =
          record.locked === true ? 'true' : 'false'
        button.disabled = record.locked === true
        button.setAttribute(
          'aria-label',
          `Camera target ${record.name}${record.locked === true ? ' (locked)' : ''}`,
        )
        button.title =
          record.locked === true
            ? `${record.name} target locked · unlock to drag`
            : `${record.name} target · drag in camera mode to edit`
        button.addEventListener('pointerdown', (event) => {
          beginCameraHelperDrag(record.id, event, button)
        })
        cameraHelperOverlay.appendChild(button)
        cameraHelperButtons.set(record.id, button)
      }
      const path = helpers.path
      if (path !== undefined && path !== null && path.points.length >= 2) {
        path.points.forEach((_point, index) => {
          const button = document.createElement('button')
          button.type = 'button'
          button.className = 'camera-path-point'
          button.dataset.cameraPathPoint = String(index)
          button.dataset.cameraPathSelected =
            path.selectedIndex === index ? 'true' : 'false'
          button.disabled = path.editable === false
          button.setAttribute(
            'aria-label',
            `Flythrough control point ${index + 1}`,
          )
          button.title =
            path.editable === false
              ? `Path point ${index + 1}`
              : `Path point ${index + 1} · drag to edit`
          button.addEventListener('pointerdown', (event) => {
            beginCameraPathPointDrag(index, event, button)
          })
          cameraHelperOverlay.appendChild(button)
          cameraPathButtons.set(index, button)
        })
      }
    }

    const updateCameraHelperOverlayNow = (): void => {
      const helpers = cameraHelpersRef.current
      const visible =
        currentOverlayVisibility().helpers && helpers !== undefined
      const showCameras = visible && helpers.cameraMode && helpers.cameras.length > 0
      host.dataset.cameraHelpers = showCameras ? 'frustum' : 'none'
      host.dataset.cameraHelpersMode =
        helpers?.cameraMode === true ? 'true' : 'false'
      host.dataset.cameraHelperSelected = helpers?.selectedCameraId ?? ''
      host.dataset.cameraHelperOutput = helpers?.outputCameraId ?? ''
      const path = helpers?.path ?? null
      host.dataset.cameraPath =
        path !== null && path !== undefined && path.points.length >= 2
          ? 'visible'
          : 'none'
      host.dataset.cameraPathEditable =
        path !== null && path !== undefined && path.editable !== false
          ? 'true'
          : 'false'
      host.dataset.cameraPathActivePoint =
        path?.selectedIndex === null || path?.selectedIndex === undefined
          ? ''
          : String(path.selectedIndex)
      host.dataset.cameraPathLoopClosed =
        path?.closed === true ? 'true' : 'false'
      if (!visible || (!showCameras && (path?.points.length ?? 0) < 2)) {
        host.dataset.cameraHelperCount = '0'
        host.dataset.cameraPathPointCount = '0'
        cameraHelperOverlay.style.display = 'none'
        return
      }
      cameraHelperOverlay.style.display = ''
      let shown = 0
      const width = Math.max(host.clientWidth, 1)
      const height = Math.max(host.clientHeight, 1)
      for (const record of helpers.cameraMode ? helpers.cameras : []) {
        const button = cameraHelperButtons.get(record.id)
        if (button === undefined) continue
        const target =
          cameraHelperDragPreview?.cameraId === record.id
            ? cameraHelperDragPreview.target
            : record.target
        const projected = new THREE.Vector3(
          target.x,
          target.y,
          target.z,
        ).project(cameraRig.camera)
        if (
          ![projected.x, projected.y, projected.z].every(Number.isFinite) ||
          projected.z < -1 ||
          projected.z > 1
        ) {
          button.style.display = 'none'
          continue
        }
        button.style.display = ''
        button.style.left = `${((projected.x * 0.5 + 0.5) * width).toFixed(1)}px`
        button.style.top = `${((-projected.y * 0.5 + 0.5) * height).toFixed(1)}px`
        shown += 1
      }
      host.dataset.cameraHelperCount = String(shown)
      let pathShown = 0
      if (path !== undefined && path !== null && path.points.length >= 2) {
        for (const [index, button] of cameraPathButtons) {
          const point =
            cameraPathDragPreview?.index === index
              ? cameraPathDragPreview.point
              : path.points[index]
          if (point === undefined) continue
          const projected = new THREE.Vector3(
            point.x,
            point.y,
            point.z,
          ).project(cameraRig.camera)
          if (
            ![projected.x, projected.y, projected.z].every(Number.isFinite) ||
            projected.z < -1 ||
            projected.z > 1
          ) {
            button.style.display = 'none'
            continue
          }
          button.style.display = ''
          button.style.left = `${((projected.x * 0.5 + 0.5) * width).toFixed(1)}px`
          button.style.top = `${((-projected.y * 0.5 + 0.5) * height).toFixed(1)}px`
          pathShown += 1
        }
      }
      host.dataset.cameraPathPointCount = String(pathShown)
    }

    const pickCameraHelperAt = (
      clientX: number,
      clientY: number,
    ): string | null => {
      if (
        cameraHelpersRef.current?.cameraMode !== true ||
        !currentOverlayVisibility().helpers
      ) {
        return null
      }
      const rect = renderer.domElement.getBoundingClientRect()
      const localX = clientX - rect.left
      const localY = clientY - rect.top
      if (
        localX < 0 ||
        localY < 0 ||
        localX > rect.width ||
        localY > rect.height
      ) {
        return null
      }
      const camera = cameraRig.camera
      camera.updateMatrixWorld(true)
      let bestId: string | null = null
      let bestDistance = 10
      const projectedPoint = new THREE.Vector3()
      const toScreen = (
        x: number,
        y: number,
        z: number,
      ): { x: number; y: number } | null => {
        projectedPoint.set(x, y, z).project(camera)
        if (
          ![projectedPoint.x, projectedPoint.y, projectedPoint.z].every(
            Number.isFinite,
          ) ||
          projectedPoint.z < -1 ||
          projectedPoint.z > 1
        ) {
          return null
        }
        return {
          x: (projectedPoint.x * 0.5 + 0.5) * rect.width,
          y: (-projectedPoint.y * 0.5 + 0.5) * rect.height,
        }
      }
      for (const descriptor of cameraHelperFrustums.values()) {
        const lines = [descriptor.segments, descriptor.aimLine]
        for (const line of lines) {
          for (let index = 0; index + 5 < line.length; index += 6) {
            const a = toScreen(
              line[index]!,
              line[index + 1]!,
              line[index + 2]!,
            )
            const b = toScreen(
              line[index + 3]!,
              line[index + 4]!,
              line[index + 5]!,
            )
            if (a === null || b === null) continue
            const dx = b.x - a.x
            const dy = b.y - a.y
            const lengthSq = dx * dx + dy * dy
            const t =
              lengthSq <= 1e-9
                ? 0
                : Math.max(
                    0,
                    Math.min(
                      1,
                      ((localX - a.x) * dx + (localY - a.y) * dy) / lengthSq,
                    ),
                  )
            const distance = Math.hypot(
              localX - (a.x + t * dx),
              localY - (a.y + t * dy),
            )
            if (distance < bestDistance) {
              bestDistance = distance
              bestId = descriptor.cameraId
            }
          }
        }
      }
      return bestId
    }

    const syncCameraHelpers = (): void => {
      if (
        cameraHelperDrag !== null &&
        cameraHelpersRef.current?.cameraMode !== true
      ) {
        cancelCameraHelperDrag()
      }
      const path = cameraHelpersRef.current?.path
      if (
        cameraPathDrag !== null &&
        (path === undefined || path === null || path.editable === false)
      ) {
        cancelCameraPathDrag()
      }
      rebuildCameraHelperGeometry()
      rebuildCameraHelperButtons()
      updateCameraHelperOverlayNow()
      requestRender()
    }
    const disposeCameraHelpers = (): void => {
      const drag = cameraHelperDrag
      if (drag !== null) {
        drag.detach()
        cameraHelperDrag = null
      }
      cameraHelperDragPreview = null
      const pathDrag = cameraPathDrag
      if (pathDrag !== null) {
        pathDrag.detach()
        cameraPathDrag = null
      }
      cameraPathDragPreview = null
      disposeCameraHelperGeometry()
      cameraHelperButtons.clear()
      cameraPathButtons.clear()
      cameraHelperOverlay.textContent = ''
      if (cameraHelperOverlay.parentNode === host) {
        host.removeChild(cameraHelperOverlay)
      }
      scene.remove(cameraHelperGroup)
    }

    let pivotPickArmed = false
    const setPivotPickArmed = (armed: boolean): void => {
      pivotPickArmed = armed
      host.dataset.orbitPivotPickMode = armed ? 'armed' : ''
      renderer.domElement.style.cursor = armed ? 'crosshair' : ''
    }
    const updateOrbitPivotIndicatorNow = (): void => {
      const info = cameraRig.getOrbitPivot()
      if (!info.picked || !currentOverlayVisibility().helpers) {
        orbitPivotIndicator.style.display = 'none'
        host.dataset.orbitPivot = ''
        host.dataset.orbitPivotWorld = ''
        host.dataset.orbitPivotPicked = 'false'
        return
      }
      host.dataset.orbitPivotWorld = `${info.point.x},${info.point.y},${info.point.z}`
      host.dataset.orbitPivotPicked = 'true'
      const world = new THREE.Vector3(
        info.point.x,
        info.point.y,
        info.point.z,
      )
      const projected = world.clone().project(cameraRig.camera)
      if (
        ![projected.x, projected.y, projected.z].every(Number.isFinite) ||
        projected.z < -1 ||
        projected.z > 1
      ) {
        orbitPivotIndicator.style.display = 'none'
        host.dataset.orbitPivot = ''
        return
      }
      const x = (projected.x * 0.5 + 0.5) * host.clientWidth
      const y = (-projected.y * 0.5 + 0.5) * host.clientHeight
      orbitPivotIndicator.style.display = 'block'
      orbitPivotIndicator.style.left = `${x.toFixed(1)}px`
      orbitPivotIndicator.style.top = `${y.toFixed(1)}px`
      host.dataset.orbitPivot = `${x.toFixed(1)},${y.toFixed(1)}`
    }

    const overlayStats = {
      frameCount: 0,
      scheduledFrames: 0,
      cornerVisibilityEvaluations: 0,
      cornerVisibilityCacheHits: 0,
      cornerVisibilityRays: 0,
      cornerVisibilityIntersections: 0,
      pivotComputations: 0,
      pivotCacheHits: 0,
      pivotWrites: 0,
      hoverPointersProcessed: 0,
      hoverPointersDropped: 0,
      shapeSceneRebuilds: 0,
      overlayLayouts: 0,
    }
    let paintTrace: PaintTraceEntry[] = []
    let paintTraceSeq = 0
    const resetOverlayStats = (): void => {
      for (const key of Object.keys(overlayStats) as Array<
        keyof typeof overlayStats
      >) {
        overlayStats[key] = 0
      }
    }

    let flushFrame: (flags: ReadonlySet<ViewportOverlayFlag>) => void = () =>
      {}
    const frameClock = {
      request(callback: () => void): number {
        overlayStats.scheduledFrames += 1
        return window.requestAnimationFrame(() => callback())
      },
      cancel(handle: number): void {
        window.cancelAnimationFrame(handle)
      },
    }
    let disposed = false
    const scheduler = new CoalescedFrameScheduler<ViewportOverlayFlag>(
      frameClock,
      (flags) => {
        flushFrame(flags)
      },
    )
    const requestRender = (): void => {
      playbackDiagnosticsRef.current?.mark('request', diagSeq())
      scheduler.invalidate('render')
    }
    const invalidateCamera = (): void => {
      updateOrbitPivotIndicatorNow()
      updateCameraHelperOverlayNow()
      scheduler.invalidate('render', 'pivot', 'overlay')
    }
    const invalidatePivot = (): void => {
      scheduler.invalidate('pivot')
    }
    let occluderVersion = 0
    const invalidateOccluders = (): void => {
      occluderVersion += 1
      scheduler.invalidate('shapeScene', 'overlay')
    }
    const occlusionCache = new CornerOcclusionCache()
    const hoverQueue = new HoverPointerQueue()

    // Live frame receipt state (lowpoly-modler-4m0.12): immutable snapshots
    // captured only after a completed renderer.render; query reads never
    // force redraws or consult test globals.
    let completedFrameCount = 0
    let lastFrameReceipt: ViewportFrameReceipt | null = null
    let playbackFrames: PlaybackFrameSample[] = []
    let lastPlaybackKey = ''
    // Includes antialiasKey (renderer generation) so renderer recreation
    // is a continuity discontinuity for diagnostics (F1 B4).
    const currentPlaybackKey = () => `${playbackContinuityKey({
      clipId: animationSampleRef.current?.clipId,
      revision: documentRevisionRef.current,
      generation: projectGenerationRef.current,
      epoch: playbackEpochRef.current,
      width: host.clientWidth,
      height: host.clientHeight,
      bufferWidth: renderer.domElement.width,
      bufferHeight: renderer.domElement.height,
      meshMode: viewportDisplayRef.current.meshMode,
      xray: viewportDisplayRef.current.xray,
      rig: viewportDisplayRef.current.bones && viewportDisplayRef.current.overlays.rig,
    })}|${antialiasKey}`
    let webglContextLost = false
    let webglContextRestoredCount = 0
    const glContext = renderer.getContext()
    const isWebglContextLost = (): boolean =>
      webglContextLost
      || (typeof glContext.isContextLost === 'function'
        && glContext.isContextLost())
    let recoveryTimer: number | null = null
    const cancelRecovery = (): void => {
      if (recoveryTimer !== null) window.clearTimeout(recoveryTimer)
      recoveryTimer = null
    }
    // A lost context may never emit a restore event. Give the browser time
    // to recover, but don't repeatedly create contexts under GPU pressure.
    const scheduleRecovery = (): void => {
      if (disposed || recoveryTimer !== null || document.hidden) return
      recoveryTimer = window.setTimeout(() => {
        recoveryTimer = null
        if (disposed || document.hidden || !isWebglContextLost()) return
        const now = performance.now()
        if (now < nextAutomaticRestart.current) {
          setRestartNeeded(true)
          return
        }
        nextAutomaticRestart.current = now + AUTOMATIC_RESTART_COOLDOWN_MS
        setRendererGeneration((generation) => generation + 1)
      }, CONTEXT_RESTORE_GRACE_MS)
    }
    const onWebglContextLost = (event: Event): void => {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault()
      }
      webglContextLost = true
      scheduleRecovery()
      playbackFrames = []
      lastPlaybackKey = ''
      playbackDiagnosticsRef.current?.reset('context-lost')
    }
    const onWebglContextRestored = (): void => {
      cancelRecovery()
      setRestartNeeded(false)
      webglContextLost = false
      playbackFrames = []
      lastPlaybackKey = ''
      playbackDiagnosticsRef.current?.reset('context-restored')
      webglContextRestoredCount += 1
      // Three recreates its GL background state on native restoration.
      applyClearColor(renderer, currentBackground)
      resize()
      // A restored context needs a fresh frame to publish real counts.
      scheduler.invalidate('render', 'pivot', 'overlay', 'shapeScene')
    }
    renderer.domElement.addEventListener(
      'webglcontextlost',
      onWebglContextLost,
    )
    renderer.domElement.addEventListener(
      'webglcontextrestored',
      onWebglContextRestored,
    )
    viewportStatsRef.current = (): ViewportStatsObservation => ({
      rendererAvailable: true,
      receipt: lastFrameReceipt,
      contextLost: isWebglContextLost(),
      contextRestoredCount: webglContextRestoredCount,
      playbackActive: playbackActiveRef.current,
      // A query can arrive after resume or resize but before the first new draw.
      playbackFrames: lastPlaybackKey === currentPlaybackKey() ? playbackFrames : [],
      playbackDiagnostics: playbackDiagnosticsRef.current?.snapshot() ?? null,
    })

    // l5j.1 evidence hook: WebGL counts/camera pose for the headless
    // viewport-performance flow. Readers are read-only; the F1
    // setPlaybackDiagnosticsEnabled setter exists only for the disposable
    // runner's on/off overhead measurement. Harmless when unused.
    const debugTarget = window as typeof window & {
      __lowpolyL5j1ViewportDebug?: {
        rendererInfo: () => {
          calls: number
          triangles: number
          lines: number
          points: number
        }
        camera: () => ViewportCameraState | null
        overlayStats: () => typeof overlayStats
        resetOverlayStats: () => void
        paintTrace: () => PaintTraceEntry[]
        resetPaintTrace: () => void
        renderBatching: () => ReturnType<DocumentScene['renderBatchingReport']>
        raycastBounds: () => ReturnType<DocumentScene['raycastBoundsReport']>
        playbackDiagnostics: () => ReturnType<PlaybackFrameRecorder['snapshot']>
        setPlaybackDiagnosticsEnabled: (enabled: boolean) => void
      }
    }
    const debugHook = {
      rendererInfo: () => ({
        calls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        lines: renderer.info.render.lines,
        points: renderer.info.render.points,
      }),
      camera: () => cameraRig.getCameraState(),
      overlayStats: () => ({ ...overlayStats }),
      resetOverlayStats,
      paintTrace: () => paintTrace.map((entry) => ({ ...entry })),
      resetPaintTrace: () => {
        paintTrace = []
        paintTraceSeq = 0
      },
      renderBatching: () => documentScene.renderBatchingReport(),
      raycastBounds: () => documentScene.raycastBoundsReport(),
      playbackDiagnostics: () => {
        const recorder = playbackDiagnosticsRef.current
        return recorder !== null
          ? recorder.snapshot()
          : new PlaybackFrameRecorder().snapshot()
      },
      // Disposable-runner only: measure the true off-path snapshot.
      setPlaybackDiagnosticsEnabled: (enabled: boolean) => {
        playbackDiagnosticsRef.current?.setEnabled(enabled)
      },
    }
    debugTarget.__lowpolyL5j1ViewportDebug = debugHook

    // O1 (lowpoly-modler-ncvw.5): selection/contact outlines reconcile
    // membership structurally and refresh poses in place per tick. The
    // reconcilers own helper identity, disposal (exactly once, owned
    // resources only) and masked-stale reveal; this closure only resolves
    // current Three objects and group bounds from DocumentScene.
    const selectionReconciler = new SelectionOutlineReconciler(scene, {
      color: 0xffc857,
      renderOrder: 10,
    })
    const contactReconciler = new ContactOutlineReconciler(scene, {
      color: 0xff4d4d,
      renderOrder: 11,
    })

    const resolvePartObject: ResolvePartObject = (partId) =>
      documentScene.getPartObject(partId)?.object

    const computeSelectionGroupBox = (
      groupId: string | null,
      box: THREE.Box3,
    ) => {
      if (groupId === null) return null
      box.makeEmpty()
      const partIds: string[] = []
      const objects: THREE.Object3D[] = []
      for (const partId of collectGroupPartIds(documentRef.current, groupId)) {
        const partObject = documentScene.getPartObject(partId)
        if (partObject === undefined) continue
        partObject.object.updateMatrixWorld(true)
        box.expandByObject(partObject.object)
        partIds.push(partId)
        objects.push(partObject.object)
      }
      return partIds.length > 0 ? { partIds, objects } : null
    }

    const selectionInput = (
      partIds: readonly string[],
      primaryPartId: string | null,
      groupId: string | null,
    ) => {
      return {
        partIds,
        primaryPartId,
        groupId,
        resolve: resolvePartObject,
        computeGroupBox: ((box: THREE.Box3) =>
          computeSelectionGroupBox(groupId, box)) as ComputeGroupBox,
        visible: currentOverlayVisibility().selection,
      }
    }

    const clearSelection = (): void => {
      host.dataset.selectionOutlinePartIds = ''
      selectionReconciler.clear()
    }

    const setSelection = (
      partIds: readonly string[],
      primaryPartId: string | null,
      groupId: string | null,
    ): void => {
      const outlined = selectionReconciler.reconcile(
        selectionInput(partIds, primaryPartId, groupId),
      )
      host.dataset.selectionOutlinePartIds = outlined.join(',')
    }

    // Pose-only path: zero helper churn while membership/identity hold;
    // the reconciler falls back to reconcile on any drift.
    const refreshSelectionPose = (
      partIds: readonly string[],
      primaryPartId: string | null,
      groupId: string | null,
    ): void => {
      const result = selectionReconciler.refresh(
        selectionInput(partIds, primaryPartId, groupId),
      )
      host.dataset.selectionOutlinePartIds = result.partIds.join(',')
    }

    const clearIntersectionHighlight = (): void => {
      contactReconciler.clear()
    }

    const setIntersectionHighlight = (
      partIds: readonly [string, string] | null,
    ): void => {
      contactReconciler.reconcile(
        partIds,
        resolvePartObject,
        currentOverlayVisibility().selection,
      )
    }

    const refreshIntersectionHighlightPose = (
      partIds: readonly [string, string] | null,
    ): void => {
      contactReconciler.refresh(
        partIds,
        resolvePartObject,
        currentOverlayVisibility().selection,
      )
    }

    const transformProxy = new THREE.Object3D()
    transformProxy.name = 'TransformProxy'
    scene.add(transformProxy)

    const transformControls = new TransformControls(
      cameraRig.camera,
      renderer.domElement,
    )
    transformControls.setSize(0.85)
    const transformHelper = transformControls.getHelper()
    scene.add(transformHelper)
    transformControls.detach()

    // Point-light gizmo (L04): a second, dedicated TransformControls on
    // a viewport-only proxy. While a point is selected (separately from
    // part selection) and helpers are on, the model gizmo detaches and
    // this one owns translation; the range sphere is non-pickable and
    // the whole overlay sits outside DocumentScene.root.
    const pointOverlay = new PointLightGizmoOverlay()
    scene.add(pointOverlay.group)
    const pointControls = new TransformControls(
      cameraRig.camera,
      renderer.domElement,
    )
    pointControls.setMode('translate')
    pointControls.setSpace('world')
    pointControls.setSize(0.85)
    const pointHelper = pointControls.getHelper()
    scene.add(pointHelper)
    pointControls.detach()

    const pointDrag = new PointLightGizmoDragController({
      getLights: () => pointLightsRef.current,
      getLightGesture: () => lightGestureRef.current,
      onPatch: (patch) => onLightingPatchRef.current?.(patch),
      isDisabled: () => pointLightGizmoDisabledRef.current,
    })
    let internalSelectedPointLightId: string | null = null
    let pointDragCancelled = false
    let detachPointCancelListeners: (() => void) | null = null

    const effectiveSelectedPointLightId = (): string | null =>
      selectedPointLightIdRef.current !== undefined
        ? selectedPointLightIdRef.current
        : internalSelectedPointLightId

    const pointGizmoEnabledNow = (): boolean =>
      isPointLightGizmoEnabled({
        lights: pointLightsRef.current,
        selectedId: effectiveSelectedPointLightId(),
        helpersVisible: currentOverlayVisibility().helpers,
        mode: modeRef.current,
        disabled: pointLightGizmoDisabledRef.current,
      })

    const cancelActivePointDrag = (): void => {
      if (!pointDrag.isDragging && !pointControls.dragging) {
        return
      }
      pointDragCancelled = true
      pointDrag.cancel()
      const selectedId = resolveSelectedPointLightId(
        pointLightsRef.current,
        effectiveSelectedPointLightId(),
      )
      const committed =
        selectedId === null
          ? undefined
          : pointLightsRef.current.find((light) => light.id === selectedId)
      if (committed !== undefined) {
        setProxyWorldPosition(pointOverlay.proxy, committed.position)
      }
      pointControls.reset()
      pointControls.pointerUp(null)
      detachPointCancelListeners?.()
      detachPointCancelListeners = null
      host.dataset.pointLightDragging = ''
      requestRender()
    }

    // R04: evaluated typed-spot cones for the editor-only gizmo overlay,
    // straight from the DocumentScene-consumed rig (parented poses included).
    const typedSpotCones = () => {
      const rig = documentScene.evaluatedLightRig()
      if (rig === null) return []
      const cones: {
        id: string
        apex: { x: number; y: number; z: number }
        direction: { x: number; y: number; z: number }
        outerAngleDegrees: number
        innerAngleDegrees: number
        range: number
      }[] = []
      for (const entry of rig.lights) {
        const cone = lampConePreview(entry)
        if (cone !== null) {
          cones.push({
            id: entry.id,
            apex: cone.apex,
            direction: cone.direction,
            outerAngleDegrees: cone.outerAngleDegrees,
            innerAngleDegrees: cone.innerAngleDegrees,
            range: cone.range,
          })
        }
      }
      return cones
    }

    const syncPointLightGizmo = (): void => {
      const lights = pointLightsRef.current
      if (!pointGizmoEnabledNow()) {
        if (pointControls.dragging || pointDrag.isDragging) {
          cancelActivePointDrag()
        }
        // Markers stay visible/pickable for (re)selection in object mode
        // with helpers on; only the handles + range sphere need a point.
        const markersVisible =
          currentOverlayVisibility().helpers &&
          modeRef.current === 'object' &&
          !pointLightGizmoDisabledRef.current
        pointOverlay.sync({
          lights,
          selectedId: null,
          helpersVisible: markersVisible,
          typedSpots: typedSpotCones(),
        })
        pointControls.detach()
        host.dataset.selectedPointLightId = ''
        host.dataset.pointLightGizmo = 'false'
        host.dataset.pointLightDragging = ''
        requestRender()
        return
      }
      const selectedId = resolveSelectedPointLightId(
        lights,
        effectiveSelectedPointLightId(),
      )!
      if (pointDrag.isDragging && pointDrag.activeId !== selectedId) {
        cancelActivePointDrag()
      }
      const dragging = pointControls.dragging
      pointOverlay.sync({
        lights,
        selectedId,
        helpersVisible: true,
        previewPosition: dragging
          ? proxyWorldPosition(pointOverlay.proxy)
          : null,
        moveProxy: !dragging,
        typedSpots: typedSpotCones(),
      })
      host.dataset.selectedPointLightId = selectedId
      host.dataset.pointLightGizmo = 'true'
      if (!dragging) {
        pointControls.setMode('translate')
        pointControls.setSpace('world')
        const steps = gestureSnapSteps(
          snapEnabledRef.current,
          snapSettingsRef.current,
        )
        pointControls.setTranslationSnap(steps.translation)
        pointControls.attach(pointOverlay.proxy)
      }
      requestRender()
    }

    const syncPointLightPreview = (
      presentation: ProjectPresentation | undefined,
    ): void => {
      const previewLights = presentation?.pointLights
      if (previewLights === undefined || !pointGizmoEnabledNow()) {
        return
      }
      const selectedId = resolveSelectedPointLightId(
        previewLights,
        effectiveSelectedPointLightId(),
      )
      const selected = previewLights.find((light) => light.id === selectedId)
      pointOverlay.sync({
        lights: previewLights,
        selectedId,
        helpersVisible: true,
        previewPosition: selected?.position ?? null,
        moveProxy: false,
        typedSpots: typedSpotCones(),
      })
    }

    const selectPointLight = (pointLightId: string | null): void => {
      if (selectedPointLightIdRef.current === undefined) {
        internalSelectedPointLightId = pointLightId
      }
      onSelectPointLightRef.current?.(pointLightId)
      syncPointLightGizmo()
    }

    const onPointObjectChange = (): void => {
      if (!pointControls.dragging || !pointDrag.isDragging) {
        return
      }
      const activeId = pointDrag.activeId
      if (activeId === null) return
      const position = proxyWorldPosition(pointOverlay.proxy)
      if (!pointDrag.sample(activeId, position)) {
        cancelActivePointDrag()
        return
      }
      pointOverlay.sync({
        lights: pointLightsRef.current,
        selectedId: activeId,
        helpersVisible: true,
        previewPosition: position,
        moveProxy: false,
      })
      requestRender()
    }

    const onPointDraggingChanged = (event: { value: unknown }): void => {
      if (Boolean(event.value)) {
        // X4/MOD-2: capture+apply the snap step at drag start (was only set
        // at attach, so a settings edit between attach and drag start went
        // stale). Mid-drag syncs stay frozen via the !dragging guard.
        pointControls.setTranslationSnap(
          captureGestureSnapSteps(
            snapEnabledRef.current,
            snapSettingsRef.current,
          ).translation,
        )
        clearShapeHover()
        // Freeze model actions: the point drag owns the canvas now.
        transformControls.detach()
        const selectedId = resolveSelectedPointLightId(
          pointLightsRef.current,
          effectiveSelectedPointLightId(),
        )
        if (selectedId === null || !pointDrag.begin(selectedId)) {
          pointDragCancelled = true
          pointControls.reset()
          pointControls.pointerUp(null)
          requestRender()
          return
        }
        pointDragCancelled = false
        host.dataset.pointLightDragging = 'true'
        detachPointCancelListeners?.()
        detachPointCancelListeners = attachPointLightGizmoCancelListeners(
          window as unknown as PointLightGizmoCancelTarget,
          () => cancelActivePointDrag(),
        )
      } else {
        detachPointCancelListeners?.()
        detachPointCancelListeners = null
        host.dataset.pointLightDragging = ''
        if (pointDragCancelled) {
          pointDragCancelled = false
          syncPointLightGizmo()
        } else {
          pointDrag.commit()
          syncPointLightGizmo()
        }
      }
      requestRender()
    }

    pointControls.addEventListener('objectChange', onPointObjectChange)
    pointControls.addEventListener(
      'dragging-changed',
      onPointDraggingChanged,
    )

    // Shared Move state. Membership lives in App's selection; this only
    // freezes the gesture-start baseline (ordered ids, combined-bounds
    // centre, per-part parent/world matrices) while the gizmo is dragged.
    let multiMoveAttached = false
    let multiMovePartIds: string[] = []
    let multiMoveBaseline: MultiPartMoveBaseline | null = null
    let multiMoveStartCenter: THREE.Vector3 | null = null
    let multiMoveStartMatrix: THREE.Matrix4 | null = null
    let multiMoveTool: TransformTool = 'move'
    // X4: snap steps frozen at drag start; syncs during the gesture reuse
    // them so a mid-drag field edit cannot alter the in-flight gesture.
    let frozenTransformSnap: GestureSnapSteps | null = null
    // Outcome of the most recent pointer sample: only a release whose last
    // sample planned successfully may commit; a rejected sample cancels.
    let multiMovePreviewState: 'none' | 'valid' | 'rejected' = 'none'
    let multiMoveCancelled = false
    let multiMoveBlocked = false
    let multiCancelListenersActive = false
    let singleMoveCancelled = false
    let singleCancelListenersActive = false

    const clearMultiMoveGesture = (): void => {
      multiMoveBaseline = null
      multiMoveStartCenter = null
      multiMoveStartMatrix = null
      multiMovePreviewState = 'none'
      multiMoveCancelled = false
      multiMoveBlocked = false
    }

    const detachMultiMove = (): void => {
      multiMoveAttached = false
      multiMovePartIds = []
      clearMultiMoveGesture()
      host.dataset.transformTargetPartIds = ''
    }

    const removeMultiCancelListeners = (): void => {
      if (!multiCancelListenersActive) {
        return
      }
      multiCancelListenersActive = false
      window.removeEventListener('keydown', onMultiMoveEscape)
      window.removeEventListener('pointercancel', onMultiMovePointerCancel)
    }

    /**
     * Escape or pointer cancellation abandons the shared move: the proxy
     * resets to the gesture centre (its objectChange is ignored via the
     * cancelled flag), App cancels the session preview, and ending the
     * controls drag suppresses the normal commit.
     */
    const cancelActiveMultiMove = (): void => {
      if (
        multiMoveCancelled ||
        (multiMoveBaseline === null && !multiMoveBlocked)
      ) {
        return
      }
      multiMoveCancelled = true
      transformControls.reset()
      if (multiMoveBaseline !== null) {
        onTransformCancelRef.current?.()
      }
      transformControls.pointerUp(null)
      requestRender()
    }

    const onMultiMoveEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return
      }
      event.preventDefault()
      cancelActiveMultiMove()
    }

    const onMultiMovePointerCancel = (): void => {
      cancelActiveMultiMove()
    }

    const addMultiCancelListeners = (): void => {
      if (multiCancelListenersActive) {
        return
      }
      multiCancelListenersActive = true
      window.addEventListener('keydown', onMultiMoveEscape)
      window.addEventListener('pointercancel', onMultiMovePointerCancel)
    }

    const removeSingleCancelListeners = (): void => {
      if (!singleCancelListenersActive) {
        return
      }
      singleCancelListenersActive = false
      window.removeEventListener('keydown', onSingleMoveEscape)
      window.removeEventListener('pointercancel', onSingleMovePointerCancel)
    }

    /**
     * Escape or pointer cancellation of a single-target drag mirrors the
     * shared move: reset the proxy, report the cancellation so App can
     * discard its preview (staged pose or session preview), and suppress
     * the normal end callback when the controls drag finishes. This is
     * what keeps a cancelled Animate drag from writing an Auto Key.
     */
    const cancelActiveSingleMove = (): void => {
      if (singleMoveCancelled) {
        return
      }
      singleMoveCancelled = true
      transformControls.reset()
      onTransformCancelRef.current?.()
      transformControls.pointerUp(null)
      requestRender()
    }

    const onSingleMoveEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return
      }
      event.preventDefault()
      cancelActiveSingleMove()
    }

    const onSingleMovePointerCancel = (): void => {
      cancelActiveSingleMove()
    }

    const addSingleCancelListeners = (): void => {
      if (singleCancelListenersActive) {
        return
      }
      singleCancelListenersActive = true
      window.addEventListener('keydown', onSingleMoveEscape)
      window.addEventListener('pointercancel', onSingleMovePointerCancel)
    }

    let attachedNodeId: string | null = null
    let pivotEditActive = false
    let pivotDragBaseline: {
      node: NonNullable<ReturnType<typeof findNode>>
      document: ProjectDocument
    } | null = null

    const pivotMarker = new THREE.Group()
    pivotMarker.name = 'RigPivotMarker'
    pivotMarker.visible = false
    const pivotMarkerMaterial = new THREE.LineBasicMaterial({
      color: 0xffc857,
      depthTest: false,
      transparent: true,
      opacity: 0.98,
    })
    const pivotMarkerLines = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-0.3, 0, 0),
        new THREE.Vector3(0.3, 0, 0),
        new THREE.Vector3(0, -0.3, 0),
        new THREE.Vector3(0, 0.3, 0),
        new THREE.Vector3(0, 0, -0.3),
        new THREE.Vector3(0, 0, 0.3),
      ]),
      pivotMarkerMaterial,
    )
    pivotMarkerLines.renderOrder = 12
    pivotMarker.add(pivotMarkerLines)
    scene.add(pivotMarker)

    const currentViewState = (): PartViewState => ({
      hiddenPartIds: hiddenPartIdsRef.current,
      lockedPartIds: lockedPartIdsRef.current,
    })

    const syncPivotMarker = (): void => {
      if (
        modeRef.current !== 'animate' ||
        !currentOverlayVisibility().rig
      ) {
        pivotMarker.visible = false
        return
      }

      const groupId = selectedGroupIdRef.current
      const partId = groupId === null ? selectedPartIdRef.current : null
      const nodeId = groupId ?? partId
      const node =
        nodeId === null ? undefined : findNode(documentRef.current, nodeId)
      if (node === undefined) {
        pivotMarker.visible = false
        return
      }

      pivotMarker.position.copy(
        pivotWorldPosition(
          node,
          documentRef.current,
          poseOverridesRef.current,
        ),
      )
      pivotMarker.visible = true
    }

    const syncTransform = (): void => {
      invalidatePivot()
      syncPivotMarker()

      // L04: a selected point owns translation (separately from model
      // selection). The part gizmo detaches until the point is
      // deselected, helpers hide, mode leaves object, or the point is
      // deleted; part selection/outline itself is untouched.
      if (pointGizmoEnabledNow()) {
        pivotEditActive = false
        transformControls.detach()
        attachedNodeId = null
        detachMultiMove()
        return
      }

      const groupId = selectedGroupIdRef.current
      const partId = groupId === null ? selectedPartIdRef.current : null
      const nodeId = groupId ?? partId
      const tool = transformToolRef.current
      const animateTool = animateToolRef.current
      const viewState = currentViewState()
      const pivotMode =
        modeRef.current === 'animate' && setPivotEnabledRef.current
      const animateTransform =
        modeRef.current === 'animate' && !pivotMode && animateTool !== null
      const selectionVisible = currentOverlayVisibility().selection
      const useHandles =
        selectionVisible &&
        nodeId !== null &&
        interactionModeRef.current === 'orbit' &&
        canTransformNode(documentRef.current, nodeId, viewState) &&
        (pivotMode ||
          (modeRef.current === 'object' && tool !== null) ||
          animateTransform)

      // One shared gizmo for a temporary multi-selection: world-aligned at
      // the combined bounds centre with unit scale, for Move, Rotate and
      // Resize alike. Any invalid, locked or hidden member blocks the whole
      // gesture — there is no fallback to transforming only the primary
      // part. Groups, single parts and Animate keep their existing paths.
      const sharedMovePartIds = [...new Set(selectedPartIdsRef.current)]
      const wantsSharedMove =
        selectionVisible &&
        modeRef.current === 'object' &&
        !pivotMode &&
        (tool === 'move' || tool === 'rotate' || tool === 'resize') &&
        groupId === null &&
        sharedMovePartIds.length >= 2

      if (wantsSharedMove) {
        const sharedMoveEligible =
          interactionModeRef.current === 'orbit' &&
          sharedMovePartIds.every(
            (id) =>
              canTransformNode(documentRef.current, id, viewState) &&
              documentScene.getPartObject(id) !== undefined,
          )

        if (!sharedMoveEligible) {
          detachMultiMove()
          pivotEditActive = false
          transformControls.detach()
          attachedNodeId = null
          requestRender()
          return
        }

        if (
          transformControls.dragging &&
          multiMoveBaseline !== null &&
          multiMoveBaseline.partIds.join(',') !== sharedMovePartIds.join(',')
        ) {
          clearMultiMoveGesture()
          multiMoveCancelled = true
        }

        if (!transformControls.dragging) {
          const combinedBounds = combinePartBounds(
            sharedMovePartIds,
            (id) => {
              const partObject = documentScene.getPartObject(id)
              if (partObject === undefined) {
                return null
              }
              partObject.object.updateMatrixWorld(true)
              return new THREE.Box3().setFromObject(partObject.object)
            },
          )
          if (combinedBounds === null) {
            detachMultiMove()
            pivotEditActive = false
            transformControls.detach()
            attachedNodeId = null
            requestRender()
            return
          }
          transformProxy.position.copy(
            combinedBounds.getCenter(new THREE.Vector3()),
          )
          transformProxy.quaternion.identity()
          transformProxy.scale.set(1, 1, 1)
          transformProxy.updateMatrixWorld(true)
          // Freeze which shared tool this attachment serves; a tool switch
          // mid-drag cancels in App instead of retargeting the gesture.
          multiMoveTool = tool ?? 'move'
        }

        multiMoveAttached = true
        multiMovePartIds = [...sharedMovePartIds]
        attachedNodeId =
          sharedMovePartIds[sharedMovePartIds.length - 1] ?? null
        host.dataset.transformTargetPartIds = sharedMovePartIds.join(',')
        pivotEditActive = false
        transformControls.setMode(
          multiMoveTool === 'move'
            ? 'translate'
            : multiMoveTool === 'rotate'
              ? 'rotate'
              : 'scale',
        )
        transformControls.setSpace('world')
        const sharedSteps =
          transformControls.dragging && frozenTransformSnap !== null
            ? frozenTransformSnap
            : gestureSnapSteps(
                snapEnabledRef.current,
                snapSettingsRef.current,
              )
        transformControls.setTranslationSnap(sharedSteps.translation)
        transformControls.setRotationSnap(sharedSteps.rotation)
        transformControls.setScaleSnap(sharedSteps.scale)
        transformControls.attach(transformProxy)
        requestRender()
        return
      }

      detachMultiMove()

      if (!useHandles) {
        pivotEditActive = false
        transformControls.detach()
        attachedNodeId = null
        requestRender()
        return
      }

      const node = findNode(documentRef.current, nodeId)
      const partObject =
        groupId === null && partId !== null
          ? documentScene.getPartObject(partId)
          : undefined

      if (
        node === undefined ||
        (groupId === null && partObject === undefined)
      ) {
        pivotEditActive = false
        transformControls.detach()
        attachedNodeId = null
        requestRender()
        return
      }

      if (!transformControls.dragging) {
        const position = new THREE.Vector3()
        const rotation = new THREE.Quaternion()
        const scale = new THREE.Vector3()
        let handleWorld: THREE.Matrix4

        if (pivotMode) {
          handleWorld = pivotHandleMatrix(
            node,
            documentRef.current,
            poseOverridesRef.current,
          )
        } else if (partObject !== undefined) {
          partObject.object.updateMatrixWorld(true)
          handleWorld = partObject.object.matrixWorld
            .clone()
            .multiply(
              new THREE.Matrix4().makeTranslation(
                node.pivot.x,
                node.pivot.y,
                node.pivot.z,
              ),
            )
        } else {
          handleWorld = createNodeWorldMatrix(
            node,
            documentRef.current,
            poseOverridesRef.current,
          ).multiply(
            new THREE.Matrix4().makeTranslation(
              node.pivot.x,
              node.pivot.y,
              node.pivot.z,
            ),
          )
        }

        handleWorld.decompose(position, rotation, scale)
        transformProxy.position.copy(position)
        transformProxy.quaternion.copy(rotation)
        transformProxy.scale.copy(scale)
        transformProxy.updateMatrixWorld(true)
      }

      attachedNodeId = node.id
      pivotEditActive = pivotMode
      transformControls.setMode(
        pivotMode
          ? 'translate'
          : animateTransform
            ? animateControlsMode(animateTool)
            : tool === 'move'
              ? 'translate'
              : tool === 'rotate'
                ? 'rotate'
                : 'scale',
      )
      transformControls.setSpace(
        pivotMode
          ? 'world'
          : animateTransform
            ? animateControlsSpace(animateTool)
            : tool !== 'rotate'
              ? 'world'
              : 'local',
      )
      const snap = snapEnabledRef.current
      const steps =
        transformControls.dragging && frozenTransformSnap !== null
          ? frozenTransformSnap
          : gestureSnapSteps(snap, snapSettingsRef.current)
      transformControls.setTranslationSnap(steps.translation)
      transformControls.setRotationSnap(steps.rotation)
      transformControls.setScaleSnap(steps.scale)
      transformControls.attach(transformProxy)
      requestRender()
    }

    const onTransformObjectChange = (): void => {
      if (!transformControls.dragging || attachedNodeId === null) {
        return
      }

      transformProxy.updateMatrixWorld(true)
      invalidatePivot()

      if (pivotEditActive && pivotDragBaseline !== null) {
        const target = new THREE.Vector3().setFromMatrixPosition(
          transformProxy.matrixWorld,
        )
        const pivot = pivotFromWorldPosition(
          pivotDragBaseline.node,
          pivotDragBaseline.document,
          target,
        )
        onPivotPreviewRef.current?.(attachedNodeId, pivot)
        requestRender()
        return
      }

      if (multiMoveAttached) {
        if (multiMoveBaseline === null || multiMoveCancelled) {
          return
        }
        if (multiMoveStartCenter === null) {
          return
        }

        // Every sample replays from the same frozen baseline. Move keeps
        // its exact position-only plan; Rotate/Resize send the single
        // snapped delta D = Hcurrent × inverse(Hstart) through the general
        // matrix planner. A rejected sample previews the baseline pose and
        // marks the gesture rejected, so releasing there cannot commit —
        // a later valid sample in the same drag recovers normally.
        const plan =
          multiMoveTool === 'move' || multiMoveStartMatrix === null
            ? planMultiPartMove(multiMoveBaseline, {
                x: transformProxy.position.x - multiMoveStartCenter.x,
                y: transformProxy.position.y - multiMoveStartCenter.y,
                z: transformProxy.position.z - multiMoveStartCenter.z,
              })
            : planMultiPartTransform(
                multiMoveBaseline,
                multiPartTransformDelta(
                  multiMoveStartMatrix,
                  transformProxy.matrixWorld,
                ),
              )
        if (!plan.ok) {
          multiMovePreviewState = 'rejected'
          onTransformBlockedRef.current?.(plan.reason)
          const baselinePlan = planMultiPartMove(multiMoveBaseline, {
            x: 0,
            y: 0,
            z: 0,
          })
          if (baselinePlan.ok) {
            onTransformMultiPreviewRef.current?.(baselinePlan.transforms)
          }
          requestRender()
          return
        }
        multiMovePreviewState = 'valid'
        onTransformMultiPreviewRef.current?.(plan.transforms)
        requestRender()
        return
      }

      const node = findNode(documentRef.current, attachedNodeId)
      if (node === undefined) {
        return
      }

      const transform = worldMatrixToLocalTransform(
        node,
        documentRef.current,
        transformProxy.matrixWorld,
        poseOverridesRef.current,
      )
      onTransformPreviewRef.current?.(node.id, transform)
      requestRender()
    }

    const onTransformDraggingChanged = (event: {
      value: unknown
    }): void => {
      invalidatePivot()
      if (Boolean(event.value)) {
        frozenTransformSnap = captureGestureSnapSteps(
          snapEnabledRef.current,
          snapSettingsRef.current,
        )
        transformControls.setTranslationSnap(frozenTransformSnap.translation)
        transformControls.setRotationSnap(frozenTransformSnap.rotation)
        transformControls.setScaleSnap(frozenTransformSnap.scale)
        clearShapeHover()
        if (pivotEditActive && attachedNodeId !== null) {
          const node = findNode(documentRef.current, attachedNodeId)
          pivotDragBaseline =
            node === undefined
              ? null
              : { node, document: documentRef.current }
        } else {
          pivotDragBaseline = null
        }
        if (multiMoveAttached) {
          clearMultiMoveGesture()
          transformProxy.updateMatrixWorld(true)
          const startCenter = new THREE.Vector3().setFromMatrixPosition(
            transformProxy.matrixWorld,
          )
          // Frozen gizmo pose for D = Hcurrent × inverse(Hstart).
          multiMoveStartMatrix = transformProxy.matrixWorld.clone()
          const capture =
            multiMoveTool === 'move'
              ? captureMultiPartMove(
                  documentRef.current,
                  multiMovePartIds,
                  { x: startCenter.x, y: startCenter.y, z: startCenter.z },
                  currentViewState(),
                )
              : captureMultiPartTransform(
                  documentRef.current,
                  multiMovePartIds,
                  { x: startCenter.x, y: startCenter.y, z: startCenter.z },
                  currentViewState(),
                )
          if (!capture.ok) {
            multiMoveBlocked = true
            onTransformBlockedRef.current?.(capture.reason)
          } else {
            multiMoveBaseline = capture.baseline
            multiMoveStartCenter = startCenter
            onTransformStartRef.current?.()
          }
          addMultiCancelListeners()
        } else if (pivotEditActive) {
          onPivotStartRef.current?.()
        } else {
          singleMoveCancelled = false
          onTransformStartRef.current?.()
          addSingleCancelListeners()
        }
      } else {
        frozenTransformSnap = null
        removeMultiCancelListeners()
        removeSingleCancelListeners()
        if (pivotEditActive) {
          onPivotEndRef.current?.()
        } else if (multiMoveAttached) {
          const wasCancelled = multiMoveCancelled
          const hadBaseline = multiMoveBaseline !== null
          const previewState = multiMovePreviewState
          clearMultiMoveGesture()
          if (!wasCancelled && hadBaseline) {
            if (previewState === 'rejected') {
              // Release on a delta the selection cannot represent: abandon
              // the gesture so no member or history entry is left changed.
              onTransformCancelRef.current?.(
                'Transform rejected · selection restored',
              )
            } else {
              onTransformEndRef.current?.()
            }
          }
        } else if (singleMoveCancelled) {
          // Cancellation was already reported; suppress the normal end so
          // a late release cannot commit the cancelled gesture.
          singleMoveCancelled = false
        } else {
          onTransformEndRef.current?.()
        }
        pivotDragBaseline = null
      }
      requestRender()
    }

    transformControls.addEventListener('objectChange', onTransformObjectChange)
    transformControls.addEventListener(
      'dragging-changed',
      onTransformDraggingChanged,
    )

    // D03 grain frame: real camera projection + LOGICAL (CSS) height, so
    // `cellPx` targets logical pixels identically at DPR 1 and 2. Pushed
    // after resize and before every render, covering zoom, orbit, pan,
    // camera switches and host-applied poses; unchanged frames are a no-op
    // inside DocumentScene and no materials are ever allocated here.
    const syncLightingFrame = (): void => {
      documentScene.setLightingFrame(cameraRig.camera, host.clientHeight)
      // R05 wiring: screen-anchor cells flip by the LOGICAL (CSS)
      // height, the same height the grain frame uses, never device
      // pixels, and divide device gl_FragCoord by the renderer pixel
      // ratio so `cellPx` targets logical pixels at DPR 1 and 2
      // (same convention as the R06 fog screen anchor).
      // `setLightingFrame` pushes the height too; these calls keep
      // the pushes explicit even on a cached (unchanged) frame.
      documentScene.setCinematicScreenHeight(host.clientHeight)
      documentScene.setCinematicPixelRatio(renderer.getPixelRatio())
      // R06 wiring: fog screen cells use the same logical height plus
      // the renderer pixel ratio (device px / ratio = logical px, so
      // DPR 1/2 agree at the same logical size). Timeline time is the
      // absolute sampled frame at the clip's authored rate
      // (`frame / fps` via clipClock); rest/static poses push 0. Never
      // wall-clock time, so repeated seeks are bit-identical.
      documentScene.setOrderedFogScreenHeight(host.clientHeight)
      documentScene.setOrderedFogPixelRatio(renderer.getPixelRatio())
      // R07 wiring: local-fog screen cells use the same logical
      // height + pixel ratio, and noise drift uses the same absolute
      // sampled time (`frame / fps`) pushed below — never wall-clock.
      documentScene.setLocalFogScreenHeight(host.clientHeight)
      documentScene.setLocalFogPixelRatio(renderer.getPixelRatio())
      const sample = animationSampleRef.current
      const clip =
        sample === null
          ? undefined
          : documentRef.current.clips.find((candidate) => candidate.id === sample.clipId)
      const fps = clip === undefined ? null : tryResolveClipFps(clip)
      const timeSeconds =
        sample !== null && fps !== null && Number.isFinite(sample.frame)
          ? frameToSeconds(sample.frame, fps)
          : 0
      documentScene.setOrderedFogTime(timeSeconds)
      documentScene.setLocalFogTime(timeSeconds)
      // R10 wiring: particle frame state — same logical height +
      // pixel ratio + absolute sample time, plus the live camera for
      // CPU-reference centre/min-footprint depth and billboarding.
      // Per-frame pushes re-evaluate the pool (no stale depth across
      // reverse seeks); never wall-clock.
      documentScene.setSeededParticlesScreenHeight(host.clientHeight)
      documentScene.setSeededParticlesPixelRatio(renderer.getPixelRatio())
      documentScene.setSeededParticlesCamera(cameraRig.camera)
      documentScene.setSeededParticlesTime(timeSeconds)
      // R09 wiring: contact-AO frame state — device-pixel viewport
      // size for the CPU factor-field sample plus the live camera
      // (contact aggregates read view directions from it). Per-frame
      // pushes re-evaluate the field when a depth-grid provider is
      // bound; with none, the plan degrades to the named fallback
      // tier (factor exactly 1). Never wall-clock; the field itself
      // is a pure function of the sampled frame's grid.
      documentScene.setContactAOViewportSize(
        renderer.domElement.width,
        renderer.domElement.height,
      )
      documentScene.setContactAOCamera(cameraRig.camera)
    }

    const syncModelDisplayNow = (): void => {
      const display = viewportDisplayRef.current
      modelDisplay.sync(documentRef.current, {
        meshMode: display.meshMode,
        edgeStyle: display.edge,
        poseOverrides: poseOverridesRef.current,
        hiddenPartIds: hiddenPartIdsRef.current,
        selectedPartIds: selectedPartIdsRef.current,
        modelEdgeMode: modelEdgeModeRef.current,
        projectGeneration: projectGenerationRef.current,
        width: host.clientWidth,
        height: host.clientHeight,
        pixelRatio: renderer.getPixelRatio(),
      })
      const plan = modelDisplay.plan
      host.dataset.modelDisplayMode = display.meshMode
      host.dataset.modelEdgeMode = modelEdgeModeRef.current
      host.dataset.modelEdgeCount = String(modelDisplay.entryCount)
      host.dataset.modelEdgeVisible = plan.showEdges ? 'true' : 'false'
      host.dataset.modelEdgeDepthPass =
        plan.useDepthPrepass &&
        !(display.xray && display.meshMode === 'wireframe')
          ? 'true'
          : 'false'
      host.dataset.modelXray = display.xray ? 'true' : 'false'
      host.dataset.modelGrid = display.grid ? 'true' : 'false'
    }

    const currentRigGate = () =>
      resolveRigViewportGate({
        mode: modeRef.current,
        display: viewportDisplayRef.current,
      })

    const syncRigOverlayNow = (): void => {
      const gate = currentRigGate()
      if (
        rigOverlay !== null &&
        rigOverlayGeneration !== projectGenerationRef.current
      ) {
        disposeRigOverlay()
        rigHoveredId = null
      }
      if (!gate.visible) {
        rigHoveredId = null
        if (rigOverlay !== null) {
          rigOverlay.root.visible = false
        }
        host.dataset.rigOverlayVisible = 'false'
        host.dataset.rigPickable = 'false'
        host.dataset.rigJointCount = '0'
        host.dataset.rigVisibleJointCount = '0'
        host.dataset.rigBoneCount = '0'
        host.dataset.rigHitTargetCount = '0'
        host.dataset.rigHoveredId = ''
        host.dataset.rigSelectedIds = ''
        return
      }
      if (rigOverlay === null) {
        rigOverlay = createRigOverlay()
        rigOverlayGeneration = projectGenerationRef.current
        scene.add(rigOverlay.root)
        rigHoveredId = null
      }
      const document = documentRef.current
      const model = buildRigDisplay(document, {
        poseOverrides: poseOverridesRef.current,
      })
      if (
        rigHoveredId !== null &&
        !model.jointIds.includes(rigHoveredId) &&
        !model.segmentIds.includes(rigHoveredId)
      ) {
        rigHoveredId = null
      }
      const masks = resolveRigViewportMasks({
        document,
        model,
        hiddenPartIds: hiddenPartIdsRef.current,
        lockedPartIds: lockedPartIdsRef.current,
        hiddenJointIds: rigHiddenJointIdsRef.current,
        hiddenSegmentIds: rigHiddenSegmentIdsRef.current,
        ...(rigVisibleJointIdsRef.current === undefined
          ? {}
          : { visibleJointIds: rigVisibleJointIdsRef.current }),
        isolatedJointId: rigIsolatedJointIdRef.current,
        lockedJointIds: rigLockedJointIdsRef.current,
        lockedSegmentIds: rigLockedSegmentIdsRef.current,
      })
      if (rigHoveredId !== null) {
        const visibleSet = masks.visibleJointIds === undefined
          ? null
          : new Set(masks.visibleJointIds)
        const hiddenSet = new Set(masks.hiddenJointIds)
        const hiddenSegments = new Set(masks.hiddenSegmentIds)
        const hoveredJoint = model.joints.find((joint) => joint.id === rigHoveredId)
        const hoveredSegment = model.segments.find((segment) => segment.id === rigHoveredId)
        const stillVisible = hoveredJoint !== undefined
          ? !hiddenSet.has(hoveredJoint.id) &&
            (visibleSet === null || visibleSet.has(hoveredJoint.id))
          : hoveredSegment !== undefined &&
            !hiddenSegments.has(hoveredSegment.id) &&
            !hiddenSet.has(hoveredSegment.parentJointId) &&
            !hiddenSet.has(hoveredSegment.ownerJointId) &&
            (visibleSet === null || (
              visibleSet.has(hoveredSegment.parentJointId) &&
              visibleSet.has(hoveredSegment.ownerJointId)
            ))
        if (!stillVisible) rigHoveredId = null
      }
      const selectedNodeIds =
        selectedGroupIdRef.current !== null
          ? [selectedGroupIdRef.current]
          : selectedPartIdsRef.current
      const selectedIds = resolveRigSelectedIds(model, selectedNodeIds)
      const prefs = rigPreferencesRef.current
      rigOverlay.sync(model, {
        style: prefs.style,
        xray: prefs.boneXray,
        showJoints: prefs.showJoints,
        showLabels: prefs.showLabels,
        hiddenLabelJointIds: model.joints
          .filter((joint) => propRootFor(document, joint.nodeId) !== null)
          .map((joint) => joint.id),
        showAxes: prefs.showAxes,
        hiddenJointIds: masks.hiddenJointIds,
        hiddenSegmentIds: masks.hiddenSegmentIds,
        ...(masks.visibleJointIds === undefined
          ? {}
          : { visibleJointIds: masks.visibleJointIds }),
        lockedJointIds: masks.lockedJointIds,
        lockedSegmentIds: masks.lockedSegmentIds,
        selectedIds,
        hoveredId: rigHoveredId,
        ikJointIds: rigIkJointIdsRef.current,
      })
      rigOverlay.root.visible = true
      host.dataset.rigOverlayVisible = 'true'
      host.dataset.rigPickable = gate.pickable ? 'true' : 'false'
      host.dataset.rigJointCount = String(model.jointIds.length)
      host.dataset.rigVisibleJointCount = String(rigOverlay.jointCount)
      host.dataset.rigBoneCount = String(rigOverlay.boneCount)
      host.dataset.rigHitTargetCount = String(rigOverlay.hitTargetCount)
      host.dataset.rigSelectedIds = selectedIds.join(',')
      host.dataset.rigHoveredId = rigHoveredId ?? ''
      host.dataset.rigStyle = prefs.style
      host.dataset.rigBoneXray = prefs.boneXray ? 'true' : 'false'
      host.dataset.rigShowJoints = prefs.showJoints ? 'true' : 'false'
      host.dataset.rigShowLabels = prefs.showLabels ? 'true' : 'false'
      host.dataset.rigShowAxes = prefs.showAxes ? 'true' : 'false'
    }

    const resize = (): void => {
      const width = host.clientWidth
      const height = host.clientHeight
      if (width === 0 || height === 0) {
        return
      }

      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
      renderer.setSize(width, height, false)
      modelDisplay.resize(width, height, renderer.getPixelRatio())
      rigOverlay?.resize(width, height, renderer.getPixelRatio())
      cameraRig.setViewportSize(width, height)
      documentScene.setVertexSnapAspect(width / height)
      syncLightingFrame()
      invalidateCamera()
    }

    const resizeObserver = new ResizeObserver(resize)
    resizeObserver.observe(host)
    resize()

    // DPR changes can keep CSS dimensions fixed; watch both the host box and
    // the media query so pixel ratio changes recreate the drawing buffer and
    // refresh overlay layout/occlusion on the next frame.
    let dprQuery: MediaQueryList | null = null
    const onDprChange = (): void => {
      dprQuery?.removeEventListener('change', onDprChange)
      if (typeof window.matchMedia === 'function') {
        dprQuery = window.matchMedia(
          `(resolution: ${window.devicePixelRatio}dppx)`,
        )
        dprQuery.addEventListener('change', onDprChange)
      }
      resize()
    }
    if (typeof window.matchMedia === 'function') {
      dprQuery = window.matchMedia(
        `(resolution: ${window.devicePixelRatio}dppx)`,
      )
      dprQuery.addEventListener('change', onDprChange)
    }
    window.addEventListener('resize', resize)

    const raycaster = new THREE.Raycaster()
    const intersectRootObjects = (): THREE.Intersection[] =>
      documentScene.intersectObjects(raycaster, documentScene.root.children)
    const pickPartAt = (clientX: number, clientY: number): string | null => {
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }

      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )

      for (const hit of intersectRootObjects()) {
        const partId = documentScene.partIdForIntersection(hit)
        if (partId !== null) {
          return partId
        }
      }

      return null
    }

    /**
     * vxdf.7 rig hit testing: only explicit hitTargets are projected; bone
     * lines, markers, axes and labels are never raycast. The gate enforces
     * Animate-only picking plus hidden/locked/isolated/Clean View suppression.
     */
    const pickRigAt = (
      clientX: number,
      clientY: number,
    ): RigPickResult | null => {
      if (rigOverlay === null) {
        return null
      }
      const gate = currentRigGate()
      if (!gate.visible || !gate.pickable) {
        return null
      }
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }
      return pickRigViewportTarget({
        gate,
        clickButton: true,
        targets: rigOverlay.hitTargets,
        pickOptions: {
          camera: cameraRig.camera,
          width: rect.width,
          height: rect.height,
          x: clientX - rect.left,
          y: clientY - rect.top,
        },
      })
    }

    const updateRigHover = (clientX: number, clientY: number): void => {
      let nextId: string | null = null
      const gate = currentRigGate()
      if (gate.visible && gate.pickable && rigOverlay !== null) {
        const rect = renderer.domElement.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) {
          const hit = pickRigViewportTarget({
            gate,
            clickButton: true,
            targets: rigOverlay.hitTargets,
            pickOptions: {
              camera: cameraRig.camera,
              width: rect.width,
              height: rect.height,
              x: clientX - rect.left,
              y: clientY - rect.top,
            },
          })
          nextId = hit?.id ?? null
        }
      }
      if (nextId === rigHoveredId) {
        return
      }
      rigHoveredId = nextId
      syncRigOverlayNow()
      requestRender()
    }

    /** Surface point under the pointer for the picked orbit pivot (FL8.5). */
    const pickSurfacePointAt = (
      clientX: number,
      clientY: number,
    ): { point: Vec3; partId: string } | null => {
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }
      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )
      for (const hit of intersectRootObjects()) {
        const partId = documentScene.partIdForIntersection(hit)
        if (partId === null) continue
        const point = hit.point
        if (
          [point.x, point.y, point.z].every(Number.isFinite)
        ) {
          return {
            point: { x: point.x, y: point.y, z: point.z },
            partId,
          }
        }
      }
      return null
    }

    const pickPointMarkerAt = (
      clientX: number,
      clientY: number,
    ): string | null => {
      if (!currentOverlayVisibility().helpers) {
        return null
      }
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }
      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )
      return pointOverlay.pickMarker(raycaster)
    }

    const pickSocketAt = (clientX: number, clientY: number): string | null => {
      if (!currentOverlayVisibility().helpers) {
        return null
      }
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }
      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )
      for (const hit of raycaster.intersectObjects(
        documentScene.guidesRoot.children,
        true,
      )) {
        const groupId = hit.object.userData.socketGroupId
        if (typeof groupId === 'string') {
          return groupId
        }
      }
      return null
    }

    const pickShapeFaceAt = (
      clientX: number,
      clientY: number,
    ): { partId: string; faceId: string } | null => {
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }

      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )

      const intersections = intersectRootObjects()
      for (const intersection of intersections) {
        const read = documentScene.readHit(intersection)
        if (read !== null) {
          return { partId: read.partId, faceId: read.faceId }
        }
      }
      return null
    }

    const paintSampleAt = (
      clientX: number,
      clientY: number,
    ): StrokeSample | null => {
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }

      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )

      for (const hit of intersectRootObjects()) {
        const read = documentScene.readHit(hit)
        if (read === null) {
          continue
        }
        const sample = paintSampleFromHit(documentRef.current, read)
        if (sample !== null) {
          if (!isFacePaintable(documentRef.current, sample.faceId, currentViewState())) {
            const part = findPartContainingFace(
              documentRef.current,
              sample.faceId,
            )
            if (part !== null) {
              onBlockedPaintRef.current?.(part.id)
            }
            return null
          }
          return sample
        }
      }

      return null
    }

    /**
     * The eyedropper inspects only the front-most part face. A solid/unmapped
     * hit is a miss instead of reaching through to a mapped face behind it.
     */
    const eyedropSampleAt = (
      clientX: number,
      clientY: number,
    ): EyedropSample | null => {
      const rect = renderer.domElement.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        return null
      }

      raycaster.setFromCamera(
        new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ),
        cameraRig.camera,
      )

      for (const hit of intersectRootObjects()) {
        const read = documentScene.readHit(hit)
        if (read === null) {
          return null
        }
        const sample = paintSampleFromHit(documentRef.current, read)
        if (sample === null) {
          return null
        }
        if (!isFacePaintable(documentRef.current, sample.faceId, currentViewState())) {
          const part = findPartContainingFace(
            documentRef.current,
            sample.faceId,
          )
          if (part !== null) {
            onBlockedPaintRef.current?.(part.id)
          }
          return null
        }
        return {
          textureId: sample.textureId,
          x: sample.x,
          y: sample.y,
        }
      }

      return null
    }

    const cornerElements = new Map<string, HTMLButtonElement>()
    const handleElements = new Map<string, HTMLElement>()
    const activeHandleCleanups = new Set<() => void>()

    const clearElementMap = (
      elements: Map<string, HTMLElement>,
      keep: ReadonlySet<string>,
    ): void => {
      for (const [key, element] of [...elements]) {
        if (!keep.has(key)) {
          element.remove()
          elements.delete(key)
        }
      }
    }

    const ensureCornerElement = (vertexId: string): HTMLButtonElement => {
      const existing = cornerElements.get(vertexId)
      if (existing !== undefined) {
        return existing
      }

      const element = document.createElement('button')
      element.type = 'button'
      element.className = 'shape-corner'
      element.dataset.vertexId = vertexId
      element.title = `Corner ${vertexId}`
      element.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        onToggleCornerRef.current?.(vertexId)
      })
      cornerElements.set(vertexId, element)
      shapeOverlay.appendChild(element)
      return element
    }

    interface HandleDragData {
      kind: 'axis' | 'pull'
      axis: ShapeAxis | null
      direction: { x: number; y: number }
      pixelsPerUnit: number
    }

    type DragHandleElement = HTMLButtonElement & {
      shapeDrag?: HandleDragData
    }

    const beginHandleDrag = (
      event: PointerEvent,
      element: HTMLElement,
      data: HandleDragData,
    ): void => {
      event.preventDefault()
      event.stopPropagation()
      clearShapeHover()

      const pointerId = event.pointerId
      const startX = event.clientX
      const startY = event.clientY
      let finished = false

      const gestureId =
        onShapeDragStartRef.current?.(
          data.kind === 'pull' ? 'pull' : 'corners',
        ) ?? undefined
      // X4: frozen at gesture start (was re-read from refs on every move).
      const frozenSnap = snapEnabledRef.current
        ? snapSettingsRef.current.distance
        : null

      if (element.setPointerCapture !== undefined) {
        element.setPointerCapture(pointerId)
      }

      const cleanup = (): void => {
        if (finished) {
          return
        }
        finished = true
        activeHandleCleanups.delete(cleanup)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        window.removeEventListener('keydown', onKeyDown)
        if (element.hasPointerCapture(pointerId)) {
          element.releasePointerCapture(pointerId)
        }
      }

      const onMove = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== pointerId) {
          return
        }
        moveEvent.preventDefault()

        const deltaX = moveEvent.clientX - startX
        const deltaY = moveEvent.clientY - startY
        const snap = frozenSnap

        if (data.kind === 'axis' && data.axis !== null) {
          const amount = axisDragAmount(
            deltaX,
            deltaY,
            data.direction,
            data.pixelsPerUnit,
            snap,
          )
          onCornerDragPreviewRef.current?.(data.axis, amount, gestureId)
        } else {
          const distance = pullDragDistance(
            deltaX,
            deltaY,
            data.direction,
            data.pixelsPerUnit,
            snap,
          )
          onPullPreviewRef.current?.(distance, gestureId)
        }
      }

      const onUp = (upEvent: PointerEvent): void => {
        if (upEvent.pointerId !== pointerId) {
          return
        }
        cleanup()
        onShapeDragEndRef.current?.(gestureId)
      }

      const onCancel = (cancelEvent: PointerEvent): void => {
        if (cancelEvent.pointerId !== pointerId) {
          return
        }
        cleanup()
        onShapeDragCancelRef.current?.(gestureId)
      }

      const onKeyDown = (keyEvent: KeyboardEvent): void => {
        if (keyEvent.key !== 'Escape') {
          return
        }
        keyEvent.preventDefault()
        cleanup()
        onShapeDragCancelRef.current?.(gestureId)
      }

      activeHandleCleanups.add(cleanup)
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      window.addEventListener('keydown', onKeyDown)
    }

    const ensureHandleElement = (
      key: string,
      className: string,
      label: string,
    ): DragHandleElement => {
      const existing = handleElements.get(key) as
        | DragHandleElement
        | undefined
      if (existing !== undefined) {
        return existing
      }

      const element = document.createElement('button') as DragHandleElement
      element.type = 'button'
      element.className = className
      element.textContent = label
      element.dataset.handle = key
      element.addEventListener('pointerdown', (event) => {
        const data = element.shapeDrag
        if (data !== undefined) {
          beginHandleDrag(event, element, data)
        }
      })
      handleElements.set(key, element)
      shapeOverlay.appendChild(element)
      return element as DragHandleElement
    }

    const updatePullHandleContent = (
      element: DragHandleElement,
      label: string,
      hint: string,
    ): void => {
      element.textContent = ''
      element.title = `${label} · ${hint}`
      element.setAttribute('aria-label', `${label}. ${hint}`)
      element.dataset.pullLabel = label
      element.dataset.pullHint = hint
    }

    const projectWorld = (
      world: THREE.Vector3,
    ): { x: number; y: number; visible: boolean } => {
      const rect = renderer.domElement.getBoundingClientRect()
      const projected = world.clone().project(cameraRig.camera)
      return {
        x: (projected.x * 0.5 + 0.5) * rect.width,
        y: (-projected.y * 0.5 + 0.5) * rect.height,
        visible: projected.z <= 1,
      }
    }

    const partCorners = (
      part: PartRecord,
      vertexIds: readonly string[],
    ): { local: Vec3[]; world: THREE.Vector3[] } | null => {
      const positions = new Map(
        part.mesh.vertices.map((vertex) => [
          vertex.id,
          vertex.position,
        ] as const),
      )
      const local: Vec3[] = []
      for (const vertexId of vertexIds) {
        const position = positions.get(vertexId)
        if (position === undefined) {
          return null
        }
        local.push(position)
      }

      const partObject = documentScene.getPartObject(part.id)
      if (partObject === undefined) {
        return null
      }
      partObject.object.updateMatrixWorld(true)
      const world = local.map((position) =>
        new THREE.Vector3(position.x, position.y, position.z).applyMatrix4(
          partObject.object.matrixWorld,
        ),
      )
      return { local, world }
    }

    let shapeSceneKey = ''
    let shapeSceneDocument: ProjectDocument | null = null

    const clearShapeScene = (): void => {
      for (const child of [...shapeGroup.children]) {
        shapeGroup.remove(child)
        const withGeometry = child as THREE.Mesh | THREE.Line
        withGeometry.geometry?.dispose()
        const material = withGeometry.material
        if (Array.isArray(material)) {
          for (const entry of material) {
            entry.dispose()
          }
        } else {
          material?.dispose()
        }
      }
    }

    let hoveredShapeFace: { partId: string; faceId: string } | null = null

    const addFaceHighlight = (
      partId: string,
      faceId: string,
      color: number,
      fillOpacity: number,
      lineOpacity: number,
      renderOrder: number,
    ): void => {
      const part = documentRef.current.parts.find(
        (candidate) => candidate.id === partId,
      )
      if (part === undefined) {
        return
      }

      const face = part.mesh.faces.find(
        (candidate) => candidate.id === faceId,
      )
      if (face === undefined) {
        return
      }

      const corners = partCorners(part, face.vertexIds)
      if (corners === null) {
        return
      }

      const partObject = documentScene.getPartObject(partId)
      if (partObject === undefined) {
        return
      }

      const outlineGeometry = new THREE.BufferGeometry().setFromPoints(
        corners.world,
      )
      const outline = new THREE.LineLoop(
        outlineGeometry,
        new THREE.LineBasicMaterial({
          color,
          depthTest: false,
          transparent: true,
          opacity: lineOpacity,
        }),
      )
      outline.renderOrder = renderOrder + 1
      shapeGroup.add(outline)

      // Fill exactly the triangles the renderer and picker use, so a concave
      // joined face highlights its real surface instead of a fan across it.
      const fillPositions: number[] = []
      partObject.object.updateMatrixWorld(true)
      const worldMatrix = partObject.object.matrixWorld
      for (const triangle of partObject.derived.triangles) {
        if (triangle.faceId !== faceId) {
          continue
        }
        for (const position of triangle.positions) {
          const world = new THREE.Vector3(
            position.x,
            position.y,
            position.z,
          ).applyMatrix4(worldMatrix)
          fillPositions.push(world.x, world.y, world.z)
        }
      }
      if (fillPositions.length > 0) {
        const fillGeometry = new THREE.BufferGeometry()
        fillGeometry.setAttribute(
          'position',
          new THREE.Float32BufferAttribute(fillPositions, 3),
        )
        const fill = new THREE.Mesh(
          fillGeometry,
          new THREE.MeshBasicMaterial({
            color,
            transparent: true,
            opacity: fillOpacity,
            depthTest: false,
            side: THREE.DoubleSide,
          }),
        )
        fill.renderOrder = renderOrder
        shapeGroup.add(fill)
      }
    }

    const applyShapeSceneNow = (): boolean => {
      const partId = selectedPartIdRef.current
      const faceIds = selectedFaceIdsRef.current
      const mode = modeRef.current
      const highlightedFace =
        highlightFaceRef.current ??
        (mode === 'shape' && !pointEditingRef.current
          ? hoveredShapeFace
          : null)
      const cutPreview = cutFacePreviewRef.current
      const cutPreviewKey = cutPreview === null
        ? ''
        : `${cutPreview.partId}|${cutPreview.positions[0].x},${cutPreview.positions[0].y},${cutPreview.positions[0].z}|${cutPreview.positions[1].x},${cutPreview.positions[1].y},${cutPreview.positions[1].z}`
      const bevelPreview = bevelPreviewRef.current
      const bevelPreviewKey = bevelPreview === null
        ? ''
        : `${bevelPreview.partId}|${bevelPreview.rails.flat().map((position) => `${position.x},${position.y},${position.z}`).join('|')}|${bevelPreview.arcs.flat().map((position) => `${position.x},${position.y},${position.z}`).join('|')}`
      const key = `${mode}|${pointEditingRef.current}|${partId ?? ''}|${faceIds.join(',')}|${highlightedFace?.partId ?? ''}|${highlightedFace?.faceId ?? ''}|${cutPreviewKey}|${bevelPreviewKey}|w${occluderVersion}`
      if (key === shapeSceneKey && documentRef.current === shapeSceneDocument) {
        return false
      }
      shapeSceneKey = key
      shapeSceneDocument = documentRef.current
      clearShapeScene()

      if (mode !== 'shape' && mode !== 'paint') {
        return true
      }

      const selected = new Set(faceIds)
      if (partId !== null) {
        for (const faceId of faceIds) {
          addFaceHighlight(partId, faceId, 0xffc857, 0.18, 0.95, 19)
        }
      }

      // Candidate cut segment: a single overlay line over the committed
      // mesh, never a replacement mesh, so cancelling costs nothing.
      if (cutPreview !== null) {
        const previewPart = documentRef.current.parts.find(
          (candidate) => candidate.id === cutPreview.partId,
        )
        const previewObject =
          previewPart === undefined
            ? undefined
            : documentScene.getPartObject(previewPart.id)
        if (previewPart !== undefined && previewObject !== undefined) {
          previewObject.object.updateMatrixWorld(true)
          const world = cutPreview.positions.map(
            (position) =>
              new THREE.Vector3(position.x, position.y, position.z).applyMatrix4(
                previewObject.object.matrixWorld,
              ),
          )
          const lineGeometry = new THREE.BufferGeometry().setFromPoints(world)
          const line = new THREE.Line(
            lineGeometry,
            new THREE.LineBasicMaterial({
              color: 0xff3860,
              depthTest: false,
              transparent: true,
              opacity: 1,
            }),
          )
          line.name = 'cut-face-preview'
          line.renderOrder = 23
          shapeGroup.add(line)
        }
      }

      // Candidate bevel rails and end arcs: overlay lines over the committed
      // mesh, never a replacement mesh, so cancelling costs nothing.
      if (bevelPreview !== null) {
        const previewPart = documentRef.current.parts.find(
          (candidate) => candidate.id === bevelPreview.partId,
        )
        const previewObject =
          previewPart === undefined
            ? undefined
            : documentScene.getPartObject(previewPart.id)
        if (previewPart !== undefined && previewObject !== undefined) {
          previewObject.object.updateMatrixWorld(true)
          const toWorld = (position: Vec3): THREE.Vector3 =>
            new THREE.Vector3(position.x, position.y, position.z).applyMatrix4(
              previewObject.object.matrixWorld,
            )
          const polylines = [...bevelPreview.rails, ...bevelPreview.arcs]
          for (const polyline of polylines) {
            if (polyline.length < 2) {
              continue
            }
            const lineGeometry = new THREE.BufferGeometry().setFromPoints(
              polyline.map(toWorld),
            )
            const line = new THREE.Line(
              lineGeometry,
              new THREE.LineBasicMaterial({
                color: 0xff3860,
                depthTest: false,
                transparent: true,
                opacity: 1,
              }),
            )
            line.name = 'bevel-edge-preview'
            line.renderOrder = 23
            shapeGroup.add(line)
          }
        }
      }

      if (
        highlightedFace !== null &&
        !(
          highlightedFace.partId === partId &&
          selected.has(highlightedFace.faceId)
        )
      ) {
        addFaceHighlight(
          highlightedFace.partId,
          highlightedFace.faceId,
          0x8fd3ff,
          0.16,
          0.9,
          17,
        )
      }

      return true
    }

    const syncShapeScene = (): void => {
      scheduler.invalidate('shapeScene')
    }
    const syncShapeOverlay = (): void => {
      scheduler.invalidate('overlay')
    }

    const applyShapeOverlayNow = (): void => {
      overlayStats.overlayLayouts += 1
      const selectedPartId = selectedPartIdRef.current
      const selectedEditable =
        selectedPartId !== null &&
        isPartEditable(selectedPartId, currentViewState())
      const active =
        currentOverlayVisibility().selection &&
        modeRef.current === 'shape' &&
        selectedPartId !== null &&
        selectedEditable
      shapeOverlay.style.display = active ? 'block' : 'none'

      if (!active) {
        clearElementMap(cornerElements, new Set())
        clearElementMap(handleElements, new Set())
        return
      }

      const partId = selectedPartIdRef.current!
      const part = documentRef.current.parts.find(
        (candidate) => candidate.id === partId,
      )
      if (part === undefined) {
        clearElementMap(cornerElements, new Set())
        clearElementMap(handleElements, new Set())
        return
      }

      const visibility = shapeOverlayVisibility(pointEditingRef.current)

      const partObject = documentScene.getPartObject(partId)
      if (partObject === undefined) {
        clearElementMap(cornerElements, new Set())
        clearElementMap(handleElements, new Set())
        return
      }
      partObject.object.updateMatrixWorld(true)
      const worldMatrix = partObject.object.matrixWorld
      const toWorld = (position: Vec3): THREE.Vector3 =>
        new THREE.Vector3(position.x, position.y, position.z).applyMatrix4(
          worldMatrix,
        )

      const cornerKeys = new Set<string>()
      const positions = new Map(
        part.mesh.vertices.map((vertex) => [
          vertex.id,
          vertex.position,
        ] as const),
      )
      const selectedCorners = new Set(selectedCornerIdsRef.current)
      const occludedCornerIds = new Set<string>()

      if (visibility.cornerTargets) {
        const rect = renderer.domElement.getBoundingClientRect()
        const camera = cameraRig.camera
        // Every visual input that can change corner occlusion is in the key:
        // selected part, occluder/document/pose generation, mode, CSS size +
        // DPR, and camera view/projection matrices. Selection styling is not.
        const cacheKey = cornerVisibilityCacheKey({
          partId,
          occluderVersion,
          pointEditing: pointEditingRef.current,
          viewportWidth: rect.width,
          viewportHeight: rect.height,
          pixelRatio: renderer.getPixelRatio(),
          cameraViewMatrix: camera.matrixWorldInverse.elements,
          cameraProjectionMatrix: camera.projectionMatrix.elements,
        })
        const cached = occlusionCache.get(cacheKey)
        let occlusionResults: ReadonlyMap<string, boolean>
        if (cached !== null) {
          overlayStats.cornerVisibilityCacheHits += 1
          occlusionResults = cached
        } else {
          overlayStats.cornerVisibilityEvaluations += 1
          // Keep every part's world matrix current before the occlusion rays run.
          documentScene.root.updateMatrixWorld(true)
          const counters: PointOcclusionCounters = {
            samples: 0,
            intersections: 0,
          }
          occlusionResults = queryCornerOcclusion({
            vertexIds: part.mesh.vertices.map((vertex) => vertex.id),
            worldOf: (vertexId) => {
              const position = positions.get(vertexId)
              return position === undefined
                ? new THREE.Vector3()
                : toWorld(position)
            },
            isVisible: (_vertexId, world) => projectWorld(world).visible,
            camera,
            raycaster,
            objects: documentScene.root.children,
            viewportWidth: rect.width,
            viewportHeight: rect.height,
            counters,
            raycast: (ray, objects) =>
              documentScene.intersectObjects(ray, objects),
          })
          overlayStats.cornerVisibilityRays += counters.samples
          overlayStats.cornerVisibilityIntersections += counters.intersections
          occlusionCache.set(cacheKey, occlusionResults)
        }

        for (const vertex of part.mesh.vertices) {
          cornerKeys.add(vertex.id)
          const element = ensureCornerElement(vertex.id)
          const world = toWorld(vertex.position)
          const screen = projectWorld(world)
          const occluded = occlusionResults.get(vertex.id) ?? false
          if (occluded) {
            occludedCornerIds.add(vertex.id)
          }

          const hidden = !screen.visible || occluded
          element.style.display = hidden ? 'none' : 'block'
          element.tabIndex = hidden ? -1 : 0
          element.style.left = `${screen.x}px`
          element.style.top = `${screen.y}px`
          element.dataset.position = `${vertex.position.x},${vertex.position.y},${vertex.position.z}`
          element.dataset.selected = selectedCorners.has(vertex.id)
            ? 'true'
            : 'false'
          element.dataset.occluded = occluded ? 'true' : 'false'
        }
      }
      clearElementMap(cornerElements, cornerKeys)

      const handleKeys = new Set<string>()

      const cornerLocal: Vec3[] = []
      for (const vertexId of selectedCornerIdsRef.current) {
        const position = positions.get(vertexId)
        if (position !== undefined) {
          cornerLocal.push(position)
        }
      }

      // A camera switch keeps the selected ids, but an occluded selection
      // removes the axis handles so a hidden point cannot be dragged.
      const anySelectedOccluded = !selectedCornersMovable(
        selectedCornerIdsRef.current,
        occludedCornerIds,
      )

      if (
        visibility.cornerHandles &&
        cornerLocal.length > 0 &&
        !anySelectedOccluded
      ) {
        const centroid = pointCentroid(cornerLocal)
        const centroidScreen = projectWorld(toWorld(centroid))

        for (const axis of ['x', 'y', 'z'] as const) {
          const offset: Vec3 =
            axis === 'x'
              ? { x: 1, y: 0, z: 0 }
              : axis === 'y'
                ? { x: 0, y: 1, z: 0 }
                : { x: 0, y: 0, z: 1 }
          const axisScreen = projectWorld(
            toWorld({
              x: centroid.x + offset.x,
              y: centroid.y + offset.y,
              z: centroid.z + offset.z,
            }),
          )
          const raw = {
            x: axisScreen.x - centroidScreen.x,
            y: axisScreen.y - centroidScreen.y,
          }
          const pixelsPerUnit = Math.hypot(raw.x, raw.y)
          if (pixelsPerUnit < 4) {
            continue
          }

          const direction = normalizedScreenDirection(raw)
          const key = `axis-${axis}`
          handleKeys.add(key)
          const element = ensureHandleElement(
            key,
            `shape-axis-handle shape-axis-handle--${axis}`,
            axis.toUpperCase(),
          )
          element.style.display = 'block'
          element.style.left = `${
            centroidScreen.x + direction.x * AXIS_HANDLE_OFFSET_PX
          }px`
          element.style.top = `${
            centroidScreen.y + direction.y * AXIS_HANDLE_OFFSET_PX
          }px`
          element.dataset.axis = axis
          element.dataset.screenDx = direction.x.toFixed(4)
          element.dataset.screenDy = direction.y.toFixed(4)
          element.dataset.pxPerUnit = pixelsPerUnit.toFixed(4)
          element.shapeDrag = {
            kind: 'axis',
            axis,
            direction,
            pixelsPerUnit,
          }
        }
      }

      const faceId = selectedFaceIdRef.current
      if (
        visibility.facePull &&
        faceId !== null &&
        selectedFaceIdsRef.current.length === 1 &&
        cornerLocal.length === 0
      ) {
        const face = part.mesh.faces.find(
          (candidate) => candidate.id === faceId,
        )
        if (face !== undefined) {
          const corners = partCorners(part, face.vertexIds)
          const normal =
            corners === null ? null : faceNormal(corners.local)
          if (corners !== null && normal !== null) {
            const centroid = pointCentroid(corners.local)
            const centroidScreen = projectWorld(toWorld(centroid))
            const normalScreen = projectWorld(
              toWorld({
                x: centroid.x + normal.x,
                y: centroid.y + normal.y,
                z: centroid.z + normal.z,
              }),
            )
            const raw = {
              x: normalScreen.x - centroidScreen.x,
              y: normalScreen.y - centroidScreen.y,
            }
            const placement = pullHandlePlacement(
              raw,
              Math.hypot(raw.x, raw.y),
            )

            const key = 'pull'
            handleKeys.add(key)
            const element = ensureHandleElement(
              key,
              'shape-pull-handle',
              placement.label,
            )
            updatePullHandleContent(
              element,
              placement.label,
              placement.hint,
            )
            // The compact Pull arrow keeps the generic centered block layout.
            element.style.display = 'grid'
            element.style.left = `${
              centroidScreen.x +
              placement.direction.x * PULL_HANDLE_OFFSET_PX
            }px`
            element.style.top = `${
              centroidScreen.y +
              placement.direction.y * PULL_HANDLE_OFFSET_PX
            }px`
            element.style.setProperty(
              '--pull-angle',
              `${placement.arrowAngleDeg.toFixed(1)}deg`,
            )
            element.dataset.faceId = face.id
            element.dataset.pullMode = placement.facingCamera
              ? 'facing-camera'
              : 'aligned'
            element.dataset.pullHint = placement.hint
            element.dataset.screenDx = placement.direction.x.toFixed(4)
            element.dataset.screenDy = placement.direction.y.toFixed(4)
            element.dataset.pxPerUnit =
              placement.pixelsPerUnit.toFixed(4)
            element.shapeDrag = {
              kind: 'pull',
              axis: null,
              direction: placement.direction,
              pixelsPerUnit: placement.pixelsPerUnit,
            }
          }
        }
      }

      clearElementMap(handleElements, handleKeys)
    }

    let drag: DragState | null = null
    // X5: last completed left click (part id + time) for double-activation.
    let lastLeftClick: { id: string; time: number } | null = null
    // X16 trial two-bone drag state (session + screen-plane through the tip).
    let twoBoneSession: TwoBoneDragSession | null = null
    let twoBonePlane: THREE.Plane | null = null
    let twoBoneGrabOffset: Vec3 | null = null
    let twoBoneEscapeHandler: ((event: KeyboardEvent) => void) | null = null
    const clearTwoBoneDrag = (): void => {
      if (twoBoneEscapeHandler !== null) {
        window.removeEventListener('keydown', twoBoneEscapeHandler)
        twoBoneEscapeHandler = null
      }
      twoBoneSession = null
      twoBonePlane = null
      twoBoneGrabOffset = null
    }

    const endDrag = (): void => {
      if (drag === null) {
        return
      }

      renderer.domElement.removeEventListener('lostpointercapture', onPointerCancel)
      if (renderer.domElement.hasPointerCapture(drag.pointerId)) {
        renderer.domElement.releasePointerCapture(drag.pointerId)
      }
      renderer.domElement.style.cursor = ''
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      drag = null
      clearTwoBoneDrag()
    }

    // Two-finger pinch (8kv stretch): entered only from a touch orbit/pan
    // drag when a second touch lands. Ending the pinch never resumes the
    // single-pointer drag, so lifting a finger cannot jump the camera.
    interface PinchState {
      firstId: number
      secondId: number
      firstX: number
      firstY: number
      secondX: number
      secondY: number
      /** Pose at the previous move event; steps are measured from here. */
      previous: PinchPose
    }

    let pinch: PinchState | null = null

    const pinchPose = (
      ax: number,
      ay: number,
      bx: number,
      by: number,
    ): PinchPose => ({
      distance: Math.hypot(bx - ax, by - ay),
      midpointX: (ax + bx) / 2,
      midpointY: (ay + by) / 2,
    })

    const endPinch = (): void => {
      if (pinch === null) {
        return
      }
      for (const pointerId of [pinch.firstId, pinch.secondId]) {
        if (renderer.domElement.hasPointerCapture(pointerId)) {
          renderer.domElement.releasePointerCapture(pointerId)
        }
      }
      window.removeEventListener('pointermove', onPinchMove)
      window.removeEventListener('pointerup', onPinchEnd)
      window.removeEventListener('pointercancel', onPinchEnd)
      renderer.domElement.style.cursor = ''
      pinch = null
    }

    const onPinchMove = (event: PointerEvent): void => {
      if (pinch === null) {
        return
      }
      if (event.pointerId === pinch.firstId) {
        pinch.firstX = event.clientX
        pinch.firstY = event.clientY
      } else if (event.pointerId === pinch.secondId) {
        pinch.secondX = event.clientX
        pinch.secondY = event.clientY
      } else {
        return
      }
      const next = pinchPose(
        pinch.firstX,
        pinch.firstY,
        pinch.secondX,
        pinch.secondY,
      )
      const step = pinchStep(pinch.previous, next)
      pinch.previous = next
      if (step.zoomDeltaY !== 0) {
        cameraRig.zoom(step.zoomDeltaY)
      }
      if (step.panDeltaX !== 0 || step.panDeltaY !== 0) {
        cameraRig.pan(step.panDeltaX, step.panDeltaY)
      }
      notifyCameraChanged()
      invalidateCamera()
    }

    const onPinchEnd = (event: PointerEvent): void => {
      if (
        pinch !== null &&
        (event.pointerId === pinch.firstId ||
          event.pointerId === pinch.secondId)
      ) {
        endPinch()
      }
    }

    const setHoveredShapeFace = (
      next: { partId: string; faceId: string } | null,
    ): boolean => {
      if (
        hoveredShapeFace?.partId === next?.partId &&
        hoveredShapeFace?.faceId === next?.faceId
      ) {
        return false
      }
      hoveredShapeFace = next
      host.dataset.hoveredPartId = next?.partId ?? ''
      host.dataset.hoveredFaceId = next?.faceId ?? ''
      onHoverFaceRef.current?.(next)
      return true
    }

    const clearShapeHover = (): void => {
      if (hoverQueue.hasPending) {
        overlayStats.hoverPointersDropped += 1
      }
      hoverQueue.clear()
      if (setHoveredShapeFace(null)) {
        scheduler.invalidate('shapeScene')
      }
    }

    const pickMappedFaceAt = (
      clientX: number,
      clientY: number,
    ): ShapeFaceHit | null => {
      const hit = pickShapeFaceAt(clientX, clientY)
      if (hit === null) {
        return null
      }
      const part = documentRef.current.parts.find(
        (candidate) => candidate.id === hit.partId,
      )
      const face = part?.mesh.faces.find(
        (candidate) => candidate.id === hit.faceId,
      )
      return face !== undefined && face.textureId !== null ? hit : null
    }

    const queueHoverPointer = (clientX: number, clientY: number): void => {
      if (hoverQueue.queue({ clientX, clientY })) {
        overlayStats.hoverPointersDropped += 1
      }
      scheduler.invalidate('hover')
    }

    const onHoverPointerMove = (event: PointerEvent): void => {
      if (pointControls.dragging) {
        clearShapeHover()
        return
      }
      if (drag === null && !transformControls.dragging) {
        updateRigHover(event.clientX, event.clientY)
      } else if (rigHoveredId !== null) {
        rigHoveredId = null
        syncRigOverlayNow()
        requestRender()
      }
      if (modeRef.current === 'paint') {
        const blocked =
          drag !== null || transformControls.dragging || pointControls.dragging
        if (blocked) {
          clearShapeHover()
          return
        }
        queueHoverPointer(event.clientX, event.clientY)
        return
      }

      if (
        !canHoverShapeFace({
          shapeMode: modeRef.current === 'shape',
          pointEditing: pointEditingRef.current,
          dragging:
            drag !== null ||
            transformControls.dragging ||
            pointControls.dragging,
        })
      ) {
        clearShapeHover()
        return
      }

      queueHoverPointer(event.clientX, event.clientY)
    }

    const onHoverPointerLeave = (): void => {
      clearShapeHover()
      if (rigHoveredId !== null) {
        rigHoveredId = null
        syncRigOverlayNow()
        requestRender()
      }
    }

    const onPointerMove = (event: PointerEvent): void => {
      if (drag === null || event.pointerId !== drag.pointerId) {
        return
      }

      const deltaX = event.clientX - drag.lastX
      const deltaY = event.clientY - drag.lastY
      drag.lastX = event.clientX
      drag.lastY = event.clientY

      if (drag.mode === 'paint') {
        event.preventDefault()
        const sample = paintSampleAt(event.clientX, event.clientY)
        paintTrace.push({
          kind: 'sample',
          sequence: paintTraceSeq++,
          gestureId: drag.gestureId,
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
          sampled: sample !== null,
          ...(sample === null
            ? {}
            : { faceId: sample.faceId, x: sample.x, y: sample.y }),
        })
        if (sample !== null) {
          onPaintSampleRef.current?.(sample, drag.gestureId)
        }
        return
      }

      if (
        !drag.moved &&
        shiftOrbitThresholdReached(Math.hypot(
          event.clientX - drag.startX,
          event.clientY - drag.startY,
        ))
      ) {
        drag.moved = true
      }

      if (!drag.moved) {
        return
      }

      // X16 trial: screen-plane target drag through the two-bone solver.
      // Preview only stages poses in the host; nothing is committed here.
      if (drag.mode === 'two-bone' && twoBoneSession !== null && twoBonePlane !== null) {
        const rect = renderer.domElement.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) {
          raycaster.setFromCamera(
            new THREE.Vector2(
              ((event.clientX - rect.left) / rect.width) * 2 - 1,
              -((event.clientY - rect.top) / rect.height) * 2 + 1,
            ),
            cameraRig.camera,
          )
          const point = new THREE.Vector3()
          if (raycaster.ray.intersectPlane(twoBonePlane, point) &&
            [point.x, point.y, point.z].every(Number.isFinite)) {
            // Grab-offset: the endpoint keeps its press-time offset from the
            // pointer ray instead of snapping onto the ray.
            const off = twoBoneGrabOffset ?? { x: 0, y: 0, z: 0 }
            const target: Vec3 = { x: point.x + off.x, y: point.y + off.y, z: point.z + off.z }
            const preview = twoBoneSession.move(target)
            onTwoBoneDragPreviewRef.current?.(
              twoBoneDragPayload(twoBoneSession.chain, target, preview, twoBoneSession.capturedFrame, twoBoneSession.capturedClipId, twoBoneSession.capturedRevision),
            )
          }
        }
        return
      }

      // Grabbing a part in object mode orbits the camera once the drag is
      // confirmed (8kv); a sub-threshold release still counts as a click.
      if (drag.mode === 'select' && drag.convertibleToOrbit) {
        drag.mode = 'orbit'
      }

      if (drag.mode === 'orbit' || drag.mode === 'shift-orbit') {
        cameraRig.orbit(deltaX, deltaY)
        notifyCameraView()
        notifyCameraChanged()
        invalidateCamera()
      } else if (drag.mode === 'pan') {
        cameraRig.pan(deltaX, deltaY)
        notifyCameraChanged()
        invalidateCamera()
      } else if (drag.mode === 'look') {
        cameraRig.look(deltaX, deltaY)
        notifyCameraView()
        notifyCameraChanged()
        invalidateCamera()
      }
    }

    const onPointerUp = (event: PointerEvent): void => {
      if (drag === null || event.pointerId !== drag.pointerId) {
        return
      }

      const finished = drag
      const boneSession = finished.mode === 'two-bone' ? twoBoneSession : null
      endDrag()

      // X16 trial: one release outcome — commit once, reject when the
      // solver clamped beyond reach, or cancel with no key written.
      if (finished.mode === 'two-bone') {
        const previewed = boneSession?.hasPreviewed() ?? false
        const outcome = boneSession?.release()
        if (outcome?.kind === 'commit' && boneSession !== null) {
          onTwoBoneDragCommitRef.current?.(
            twoBoneDragPayload(boneSession.chain, outcome.target, outcome.preview, boneSession.capturedFrame, boneSession.capturedClipId, boneSession.capturedRevision),
          )
        } else if (boneSession !== null) {
          onTwoBoneDragCancelRef.current?.(
            twoBoneDragCancelPayload(
              boneSession.chain,
              outcome?.kind === 'reject' ? outcome.reason : 'Two-joint drag cancelled',
              previewed,
            ),
          )
        }
        return
      }

      if (finished.mode === 'paint') {
        paintTrace.push({
          kind: 'end',
          sequence: paintTraceSeq++,
          gestureId: finished.gestureId,
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
        })
        onPaintEndRef.current?.(finished.gestureId)
        return
      }

      if (finished.mode === 'eyedropper') {
        if (!finished.moved) {
          const sample = eyedropSampleAt(finished.startX, finished.startY)
          if (sample !== null) {
            onEyedropRef.current?.(sample)
          }
        }
        return
      }

      if (finished.mode === 'fill') {
        if (!finished.moved) {
          const sample = paintSampleAt(finished.startX, finished.startY)
          if (sample !== null) {
            onFillFaceRef.current?.(sample)
          }
        }
        return
      }

      if (finished.mode === 'shift-orbit') {
        if (finished.moved) return
        if (modeRef.current === 'shape' && !pointEditingRef.current) {
          const hit = pickShapeFaceAt(finished.startX, finished.startY)
          if (hit) onPickShapeRef.current?.(hit.partId, hit.faceId, true)
        } else if (modeRef.current === 'object' || modeRef.current === 'animate') {
          if (finished.rigJointId !== null) {
            onSelectRigJointRef.current?.(finished.rigJointId, true)
          } else if (finished.partId !== null) {
            onSelectRef.current(finished.partId, true)
          }
        }
        return
      }

      if (finished.moved) {
        return
      }

      // X5: stationary right release opens the context menu; crossing the
      // 4px threshold already panned above (finished.moved). Mouse only —
      // pen/touch keep existing behaviour, Shift+right (press-time) keeps pan.
      // Precedence: joint (picked read-only on right-press, MED-2a) > face
      // in shape mode (MED-2b, never collapsed to a part select) > part in
      // object/animate > empty. Paint mode reports scene-only ('empty') so
      // the menu never changes paint-mode selection.
      if (
        finished.button === 2 &&
        resolveRightClickOutcome({
          button: finished.button,
          pointerType: finished.pointerType,
          shiftKey: finished.shiftKey,
          isPrimary: event.isPrimary,
          distance: Math.hypot(event.clientX - finished.startX, event.clientY - finished.startY),
        }) === 'menu' &&
        onContextMenuTargetRef.current !== undefined
      ) {
        const faceHit =
          modeRef.current === 'shape' && finished.rigJointId === null
            ? pickShapeFaceAt(finished.startX, finished.startY)
            : null
        onContextMenuTargetRef.current(
          modeRef.current === 'paint'
            ? { kind: 'empty', id: null }
            : finished.rigJointId !== null
              ? { kind: 'joint', id: finished.rigJointId }
              : faceHit !== null
                ? { kind: 'face', id: faceHit.faceId, partId: faceHit.partId }
                : finished.partId !== null &&
                    (modeRef.current === 'object' || modeRef.current === 'animate')
                  ? { kind: 'part', id: finished.partId }
                  : { kind: 'empty', id: null },
          event.clientX,
          event.clientY,
        )
        return
      }

      // A middle/right-button camera drag that never moved is not a click:
      // it must not clear or change the selection on release (8kv).
      if (finished.button !== 0) {
        return
      }

      // Resolve guides only after the click threshold. A drag over a guide
      // belongs to the camera even when attachment picking is armed.
      if (modeRef.current === 'object' && isSocketPickEligible({
        enabled: onSelectSocketGroupRef.current !== undefined,
        button: finished.button,
        altKey: finished.mode === 'pan',
        partHit: finished.partId !== null,
        rigHit: finished.rigJointId !== null,
      })) {
        const id = pickSocketAt(finished.startX, finished.startY)
        if (id && (socketSelectionEnabledRef.current || !propRootFor(documentRef.current,id))) {
          onSelectSocketGroupRef.current?.(id)
          return
        }
      }

      if (modeRef.current === 'shape') {
        if (finished.mode === 'select') {
          const hit = pickShapeFaceAt(finished.startX, finished.startY)
          if (hit !== null) {
            onPickShapeRef.current?.(
              hit.partId,
              hit.faceId,
              finished.additive,
            )
          } else {
            onPickShapeRef.current?.(null, null, finished.additive)
          }
        } else if (finished.mode === 'orbit') {
          onPickShapeRef.current?.(null, null, finished.additive)
        }
        return
      }

      if (finished.mode === 'select') {
        if (finished.rigJointId !== null) {
          const handler = onSelectRigJointRef.current
          if (handler !== undefined) {
            handler(finished.rigJointId, finished.additive)
          } else {
            onSelectRef.current(finished.rigJointId, finished.additive)
          }
          return
        }
        onSelectRef.current(finished.partId, finished.additive)
        // X5: second plain click on the same part drills into Edit parts.
        // First click kept select-only semantics; no edit transaction here.
        if (modeRef.current === 'object' && finished.partId !== null && !finished.additive) {
          if (resolveDoubleActivation(lastLeftClick, finished.partId, event.timeStamp)) {
            onDoubleActivatePartRef.current?.(finished.partId)
            lastLeftClick = null
          } else {
            lastLeftClick = { id: finished.partId, time: event.timeStamp }
          }
        }
      } else if (finished.mode === 'orbit') {
        lastLeftClick = null
        onSelectRef.current(null, finished.additive)
      }
    }

    const onPointerCancel = (event: PointerEvent): void => {
      if (drag === null || event.pointerId !== drag.pointerId) {
        return
      }
      const finished = drag
      const boneSession = finished.mode === 'two-bone' ? twoBoneSession : null
      endDrag()
      if (finished.mode === 'two-bone') {
        const previewed = boneSession?.hasPreviewed() ?? false
        boneSession?.cancel()
        if (boneSession !== null) {
          onTwoBoneDragCancelRef.current?.(
            twoBoneDragCancelPayload(boneSession.chain, 'Two-joint drag cancelled', previewed),
          )
        }
        return
      }
      if (finished.mode === 'paint') {
        paintTrace.push({
          kind: 'cancel',
          sequence: paintTraceSeq++,
          gestureId: finished.gestureId,
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
        })
        onPaintCancelRef.current?.(finished.gestureId)
      }
    }

    const onPointerDown = (event: PointerEvent, reservedShift = false): void => {
      // X5/MED-4: canvas presses focus the host so Shift+F10 routes here;
      // focus() is side-effect-free for drags already in flight.
      try { host.focus({ preventScroll: true }) } catch { /* host detached */ }
      // Pinch entry (8kv): a second touch during a touch orbit/pan drag
      // takes over as a pinch instead of being dropped. Tool and gizmo
      // drags never convert — their pointer keeps the drag.
      if (
        pinch === null &&
        drag !== null &&
        (drag.mode === 'orbit' ||
          drag.mode === 'pan' ||
          drag.mode === 'look') &&
        drag.pointerType === 'touch' &&
        event.pointerType === 'touch' &&
        event.isPrimary === false
      ) {
        clearShapeHover()
        const firstId = drag.pointerId
        const firstX = drag.lastX
        const firstY = drag.lastY
        endDrag()
        event.preventDefault()
        renderer.domElement.setPointerCapture(event.pointerId)
        renderer.domElement.style.cursor = 'grabbing'
        pinch = {
          firstId,
          secondId: event.pointerId,
          firstX,
          firstY,
          secondX: event.clientX,
          secondY: event.clientY,
          previous: pinchPose(firstX, firstY, event.clientX, event.clientY),
        }
        window.addEventListener('pointermove', onPinchMove)
        window.addEventListener('pointerup', onPinchEnd)
        window.addEventListener('pointercancel', onPinchEnd)
        return
      }

      if (
        drag !== null ||
        pinch !== null ||
        event.isPrimary === false ||
        transformControls.dragging ||
        pointControls.dragging
      ) {
        return
      }

      if (reservedShift) {
        const rigHit = pickRigAt(event.clientX, event.clientY)
        const partId = rigHit === null ? pickPartAt(event.clientX, event.clientY) : null
        drag = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          lastX: event.clientX,
          lastY: event.clientY,
          mode: 'shift-orbit',
          partId,
          rigJointId: rigHit?.jointId ?? null,
          additive: true,
          moved: false,
          pointerType: event.pointerType,
          convertibleToOrbit: false,
          button: event.button,
          shiftKey: event.shiftKey,
        }
        event.preventDefault()
        renderer.domElement.setPointerCapture(event.pointerId)
        renderer.domElement.style.cursor = 'grabbing'
        window.addEventListener('pointermove', onPointerMove)
        window.addEventListener('pointerup', onPointerUp)
        window.addEventListener('pointercancel', onPointerCancel)
        renderer.domElement.addEventListener('lostpointercapture', onPointerCancel)
        return
      }

      clearShapeHover()
      // FL8.5 picked orbit pivot: one left click on a surface chooses the
      // pivot without changing selection or starting a drag.
      if (pivotPickArmed && event.button === 0 && !event.altKey) {
        event.preventDefault()
        const picked = pickSurfacePointAt(event.clientX, event.clientY)
        if (picked !== null) {
          cameraRig.setOrbitPivot(picked.point)
          setPivotPickArmed(false)
          onOrbitPivotPickRef.current?.(picked.point, picked.partId)
          notifyCameraChanged()
          invalidateCamera()
        } else {
          setPivotPickArmed(false)
          onOrbitPivotPickRef.current?.(null, null)
        }
        return
      }
      // FL8.6 camera helper mode: a frustum/aim line click selects that
      // saved camera and never starts an orbit or changes part selection.
      if (
        event.button === 0 &&
        !event.altKey &&
        currentOverlayVisibility().helpers &&
        cameraHelpersRef.current?.cameraMode === true
      ) {
        const helperCameraId = pickCameraHelperAt(event.clientX, event.clientY)
        if (helperCameraId !== null) {
          event.preventDefault()
          cameraHelpersRef.current.onSelectCamera?.(helperCameraId)
          return
        }
      }
      // Plain left click (no Alt): the only press that may select via the
      // marker/socket shortcuts below. Camera buttons (middle/right/Alt)
      // fall through to the gesture resolver and never select on press.
      const clickButton = event.button === 0 && !event.altKey
      // L04: a marker click selects only the point (model selection is
      // preserved) and never starts orbit/pick. Gizmo handle hits were
      // already claimed above via pointControls.dragging.
      if (modeRef.current === 'object' && clickButton) {
        const pointLightId = pickPointMarkerAt(event.clientX, event.clientY)
        if (pointLightId !== null) {
          event.preventDefault()
          selectPointLight(pointLightId)
          return
        }
      }
      // vxdf.7: active gizmos/camera buttons are already excluded above or
      // by resolveCameraDrag below. Eligible rig controls in Animate win over
      // mesh/shape/paint hits; outside Animate no rig target is returned.
      const rigHit =
        clickButton || (event.button === 2 && event.pointerType === 'mouse')
          ? pickRigAt(event.clientX, event.clientY)
          : null
      const partId =
        rigHit === null ? pickPartAt(event.clientX, event.clientY) : null
      // X16 trial: endpoint drag in Pose (animateTool is only non-null in
      // the Pose submode). Ineligible chains fall through to the existing
      // select/camera routing unchanged; Shift-orbit was already reserved
      // by the capture handler above and never reaches this branch.
      if (
        clickButton &&
        rigHit !== null &&
        modeRef.current === 'animate' &&
        animateToolRef.current !== null &&
        onTwoBoneDragPreviewRef.current !== undefined &&
        onTwoBoneDragCommitRef.current !== undefined &&
        twoBoneDragContextRef.current !== null &&
        !twoBoneDragContextRef.current.playing
      ) {
        const model = buildRigDisplay(documentRef.current, {
          poseOverrides: poseOverridesRef.current,
        })
        const resolution = resolveTwoBoneDragChain({
          document: documentRef.current,
          model,
          tipJointId: rigHit.jointId,
          poseSubmode: true,
          lockedJointIds: rigLockedJointIdsRef.current,
          poseOverrides: poseOverridesRef.current,
        })
        if (resolution.ok) {
          const chain = resolution.chain
          const dragContext = twoBoneDragContextRef.current!
          twoBoneSession = createTwoBoneDragSession(chain, dragContext.frame, dragContext.clipId, dragContext.revision)
          const normal = cameraRig.camera.getWorldDirection(new THREE.Vector3())
          twoBonePlane = new THREE.Plane().setFromNormalAndCoplanarPoint(
            normal,
            new THREE.Vector3(chain.tip.x, chain.tip.y, chain.tip.z),
          )
          // Grab-offset between the tip and the press ray ∩ plane.
          twoBoneGrabOffset = { x: 0, y: 0, z: 0 }
          const pressRect = renderer.domElement.getBoundingClientRect()
          if (pressRect.width > 0 && pressRect.height > 0) {
            raycaster.setFromCamera(
              new THREE.Vector2(
                ((event.clientX - pressRect.left) / pressRect.width) * 2 - 1,
                -((event.clientY - pressRect.top) / pressRect.height) * 2 + 1,
              ),
              cameraRig.camera,
            )
            const pressPoint = new THREE.Vector3()
            if (raycaster.ray.intersectPlane(twoBonePlane, pressPoint) &&
              [pressPoint.x, pressPoint.y, pressPoint.z].every(Number.isFinite)) {
              twoBoneGrabOffset = {
                x: chain.tip.x - pressPoint.x,
                y: chain.tip.y - pressPoint.y,
                z: chain.tip.z - pressPoint.z,
              }
            }
          }
          drag = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            lastX: event.clientX,
            lastY: event.clientY,
            mode: 'two-bone',
            partId: null,
            rigJointId: chain.tipId,
            additive: false,
            moved: false,
            pointerType: event.pointerType,
            convertibleToOrbit: false,
            button: event.button,
            shiftKey: event.shiftKey,
          }
          twoBoneEscapeHandler = (escapeEvent: KeyboardEvent): void => {
            if (
              escapeEvent.key !== 'Escape' ||
              escapeEvent.defaultPrevented ||
              drag?.mode !== 'two-bone'
            ) {
              return
            }
            escapeEvent.preventDefault()
            const session = twoBoneSession
            const previewed = session?.hasPreviewed() ?? false
            endDrag()
            session?.cancel()
            if (session !== null) {
              onTwoBoneDragCancelRef.current?.(
                twoBoneDragCancelPayload(session.chain, 'Two-joint drag cancelled', previewed),
              )
            }
          }
          event.preventDefault()
          renderer.domElement.setPointerCapture(event.pointerId)
          renderer.domElement.style.cursor = 'move'
          window.addEventListener('keydown', twoBoneEscapeHandler)
          window.addEventListener('pointermove', onPointerMove)
          window.addEventListener('pointerup', onPointerUp)
          window.addEventListener('pointercancel', onPointerCancel)
          renderer.domElement.addEventListener('lostpointercapture', onPointerCancel)
          onSelectRigJointRef.current?.(chain.tipId, false)
          return
        }
      }
      const eyedropper =
        modeRef.current === 'paint' &&
        paintToolRef.current === 'eyedropper' &&
        onEyedropRef.current !== undefined
      const fill =
        modeRef.current === 'paint' &&
        paintToolRef.current === 'fill' &&
        onFillFaceRef.current !== undefined
      const lineOrRectangle =
        modeRef.current === 'paint' &&
        (paintToolRef.current === 'line' ||
          paintToolRef.current === 'rectangle')
      const paintSample =
        modeRef.current === 'paint' &&
        !eyedropper &&
        !fill &&
        !lineOrRectangle &&
        onPaintStartRef.current !== undefined
          ? paintSampleAt(event.clientX, event.clientY)
          : null
      const eyedropSample = eyedropper
        ? eyedropSampleAt(event.clientX, event.clientY)
        : null
      const fillSample = fill
        ? paintSampleAt(event.clientX, event.clientY)
        : null
      // Camera buttons (middle/right/Alt) win over a tool sample under the
      // pointer via the resolver; a claimed tool sample on a plain left
      // press runs the tool drag as before (see cameraGesture.ts).
      const cameraGesture = resolveCameraDrag({
        button: event.button,
        altKey: event.altKey,
        pointerType: event.pointerType,
        interactionMode: interactionModeRef.current,
        editorMode: modeRef.current,
        partHit: partId !== null || rigHit !== null,
        toolClaimed:
          eyedropSample !== null ||
          fillSample !== null ||
          paintSample !== null,
        gizmoDragging: transformControls.dragging || pointControls.dragging,
        // Both already excluded by the guard at the top of onPointerDown.
        dragActive: false,
        isPrimary: true,
      })
      const toolMode: DragState['mode'] | null =
        event.button !== 0
          ? null
          : eyedropSample !== null
            ? 'eyedropper'
            : fillSample !== null
              ? 'fill'
              : paintSample !== null
                ? 'paint'
                : null
      const mode: DragState['mode'] | null = cameraGesture ?? toolMode
      if (mode === null) {
        return
      }

      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        mode,
        partId,
        rigJointId: rigHit === null ? null : rigHit.jointId,
        additive: event.shiftKey && !pointEditingRef.current,
        moved: false,
        pointerType: event.pointerType,
        convertibleToOrbit:
          mode === 'select' && selectDragConvertsToOrbit(modeRef.current),
        button: event.button,
        shiftKey: event.shiftKey,
      }

      if (mode === 'eyedropper') {
        event.preventDefault()
        renderer.domElement.setPointerCapture(event.pointerId)
        renderer.domElement.style.cursor = 'copy'
      } else if (mode === 'fill') {
        event.preventDefault()
        renderer.domElement.setPointerCapture(event.pointerId)
        renderer.domElement.style.cursor = 'cell'
      } else if (mode === 'paint' && paintSample !== null) {
        event.preventDefault()
        renderer.domElement.setPointerCapture(event.pointerId)
        renderer.domElement.style.cursor = 'crosshair'
        const gestureId = onPaintStartRef.current?.(paintSample) ?? undefined
        drag.gestureId = gestureId
        paintTrace.push({
          kind: 'start',
          sequence: paintTraceSeq++,
          gestureId,
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
          faceId: paintSample.faceId,
          x: paintSample.x,
          y: paintSample.y,
        })
      } else if (mode === 'orbit' || mode === 'pan' || mode === 'look') {
        event.preventDefault()
        renderer.domElement.setPointerCapture(event.pointerId)
        renderer.domElement.style.cursor = 'grabbing'
      }

      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerUp)
      window.addEventListener('pointercancel', onPointerCancel)
      if (mode === 'select') renderer.domElement.setPointerCapture(event.pointerId)
      renderer.domElement.addEventListener('lostpointercapture', onPointerCancel)
    }

    // Right-drag pans (8kv): the context menu must never appear over the
    // canvas, and middle-drag must not start browser autoscroll. The
    // companion pointerdown still runs the camera drag.
    const onContextMenu = (event: Event): void => {
      event.preventDefault()
    }

    const onShiftOrbitCapture = (event: PointerEvent): void => {
      if (!isShiftOrbitTarget(event.composedPath(), event.shiftKey, event.button)) return
      if (drag !== null || pinch !== null || event.isPrimary === false) return
      event.preventDefault()
      event.stopImmediatePropagation()
      onPointerDown(event, true)
    }

    const onMouseDown = (event: MouseEvent): void => {
      if (event.button === 1) {
        event.preventDefault()
      }
    }

    const onWheel = (event: WheelEvent): void => {
      if (pointControls.dragging) return
      event.preventDefault()
      const scale =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
      cameraRig.zoom(event.deltaY * scale)
      notifyCameraChanged()
      invalidateCamera()
    }

    const focusSelectionNow = (): void => {
      const groupId = selectedGroupIdRef.current
      const groupPartIds =
        groupId === null
          ? []
          : collectGroupPartIds(documentRef.current, groupId)
      const partIds = frameSelectionPartIds({
        groupId,
        groupPartIds,
        selectedPartIds: selectedPartIdsRef.current,
        primaryPartId: selectedPartIdRef.current,
      })
      let box = combinePartBounds(partIds, (partId) =>
        documentScene.getPartWorldBounds(partId),
      )
      // X2/F2: a hidden/empty selection of any kind (incl. a selected group)
      // falls back to the visible scene bounds; with no geometry at all the
      // camera stays untouched — frame(null) would reset target/pivot to origin.
      if (box === null && documentScene.root.children.length > 0) {
        box = documentScene.visibleBounds()
      }
      if (box === null || box.isEmpty()) {
        return
      }
      cameraRig.frame(box)
      notifyCameraChanged()
      invalidateCamera()
    }

    // X4: read-only union bounds of the visible selection targets.
    const getSelectionBoundsNow = (): SnapBounds | null => {
      const groupId = selectedGroupIdRef.current
      const groupPartIds =
        groupId === null
          ? []
          : collectGroupPartIds(documentRef.current, groupId)
      const partIds = frameSelectionPartIds({
        groupId,
        groupPartIds,
        selectedPartIds: selectedPartIdsRef.current,
        primaryPartId: selectedPartIdRef.current,
      })
      const box = combinePartBounds(partIds, (partId) =>
        documentScene.getPartWorldBounds(partId),
      )
      if (box === null || box.isEmpty()) return null
      return {
        min: { x: box.min.x, y: box.min.y, z: box.min.z },
        max: { x: box.max.x, y: box.max.y, z: box.max.z },
      }
    }

    const isTextInputTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false
      const tag = target.tagName
      return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target.isContentEditable
      )
    }
    const heldFlyKeys = new Set<string>()
    let flyTimerHandle: number | null = null
    let flyLastTimestamp: number | null = null
    const stopFlyLoop = (): void => {
      if (flyTimerHandle !== null) {
        window.clearInterval(flyTimerHandle)
        flyTimerHandle = null
      }
      flyLastTimestamp = null
    }
    const stopFlyMotion = (): void => {
      heldFlyKeys.clear()
      stopFlyLoop()
    }
    const isCameraInteractionActive = (): boolean =>
      drag !== null ||
      pinch !== null ||
      transformControls.dragging ||
      pointControls.dragging
    const isEscapePreviewActive = (): boolean =>
      isCameraInteractionActive() || pivotPickArmed
    const flyKeyboardBlocked = (): boolean =>
      cameraNavigationEnabledRef.current === false ||
      isCameraInteractionActive()
    const tickFly = (): void => {
      const movement = flyMovementFromKeys(heldFlyKeys)
      const moving =
        movement.forward !== 0 || movement.right !== 0 || movement.up !== 0
      if (
        !moving ||
        interactionModeRef.current !== 'fly' ||
        flyKeyboardBlocked()
      ) {
        stopFlyMotion()
        return
      }
      const now = performance.now()
      const deltaSeconds =
        flyLastTimestamp === null
          ? 0
          : Math.min(Math.max((now - flyLastTimestamp) / 1000, 0), 0.1)
      flyLastTimestamp = now
      if (deltaSeconds > 0) {
        cameraRig.fly(
          movement.forward,
          movement.right,
          movement.up,
          deltaSeconds,
        )
        notifyCameraChanged()
        invalidateCamera()
      }
    }
    const scheduleFlyLoop = (): void => {
      if (flyTimerHandle !== null) return
      flyLastTimestamp = performance.now()
      flyTimerHandle = window.setInterval(tickFly, 16)
    }
    const onCameraKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      const activeDrag = isCameraInteractionActive()
      if (event.key === 'Escape' && pivotPickArmed) {
        if (
          isTextInputTarget(event.target) ||
          cameraNavigationEnabledRef.current === false ||
          activeDrag
        ) {
          return
        }
        event.preventDefault()
        setPivotPickArmed(false)
        onOrbitPivotPickRef.current?.(null, null)
        return
      }
      const command = resolveCameraKeyCommand({
        code: event.code,
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        textFocused: isTextInputTarget(event.target),
        dialogOpen:
          cameraNavigationEnabledRef.current === false || activeDrag,
        activeDrag,
        editing: false,
        editorMode: modeRef.current,
        interactionMode: interactionModeRef.current,
      })
      if (command === null) return
      event.preventDefault()
      if (command.kind === 'move') {
        heldFlyKeys.add(command.code)
        scheduleFlyLoop()
      } else if (command.kind === 'speed') {
        cameraRig.adjustMoveSpeed(command.direction)
        notifyCameraSpeed()
        notifyCameraChanged()
        invalidateCamera()
      } else if (command.kind === 'focus') {
        focusSelectionNow()
      }
    }
    const onCameraKeyUp = (event: KeyboardEvent): void => {
      heldFlyKeys.delete(event.code)
      if (heldFlyKeys.size === 0) stopFlyLoop()
    }
    const onCameraWindowBlur = (): void => {
      stopFlyMotion()
      // X16 repair (MAJOR 3): a blur mid two-bone drag routes through the
      // same scoped cancel exactly once (endDrag nulls the session, so a
      // second blur / late pointerup cannot re-fire it).
      if (drag?.mode === 'two-bone') {
        const blurCancel = twoBoneBlurCancel(twoBoneSession)
        endDrag()
        if (blurCancel !== null) onTwoBoneDragCancelRef.current?.(blurCancel)
      } else if (drag && drag.mode !== 'paint') endDrag()
      if (pivotPickArmed) {
        setPivotPickArmed(false)
        onOrbitPivotPickRef.current?.(null, null)
      }
    }
    const onCameraVisibilityChange = (): void => {
      if (window.document.visibilityState === 'hidden') {
        cancelRecovery()
        onCameraWindowBlur()
        playbackFrames = []
        lastPlaybackKey = ''
        playbackDiagnosticsRef.current?.reset('hidden')
      } else if (isWebglContextLost()) {
        scheduleRecovery()
      } else {
        requestRender()
      }
    }
    window.addEventListener('keydown', onCameraKeyDown)
    window.addEventListener('keyup', onCameraKeyUp)
    window.addEventListener('blur', onCameraWindowBlur)
    window.document.addEventListener(
      'visibilitychange',
      onCameraVisibilityChange,
    )

    let lastPivotKey: string | null = null
    const updateTransformPivotNow = (): void => {
      if (attachedNodeId === null) {
        if (lastPivotKey === null) {
          return
        }
        lastPivotKey = null
        if (host.dataset.transformPivot !== '') {
          host.dataset.transformPivot = ''
          overlayStats.pivotWrites += 1
        }
        return
      }
      const camera = cameraRig.camera
      const key = pivotDisplayCacheKey({
        nodeId: attachedNodeId,
        viewportWidth: host.clientWidth,
        viewportHeight: host.clientHeight,
        proxyWorldPosition: {
          x: transformProxy.position.x,
          y: transformProxy.position.y,
          z: transformProxy.position.z,
        },
        cameraViewMatrix: camera.matrixWorldInverse.elements,
        cameraProjectionMatrix: camera.projectionMatrix.elements,
      })
      if (key === lastPivotKey) {
        overlayStats.pivotCacheHits += 1
        return
      }
      lastPivotKey = key
      overlayStats.pivotComputations += 1
      const projected = transformProxy.position
        .clone()
        .project(camera)
      const next = `${(
        (projected.x * 0.5 + 0.5) *
        host.clientWidth
      ).toFixed(1)},${(
        (-projected.y * 0.5 + 0.5) *
        host.clientHeight
      ).toFixed(1)}`
      if (host.dataset.transformPivot !== next) {
        host.dataset.transformPivot = next
        overlayStats.pivotWrites += 1
      }
    }

    const syncViewportDisplayNow = (): void => {
      const overlays = currentOverlayVisibility()
      grid.visible = overlays.grid
      // O1: reveal forces a fresh reconcile when poses moved while masked.
      if (overlays.selection) {
        if (selectionReconciler.revealIfStale()) {
          host.dataset.selectionOutlinePartIds =
            selectionReconciler.outlinedPartIds.join(',')
        }
        contactReconciler.revealIfStale()
      }
      selectionReconciler.setGroupVisible(overlays.selection)
      contactReconciler.setGroupVisible(overlays.selection)
      shapeGroup.visible = overlays.selection
      motionReviewGroup.visible = overlays.motion
      documentScene.guidesRoot.visible = overlays.helpers
      applyShapeOverlayNow()
      syncTransform()
      syncPointLightGizmo()
      syncCameraHelpers()
      syncRigOverlayNow()
      updateOrbitPivotIndicatorNow()
      xrayOverride.sync(
        documentScene.root,
        overlays.xray &&
          viewportDisplayRef.current.meshMode !== 'wireframe',
      )
      requestRender()
    }

    flushFrame = (flags): void => {
      if (disposed) {
        return
      }
      overlayStats.frameCount += 1
      let renderDirty = flags.has('render')
      let shapeSceneDirty = flags.has('shapeScene')
      if (flags.has('hover')) {
        const pending = hoverQueue.take()
        if (pending !== null) {
          overlayStats.hoverPointersProcessed += 1
          const blocked =
            drag !== null ||
            transformControls.dragging ||
            pointControls.dragging
          let next: ShapeFaceHit | null = null
          if (modeRef.current === 'paint') {
            if (!blocked) {
              next = pickMappedFaceAt(pending.clientX, pending.clientY)
            }
          } else if (
            canHoverShapeFace({
              shapeMode: modeRef.current === 'shape',
              pointEditing: pointEditingRef.current,
              dragging: blocked,
            })
          ) {
            next = pickShapeFaceAt(pending.clientX, pending.clientY)
          }
          if (setHoveredShapeFace(next)) {
            shapeSceneDirty = true
          }
        }
      }
      if (disposed) {
        return
      }
      if (shapeSceneDirty) {
        if (applyShapeSceneNow()) {
          renderDirty = true
          overlayStats.shapeSceneRebuilds += 1
        }
      }
      if (flags.has('overlay')) {
        applyShapeOverlayNow()
      }
      if (flags.has('pivot')) {
        updateTransformPivotNow()
      }
      updateOrbitPivotIndicatorNow()
      updateCameraHelperOverlayNow()
      if (renderDirty && !disposed) {
        syncLightingFrame()
        if (isWebglContextLost()) {
          // The context can be lost before the canvas event is delivered.
          if (!webglContextLost) scheduleRecovery()
        } else {
          renderer.info.reset()
          // 3.29: sync the sky background pass with this frame's actual
          // camera and clear colour. Inactive under the default 'clear'
          // policy (no GL calls, no mesh visibility change).
          documentScene.syncOrderedFogBackground(
            cameraRig.camera,
            currentClear.color,
            currentClear.alpha,
          )
          playbackDiagnosticsRef.current?.mark('drawStart', diagSeq())
          const displayFrame = renderViewportDisplayFrame({
            renderer,
            scene,
            camera: cameraRig.camera,
            modelRoot: documentScene.root,
            overlayRoot: modelDisplay.root,
            display: viewportDisplayRef.current,
            depthMaterial: modelDisplay.depthMaterial,
            xrayOverride,
          })
          const completedMonotonicMs = performance.now()
          playbackDiagnosticsRef.current?.mark('drawReturn', diagSeq(), completedMonotonicMs)
          // F1 B2: detect segment transition BEFORE completing this frame so
          // the boundary frame is retained as the new segment's first entry;
          // paused steady-state frames are not recorded/reset again.
          const diagActive = playbackActiveRef.current
            && animationSampleRef.current !== null
            && window.document.visibilityState !== 'hidden'
          const diagTransition = playbackDiagnosticsRef.current?.prepareSegment({
            continuityKey: currentPlaybackKey(),
            active: diagActive,
            sequence: diagSeq(),
          }) ?? false
          if (diagActive || diagTransition) {
            playbackDiagnosticsRef.current?.completeRender(
              diagSeq(),
              animationSampleRef.current === null
                ? { clipId: null, frame: null }
                : { clipId: animationSampleRef.current.clipId, frame: animationSampleRef.current.frame },
              completedMonotonicMs,
            )
          }
          referenceRef.current?.sync(cameraRig.camera, host.clientWidth, host.clientHeight)
          const renderedPasses = displayFrame.passes
          completedFrameCount += 1
          try {
            const animationSample = animationSampleRef.current
            lastFrameReceipt = createViewportFrameReceipt({
              frame: completedFrameCount,
              timestamp: Date.now(),
              revision: documentRevisionRef.current,
              generation: projectGenerationRef.current,
              viewport: {
                cssWidth: host.clientWidth,
                cssHeight: host.clientHeight,
                pixelRatio: renderer.getPixelRatio(),
                bufferWidth: renderer.domElement.width,
                bufferHeight: renderer.domElement.height,
              },
              camera: {
                view: cameraRig.view,
                pose: cameraRig.getCameraState(),
              },
              animation:
                animationSample === null
                  ? null
                  : {
                      clipId: animationSample.clipId,
                      frame: animationSample.frame,
                    },
              pass: { passes: renderedPasses },
              counters: {
                calls: renderer.info.render.calls,
                triangles: renderer.info.render.triangles,
                lines: renderer.info.render.lines,
                points: renderer.info.render.points,
              },
            })
            const playbackActive = playbackActiveRef.current && animationSample !== null && window.document.visibilityState !== 'hidden'
            if (!playbackActive) {
              playbackFrames = []
              lastPlaybackKey = ''
            } else {
              const width = host.clientWidth
              const height = host.clientHeight
              const key = currentPlaybackKey()
              if (key !== lastPlaybackKey) playbackFrames = []
              lastPlaybackKey = key
              const monotonicMs = completedMonotonicMs
              playbackFrames.push({
                monotonicMs,
                revision: documentRevisionRef.current,
                generation: projectGenerationRef.current,
                clipId: animationSample.clipId,
                frame: animationSample.frame,
                calls: renderer.info.render.calls,
                triangles: renderer.info.render.triangles,
                viewportWidth: width,
                viewportHeight: height,
              })
              const cutoff = monotonicMs - 5000
              while (playbackFrames.length > 512 ||
                (playbackFrames.length > 0 && playbackFrames[0].monotonicMs < cutoff)) {
                playbackFrames.shift()
              }
            }
          } catch {
            // Keep the previous immutable receipt when capture fails; the
            // query reports stale/transient instead of invented numbers.
          }
        }
      }
    }

    window.addEventListener('pointerdown', onShiftOrbitCapture, true)
    renderer.domElement.addEventListener('pointerdown', onPointerDown)
    renderer.domElement.addEventListener('pointermove', onHoverPointerMove)
    renderer.domElement.addEventListener('pointerleave', onHoverPointerLeave)
    renderer.domElement.addEventListener('wheel', onWheel, { passive: false })
    renderer.domElement.addEventListener('contextmenu', onContextMenu)
    renderer.domElement.addEventListener('mousedown', onMouseDown)

    runtimeRef.current = {
      renderer,
      scene,
      cameraRig,
      documentScene,
      requestRender,
      invalidateCamera,
      invalidateOccluders,
      setSelection,
      setIntersectionHighlight,
      refreshSelectionPose,
      refreshIntersectionHighlightPose,
      syncTransform,
      syncPointLightGizmo,
      syncPointLightPreview,
      syncShapeScene,
      syncShapeOverlay,
      setMotionReview,
      clearShapeHover,
      setDitheredLighting(enabled: boolean): void {
        documentScene.setDitheredLightingEnabled(enabled)
        requestRender()
      },
      setContinuousLighting(enabled: boolean): void {
        documentScene.setContinuousLightingEnabled(enabled)
        requestRender()
      },
      setVertexSnap(enabled: boolean): void {
        documentScene.setVertexSnapEnabled(enabled)
        requestRender()
      },
      setBackground(background): void {
        currentBackground = background
        currentClear = resolveClearColor(background)
        applyClearColor(renderer, background)
        requestRender()
      },
      setOutlines(enabled: boolean): void {
        documentScene.setOutlinesEnabled(enabled)
        requestRender()
      },
      focusSelection: focusSelectionNow,
      beginOrbitPivotPick(): void {
        setPivotPickArmed(true)
      },
      cancelOrbitPivotPick(): void {
        if (pivotPickArmed) {
          setPivotPickArmed(false)
        }
      },
      isOrbitPivotPickArmed(): boolean {
        return pivotPickArmed
      },
      stopFlyMotion,
      isCameraInteractionActive,
      isEscapePreviewActive,
      syncCameraHelpers,
      syncModelDisplay: syncModelDisplayNow,
      syncViewportDisplay: syncViewportDisplayNow,
      syncRigOverlay: syncRigOverlayNow,
      restoreXrayMaterials(): void {
        xrayOverride.restore()
      },
      getSelectionBounds: getSelectionBoundsNow,
    }
    setMotionReview(props.motionReview ?? null)
    syncViewportDisplayNow()

    // Initial frame is intentionally lazy too: mount effects mark the exact
    // slices they need, and any invalidation raised from here coalesces into
    // one scheduled frame.
    scheduler.invalidate('render', 'pivot', 'overlay', 'shapeScene')

    return () => {
      disposed = true
      cancelRecovery()
      stopFlyMotion()
      window.removeEventListener('keydown', onCameraKeyDown)
      window.removeEventListener('keyup', onCameraKeyUp)
      window.removeEventListener('blur', onCameraWindowBlur)
      window.document.removeEventListener(
        'visibilitychange',
        onCameraVisibilityChange,
      )
      setPivotPickArmed(false)
      if (orbitPivotIndicator.parentNode === host) {
        host.removeChild(orbitPivotIndicator)
      }
      endPinch()
      endDrag()
      for (const cleanup of [...activeHandleCleanups]) cleanup()
      activeHandleCleanups.clear()
      resizeObserver.disconnect()
      window.removeEventListener('resize', resize)
      dprQuery?.removeEventListener('change', onDprChange)
      dprQuery = null
      scheduler.dispose()
      flushFrame = () => {}
      viewportStatsRef.current = null
      renderer.domElement.removeEventListener(
        'webglcontextlost',
        onWebglContextLost,
      )
      renderer.domElement.removeEventListener(
        'webglcontextrestored',
        onWebglContextRestored,
      )
      occlusionCache.clear()
      hoverQueue.clear()
      if (debugTarget.__lowpolyL5j1ViewportDebug === debugHook) {
        delete debugTarget.__lowpolyL5j1ViewportDebug
      }

      renderer.domElement.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerdown', onShiftOrbitCapture, true)
      renderer.domElement.removeEventListener(
        'pointermove',
        onHoverPointerMove,
      )
      renderer.domElement.removeEventListener(
        'pointerleave',
        onHoverPointerLeave,
      )
      renderer.domElement.removeEventListener('wheel', onWheel)
      renderer.domElement.removeEventListener('contextmenu', onContextMenu)
      renderer.domElement.removeEventListener('mousedown', onMouseDown)

      transformControls.removeEventListener(
        'objectChange',
        onTransformObjectChange,
      )
      transformControls.removeEventListener(
        'dragging-changed',
        onTransformDraggingChanged,
      )
      removeMultiCancelListeners()
      removeSingleCancelListeners()
      transformControls.dispose()
      scene.remove(transformHelper)
      scene.remove(transformProxy)

      detachPointCancelListeners?.()
      detachPointCancelListeners = null
      pointDrag.dispose()
      pointControls.removeEventListener(
        'objectChange',
        onPointObjectChange,
      )
      pointControls.removeEventListener(
        'dragging-changed',
        onPointDraggingChanged,
      )
      pointControls.dispose()
      scene.remove(pointHelper)
      pointOverlay.dispose()
      scene.remove(pointOverlay.group)

      clearSelection()
      clearIntersectionHighlight()
      clearShapeScene()
      clearMotionReview()
      scene.remove(motionReviewGroup)
      disposeCameraHelpers()
      scene.remove(shapeGroup)
      xrayOverride.restore()
      modelDisplay.dispose()
      scene.remove(modelDisplay.root)
      disposeRigOverlay()
      if (shapeOverlay.parentNode === host) {
        host.removeChild(shapeOverlay)
      }
      documentScene.dispose()
      scene.remove(documentScene.root)
      scene.remove(documentScene.guidesRoot)
      scene.remove(documentScene.outlineRoot)
      scene.remove(documentScene.particleRoot)

      grid.geometry.dispose()
      grid.material.dispose()
      scene.remove(grid)

      renderer.dispose()
      if (!isWebglContextLost()) renderer.forceContextLoss()
      if (renderer.domElement.parentNode === host) {
        host.removeChild(renderer.domElement)
      }
      scene.clear()
      playbackDiagnosticsRef.current?.reset('renderer')
      runtimeRef.current = null
    }
    // Changing antialias or the recovery generation recreates the renderer with
    // a fresh context. The camera rig ref survives; the document-sync
    // effect below re-pushes scene/selection/overlays from props.
  }, [antialiasKey])

  // Structural sync (lowpoly-modler-5sr.5): the ONLY effect that pushes
  // the document through DocumentScene.sync. It runs on genuine scene
  // inputs — the document itself (including geometry/texture previews,
  // which arrive as previewOverrides or a preview document), visibility,
  // outlines and texture overrides — plus antialiasKey so a freshly
  // recreated renderer receives the current scene. Selection, hover,
  // tools and snapping have their own effects below and never reach this
  // path. The dependent effects run after this one in declaration order
  // and re-run on their document/antialias deps, so selection helpers,
  // gizmos and overlays are rebuilt from the new objects before redraw.
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }

    runtime.documentScene.setHiddenPartIds(props.hiddenPartIds)
    runtime.documentScene.setOutlinesEnabled(props.outlines ?? false)
    runtime.documentScene.setPreviewOverrides(
      props.previewOverrides ?? new Map(),
    )
    // X-Ray ghosts live viewport materials only between frames; restore
    // them before any structural rebuild so batching never sees ghost flags.
    runtime.restoreXrayMaterials()
    playbackDiagnosticsRef.current?.mark('structuralSync', diagSeq())
    runtime.documentScene.sync(props.document, effectivePoseOverrides, lightSample)
    structuralPoseRef.current = {
      document: props.document,
      poseOverrides: effectivePoseOverrides,
      antialiasKey,
      lightKey: lightSampleKey,
    }
    runtime.cameraRig.setSceneBounds(runtime.documentScene.visibleBounds())
    playbackDiagnosticsRef.current?.mark('bounds', diagSeq())
    runtime.invalidateOccluders()
    runtime.invalidateCamera()
    documentSyncCountRef.current += 1
    if (hostRef.current !== null) {
      hostRef.current.dataset.renderedPartCount = String(
        runtime.documentScene.partCount,
      )
      hostRef.current.dataset.documentSyncCount = String(
        documentSyncCountRef.current,
      )
    }
    runtime.requestRender()
  }, [
    props.document,
    props.hiddenPartIds,
    props.outlines,
    props.previewOverrides,
    // Re-pushes the freshly recreated (antialias-keyed) scene.
    antialiasKey,
  ])

  // Scrubs and playback only move existing objects. Geometry, materials and
  // textures keep their identity; the selection helper follows the new poses.
  // When a document edit and a pose change land in the same commit (or on
  // antialias recreation), the structural effect above already synced that
  // exact pose and the dependent effects refresh selection/transforms, so
  // this effect skips its duplicate applyPose (counter-confirmed duplicate
  // on the pre-split path; see structuralPoseRef).
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }

    const structural = structuralPoseRef.current
    if (
      structural !== null &&
      structural.document === props.document &&
      structural.poseOverrides === effectivePoseOverrides &&
      structural.antialiasKey === antialiasKey &&
      structural.lightKey === lightSampleKey
    ) {
      return
    }

    playbackDiagnosticsRef.current?.mark('poseSync', diagSeq())
    runtime.documentScene.applyPose(props.document, effectivePoseOverrides, lightSample)
    structuralPoseRef.current = {
      document: props.document,
      poseOverrides: effectivePoseOverrides,
      antialiasKey,
      lightKey: lightSampleKey,
    }
    // R04: evaluated spot cones follow the posed rig (editor-only overlay).
    runtime.syncPointLightGizmo()
    poseSyncCountRef.current += 1
    runtime.cameraRig.setSceneBounds(runtime.documentScene.visibleBounds())
    playbackDiagnosticsRef.current?.mark('bounds', diagSeq())
    runtime.invalidateOccluders()
    runtime.invalidateCamera()
    if (hostRef.current !== null) {
      hostRef.current.dataset.poseSyncCount = String(
        poseSyncCountRef.current,
      )
    }
    runtime.refreshSelectionPose(
      props.selectedPartIds,
      props.selectedPartId,
      props.selectedGroupId,
    )
    runtime.refreshIntersectionHighlightPose(props.intersectionPair ?? null)
    runtime.syncTransform()
    runtime.requestRender()
    // antialiasKey: re-apply poses to a freshly recreated editor surface.
    // lightSampleKey: keyed light lanes re-sample when only the frame moves.
  }, [effectivePoseOverrides, antialiasKey, lightSampleKey])

  // vxdf.2 viewport display only: reconcile the editor wireframe overlay
  // after structural/pose sync with current visibility, transforms, style and
  // topology. Never enters DocumentScene, export materials or undo history.
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }

    playbackDiagnosticsRef.current?.mark('edges', diagSeq())
    runtime.syncModelDisplay()
    runtime.requestRender()
  }, [
    props.document,
    props.hiddenPartIds,
    props.selectedPartIds,
    effectivePoseOverrides,
    props.viewportDisplay,
    props.modelEdgeMode,
    props.projectGeneration,
    antialiasKey,
  ])

  // vxdf.3: apply effective overlay masks (grid, references, light/camera
  // helpers, selection, rig pivot and motion review) without touching
  // document data, presentation outlines or export scenes. Runs after the
  // structural/display effects and after antialias renderer recreation.
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }
    playbackDiagnosticsRef.current?.mark('helpers', diagSeq())
    runtime.syncViewportDisplay()
  }, [props.viewportDisplay, props.helpersVisible, antialiasKey])

  // vxdf.7: reconcile the editor-only rig overlay from the evaluated pose,
  // selection, session masks and rig display preferences. Playback updates
  // positions in place (buffers reused); project replacement recreates the
  // overlay inside syncRigOverlay; Clean View / hidden states suppress it.
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }
    playbackDiagnosticsRef.current?.mark('rig', diagSeq())
    runtime.syncRigOverlay()
    runtime.requestRender()
  }, [
    props.document,
    props.hiddenPartIds,
    props.lockedPartIds,
    props.selectedPartId,
    props.selectedPartIds,
    props.selectedGroupId,
    effectivePoseOverrides,
    props.viewportDisplay,
    props.mode,
    props.rigPreferences,
    props.rigIkJointIds,
    props.rigHiddenJointIds,
    props.rigHiddenSegmentIds,
    props.rigVisibleJointIds,
    props.rigIsolatedJointId,
    props.rigLockedJointIds,
    props.rigLockedSegmentIds,
    props.projectGeneration,
    antialiasKey,
  ])

  // Selection helpers only: rebuild the outline boxes and let the
  // transform gizmo follow the (possibly new) primary/multi-selection.
  // Document/hidden/antialias changes re-run this so the helpers are
  // rebuilt from the current objects after a structural sync.
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }

    runtime.setSelection(
      props.selectedPartIds,
      props.selectedPartId,
      props.selectedGroupId,
    )
    runtime.syncTransform()
    runtime.requestRender()
  }, [
    props.document,
    props.hiddenPartIds,
    props.selectedPartId,
    props.selectedPartIds,
    props.selectedGroupId,
    antialiasKey,
  ])

  // Transform widgets only: tool, interaction mode, lock state and pivot
  // editing gate the gizmo and pivot marker. animateTool gates the animation
  // transform widget, so Rig/Pose switches reconcile it too. Snap
  // enabled/settings are deliberately absent — drag handlers read them from
  // refs at gesture time, so a snap change needs no viewport work at all.
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }

    runtime.syncTransform()
    runtime.requestRender()
  }, [
    props.document,
    props.hiddenPartIds,
    props.lockedPartIds,
    props.transformTool,
    props.animateTool,
    props.interactionMode,
    props.mode,
    props.setPivotEnabled,
    antialiasKey,
  ])

  // Point-light gizmo only (L04): selection/lights/helpers/mode changes
  // reconcile the viewport-only overlay and yield/return the model
  // gizmo. Mid-drag syncs never reset the proxy (dragging guard inside).
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }
    runtime.syncPointLightGizmo()
    runtime.syncTransform()
    runtime.requestRender()
  }, [
    props.pointLights,
    props.selectedPointLightId,
    props.helpersVisible,
    props.pointLightGizmoDisabled,
    props.lightGesture,
    props.mode,
    antialiasKey,
  ])

  // FL8.6 saved-camera helper layer only: rebuild frusta, aim lines and
  // target handles without touching the structural/document sync path.
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }
    runtime.syncCameraHelpers()
  }, [
    props.cameraHelpers,
    props.helpersVisible,
    props.documentRevision,
    antialiasKey,
  ])

  // Shape highlights and DOM handles only. Cut/bevel/highlight previews
  // keep their dedicated syncShapeScene effects above; this effect owns
  // face/corner selection and mode/point-editing transitions.
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }

    if (
      props.mode === 'object' ||
      (props.mode === 'shape' && props.pointEditing)
    ) {
      runtime.clearShapeHover()
    }
    runtime.syncShapeScene()
    runtime.syncShapeOverlay()
    runtime.requestRender()
  }, [
    props.document,
    props.hiddenPartIds,
    props.lockedPartIds,
    props.mode,
    props.pointEditing,
    props.selectedPartId,
    props.selectedFaceId,
    props.selectedFaceIds,
    props.selectedCornerIds,
    antialiasKey,
  ])

  // Intersection overlay only: rebuilt from current world bounds when
  // the confirmed pair, the document or visibility changes. Pose-only
  // changes refresh it through the pose effect above.
  useEffect(() => {
    const runtime = runtimeRef.current
    if (runtime === null) {
      return
    }

    runtime.setIntersectionHighlight(props.intersectionPair ?? null)
    runtime.requestRender()
  }, [
    props.document,
    props.hiddenPartIds,
    props.intersectionPair,
    antialiasKey,
  ])

  // G3 diagnostics overlays (draw only): editor-only witness markers on a
  // viewport-only group sibling to DocumentScene.root in the EDITOR scene.
  // Clean capture/delivery never render this scene — they build a fresh
  // DocumentScene from the document snapshot — and the explicit strip
  // below proves the capture path receives no overlays by construction.
  // Tampered overlay flags are rejected (nothing drawn) rather than drawn.
  useEffect(() => {
    const overlays = props.diagnosticOverlays ?? []
    const runtime = runtimeRef.current
    if (runtime === null || overlays.length === 0) return
    try {
      assertNoOverlayLeakage(overlays)
    } catch {
      return
    }
    if (stripOverlaysForCapture(overlays).length !== 0) return
    // Phase-2b recheck: frame-gate markers to the current animation
    // sample. Rest overlays (no clip/frame) show only at rest; clip
    // overlays show only when the playhead sample is that clip within
    // half a frame of the overlay's (worst) frame. Hide elsewhere —
    // a marker must never imply a defect at a pose that was not sampled.
    const sample = props.animationSample ?? null
    const overlayMatchesAnimationSample = (overlay: DiagnosticOverlayDescriptor): boolean => {
      if (overlay.clipId === null || overlay.frame === null) return sample === null
      return sample !== null
        && sample.clipId === overlay.clipId
        && Math.abs(sample.frame - overlay.frame) < 0.5
    }
    const group = new THREE.Group()
    group.name = 'diagnostics-overlays-editor-only'
    group.userData.editorOnly = true
    group.visible = resolvedOverlayVisibility.selection
    const disposables: Array<{ dispose: () => void }> = []
    for (const overlay of overlays.slice(0, 64)) {
      if (overlay.witnessPoint === null) continue
      if (!overlayMatchesAnimationSample(overlay)) continue
      const geometry = new THREE.SphereGeometry(overlay.selected ? 0.09 : 0.055, 12, 8)
      const material = new THREE.MeshBasicMaterial({
        color: new THREE.Color(overlay.color),
        depthTest: false,
        transparent: true,
        opacity: 0.95,
      })
      disposables.push(geometry, material)
      const marker = new THREE.Mesh(geometry, material)
      marker.name = `diagnostic-overlay:${overlay.eventKey}`
      marker.userData.editorOnly = true
      marker.position.set(
        overlay.witnessPoint.x,
        overlay.witnessPoint.y,
        overlay.witnessPoint.z,
      )
      marker.renderOrder = 999
      group.add(marker)
    }
    runtime.scene.add(group)
    runtime.requestRender()
    return () => {
      runtime.scene.remove(group)
      for (const disposable of disposables) disposable.dispose()
      runtime.requestRender()
    }
  }, [
    props.diagnosticOverlays,
    resolvedOverlayVisibility.selection,
    props.animationSample?.clipId,
    props.animationSample?.frame,
  ])

  useImperativeHandle(
    ref,
    () => ({
      boneView() {
        const host = hostRef.current
        const camera = cameraRigRef.current?.camera
        return host && camera ? { host, camera } : null
      },
      placementHit(clientX: number, clientY: number, excludedPartIds: ReadonlySet<string>): PlacementHit | null {
        const runtime = runtimeRef.current
        if (!runtime) return null
        const rect = runtime.renderer.domElement.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return null
        const raycaster = new THREE.Raycaster()
        raycaster.setFromCamera(new THREE.Vector2(
          ((clientX - rect.left) / rect.width) * 2 - 1,
          -((clientY - rect.top) / rect.height) * 2 + 1,
        ), runtime.cameraRig.camera)
        for (const hit of runtime.documentScene.intersectObjects(raycaster, runtime.documentScene.root.children)) {
          const partId = runtime.documentScene.partIdForIntersection(hit)
          if (!partId || excludedPartIds.has(partId) || !hit.face) continue
          const normal = hit.face.normal.clone().applyMatrix3(new THREE.Matrix3().getNormalMatrix(hit.object.matrixWorld)).normalize()
          return { point: { x: hit.point.x, y: hit.point.y, z: hit.point.z }, normal: { x: normal.x, y: normal.y, z: normal.z } }
        }
        return null
      },
      setNamedView(view: NamedView): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        runtime.cameraRig.setNamedView(view)
        onCameraViewChangeRef.current?.(runtime.cameraRig.view)
        onCameraChangeRef.current?.()
        runtime.invalidateCamera()
      },
      setPerspectiveView(): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        runtime.cameraRig.setPerspective()
        onCameraViewChangeRef.current?.(runtime.cameraRig.view)
        onCameraChangeRef.current?.()
        runtime.invalidateCamera()
      },
      frameSelection(): void {
        runtimeRef.current?.focusSelection()
      },
      focusSelection(): void {
        runtimeRef.current?.focusSelection()
      },
      captureRigSnapshot(): ViewportCameraRigSnapshot | null {
        return runtimeRef.current?.cameraRig.captureRigSnapshot() ?? null
      },
      restoreRigSnapshot(snapshot: ViewportCameraRigSnapshot): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        runtime.stopFlyMotion()
        runtime.cameraRig.restoreRigSnapshot(snapshot)
        onCameraViewChangeRef.current?.(runtime.cameraRig.view)
        onCameraSpeedChangeRef.current?.(runtime.cameraRig.moveSpeed)
        onCameraChangeRef.current?.()
        runtime.invalidateCamera()
      },
      stopCameraFlyMotion(): void {
        runtimeRef.current?.stopFlyMotion()
      },
      isCameraInteractionActive(): boolean {
        return runtimeRef.current?.isCameraInteractionActive() ?? false
      },
      isEscapePreviewActive(): boolean {
        return runtimeRef.current?.isEscapePreviewActive() ?? false
      },
      getOrbitPivot(): ViewportCameraOrbitPivotInfo | null {
        return runtimeRef.current?.cameraRig.getOrbitPivot() ?? null
      },
      setOrbitPivot(point: Vec3 | null): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        runtime.cameraRig.setOrbitPivot(point)
        onCameraChangeRef.current?.()
        runtime.invalidateCamera()
      },
      clearOrbitPivot(): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        runtime.cameraRig.clearOrbitPivot()
        onCameraChangeRef.current?.()
        runtime.invalidateCamera()
      },
      beginOrbitPivotPick(): void {
        runtimeRef.current?.beginOrbitPivotPick()
      },
      cancelOrbitPivotPick(): void {
        runtimeRef.current?.cancelOrbitPivotPick()
      },
      isOrbitPivotPickArmed(): boolean {
        return runtimeRef.current?.isOrbitPivotPickArmed() ?? false
      },
      getMoveSpeed(): number {
        return runtimeRef.current?.cameraRig.moveSpeed ?? 1
      },
      setMoveSpeed(speed: number): number {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return speed
        }
        const next = runtime.cameraRig.setMoveSpeed(speed)
        onCameraSpeedChangeRef.current?.(next)
        runtime.invalidateCamera()
        return next
      },
      adjustMoveSpeed(direction: -1 | 1): number {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return 1
        }
        const next = runtime.cameraRig.adjustMoveSpeed(direction)
        onCameraSpeedChangeRef.current?.(next)
        runtime.invalidateCamera()
        return next
      },
      framePartIds(partIds: readonly string[]): void {
        const runtime = runtimeRef.current
        if (runtime === null || partIds.length === 0) {
          return
        }

        const box = combinePartBounds(partIds, (partId) =>
          runtime.documentScene.getPartWorldBounds(partId),
        )

        if (box === null) {
          return
        }

        runtime.cameraRig.frame(box)
        onCameraChangeRef.current?.()
        runtime.invalidateCamera()
      },
      frameScene(): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        const box = runtime.documentScene.visibleBounds()
        if (box === null) {
          return
        }
        runtime.cameraRig.frame(box)
        onCameraChangeRef.current?.()
        runtime.invalidateCamera()
      },
      getCaptureCamera(): {
        headingDegrees: number
        tiltDegrees: number
      } {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return { headingDegrees: 0, tiltDegrees: 0 }
        }
        return {
          headingDegrees: runtime.cameraRig.captureHeadingDegrees,
          tiltDegrees: runtime.cameraRig.captureTiltDegrees,
        }
      },
      getCameraState(): ViewportCameraState | null {
        return runtimeRef.current?.cameraRig.getCameraState() ?? null
      },
      getShotCamera(): import('../export/shotResolution').ShotCameraPose | null {
        return runtimeRef.current?.cameraRig.getShotCameraState() ?? null
      },
      getPointLightPlacementContext(): {
        target: Vec3
        cameraQuaternion: { x: number; y: number; z: number; w: number }
        boundsRadius: number | null
        aspect: number
        projection: 'perspective' | 'orthographic'
        fovDegrees: number
        orthoHeight?: number
        cameraDistance: number
      } | null {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return null
        }
        const box = runtime.documentScene.visibleBounds()
        let boundsRadius: number | null = null
        if (box !== null && !box.isEmpty()) {
          const radius = box.getSize(new THREE.Vector3()).length() / 2
          boundsRadius = Number.isFinite(radius) ? radius : null
        }
        const target = runtime.cameraRig.target
        const camera = runtime.cameraRig.camera
        const quaternion = camera.quaternion
        const state = runtime.cameraRig.getCameraState()
        const projection = state.projection ?? 'perspective'
        return {
          target: { x: target.x, y: target.y, z: target.z },
          cameraQuaternion: {
            x: quaternion.x,
            y: quaternion.y,
            z: quaternion.z,
            w: quaternion.w,
          },
          boundsRadius,
          aspect: state.aspect,
          projection,
          fovDegrees: state.fovDegrees ?? 45,
          ...(projection === 'orthographic' && state.orthoHeight !== undefined
            ? { orthoHeight: state.orthoHeight }
            : {}),
          cameraDistance: camera.position.distanceTo(target),
        }
      },
      setCameraState(state: ViewportCameraPoseInput): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        runtime.stopFlyMotion()
        runtime.cameraRig.setCameraState(state)
        onCameraViewChangeRef.current?.(runtime.cameraRig.view)
        onCameraChangeRef.current?.()
        runtime.invalidateCamera()
      },
      previewLighting(
        presentation: ProjectPresentation | undefined,
      ): void {
        const runtime = runtimeRef.current
        if (runtime === null) {
          return
        }
        runtime.documentScene.previewLightingRig(
          // R05 wiring: preview the persisted cinematic tone through
          // the same rig option `DocumentScene.sync` uses committed.
          // R06 wiring: the persisted ordered fog previews the same way.
          // R07 wiring: persisted local fog volumes preview the same
          // way (shafts resolve against this rig's typed locals).
          resolveLightingRig(presentation, {
            cinematicTone: presentation?.cinematicTone ?? null,
            orderedFog: presentation?.orderedFog ?? null,
            localFog: presentation?.localFogVolumes ?? null,
            // R09 wiring: persisted contact AO previews the same way
            // (depth unavailable in this host => named fallback tier).
            contactAO: (presentation?.contactAO ?? null) as never,
            contactAOCapabilities: { depthAvailable: false, bakeAvailable: false },
          }),
        )
        // R10 wiring: preview the persisted seeded particles the same
        // way (separate instanced pass, not a rig option).
        runtime.documentScene.previewSeededParticles(
          (presentation?.seededParticles ?? null) as never,
        )
        // R09 wiring: preview the persisted contact AO the same way
        // (separate CPU field refresh, not a rig-only option).
        runtime.documentScene.previewContactAO(
          (presentation?.contactAO ?? null) as never,
        )
        runtime.syncPointLightPreview(presentation)
        lightingPreviewCountRef.current += 1
        if (hostRef.current !== null) {
          hostRef.current.dataset.lightingPreviewCount = String(
            lightingPreviewCountRef.current,
          )
        }
        runtime.requestRender()
      },
      getViewportStats(): ViewportStatsObservation | null {
        return viewportStatsRef.current?.() ?? null
      },
      getSelectionBounds(): SnapBounds | null {
        return runtimeRef.current?.getSelectionBounds() ?? null
      },
    }),
    [],
  )

  const viewportHint =
    props.mode === 'animate'
      ? props.setPivotEnabled
        ? 'Drag the amber pivot handle · Snap applies · Drag empty space to orbit'
        : 'Select a part or group · Set Pivot shows the rig handle'
      : props.mode === 'shape'
        ? 'Click a face to select · drag the amber arrow to pull · drag empty space to orbit · scroll to zoom'
        : props.mode === 'paint'
          ? props.paintTool === 'fill'
            ? 'Click a face to fill it · Drag empty space to orbit · Scroll to zoom'
            : props.paintTool === 'eyedropper'
              ? 'Click a pixel to pick its colour · Drag empty space to orbit · Scroll to zoom'
              : props.paintTool === 'line' ||
                  props.paintTool === 'rectangle'
                ? 'Draw lines and rectangles in the 2D Texture panel · Drag empty space to orbit · Scroll to zoom'
                : props.interactionMode === 'pan'
                  ? 'Drag on the model to paint · Drag empty space to pan · Scroll to zoom'
                  : props.interactionMode === 'fly'
                    ? 'Drag to look around · WASD move · Q/E down/up · Scroll to zoom'
                    : 'Drag on the model to paint · Drag empty space to orbit · Scroll to zoom'
          : props.interactionMode === 'fly'
            ? 'Drag to free-look (eye stays fixed) · WASD move · Q/E down/up · [ ] speed · F focus'
            : props.interactionMode === 'pan'
              ? 'Drag to pan · Scroll to zoom'
              : 'Drag empty space to orbit · Scroll to zoom'

  return (
    <div
      className="viewport-host"
      ref={hostRef}
      tabIndex={-1}
      data-interaction-mode={props.interactionMode}
      data-shape-mode={props.mode}
      data-shape-point-editing={props.pointEditing ? 'true' : 'false'}
      data-auto-join-pull={props.autoJoinOnPull ? 'true' : 'false'}
      data-hidden-part-count={props.hiddenPartIds.size}
      data-locked-part-count={props.lockedPartIds.size}
      data-selected-group-id={props.selectedGroupId ?? ''}
      data-transform-target-part-ids=""
      data-set-pivot={props.setPivotEnabled ? 'true' : 'false'}
      data-selected-face-id={props.selectedFaceId ?? ''}
      data-selected-face-ids={props.selectedFaceIds.join(',')}
      data-selected-face-count={props.selectedFaceIds.length}
      data-selected-corner-count={props.selectedCornerIds.length}
      data-highlight-face-id={props.highlightFace?.faceId ?? ''}
      data-diagnostic-overlay-count={props.diagnosticOverlays?.length ?? 0}
      data-cut-face-preview-part-id={props.cutFacePreview?.partId ?? ''}
      data-bevel-preview-part-id={props.bevelPreview?.partId ?? ''}
      data-dithered-lighting={props.ditheredLighting ? 'true' : 'false'}
      data-continuous-lighting={props.continuousLighting ? 'true' : 'false'}
      data-lighting-preview={props.lightingPreviewActive ? 'true' : 'false'}
      data-vertex-snap={props.vertexSnap === true ? 'true' : 'false'}
      data-selected-point-light-id={props.selectedPointLightId ?? ''}
      data-point-light-gizmo="false"
      data-model-display-mode={resolvedViewportDisplay.meshMode}
      data-model-edge-mode={props.modelEdgeMode ?? 'boundary'}
      data-model-xray={resolvedOverlayVisibility.xray ? 'true' : 'false'}
      data-model-grid={resolvedOverlayVisibility.grid ? 'true' : 'false'}
      data-model-clean-view={resolvedViewportDisplay.cleanView ? 'true' : 'false'}
      data-model-overlay-references={
        resolvedOverlayVisibility.references ? 'true' : 'false'
      }
      data-model-overlay-helpers={
        resolvedOverlayVisibility.helpers ? 'true' : 'false'
      }
      data-model-overlay-selection={
        resolvedOverlayVisibility.selection ? 'true' : 'false'
      }
      data-model-overlay-rig={resolvedOverlayVisibility.rig ? 'true' : 'false'}
      data-model-overlay-motion={
        resolvedOverlayVisibility.motion ? 'true' : 'false'
      }
    >
      {restartNeeded && (
        <div className="viewport-recovery" role="alert">
          <span>The 3D view stopped responding.</span>
          <button type="button" onClick={() => setRendererGeneration((generation) => generation + 1)}>
            Restart viewport
          </button>
        </div>
      )}
      <ReferenceLayer ref={referenceRef} key={props.projectGeneration}
        helpersVisible={resolvedOverlayVisibility.references}
        controlsVisible={props.mode !== 'paint' && (props.cameraNavigationEnabled ?? true)}
        changeView={view => {
          const runtime = runtimeRef.current
          if (!runtime) return
          runtime.stopFlyMotion()
          const rig = runtime.cameraRig
          rig.setNamedView(view === 'rear' ? 'front' : view)
          if (view === 'rear') {
            const state = rig.getCameraState()
            rig.setCameraState({ ...state, position: {
              ...state.target, z: 2 * state.target.z - state.position.z,
            } })
          }
          onCameraViewChangeRef.current?.(rig.view)
          onCameraChangeRef.current?.()
          runtime.invalidateCamera()
        }}
      />
      {props.lightingPreviewActive ? (
        <div
          className="viewport-lighting-preview-banner"
          data-lighting-preview-banner=""
          role="status"
        >
          <span
            className="viewport-lighting-preview-label"
            data-lighting-preview-label=""
          >
            Lighting preview
          </span>
          <span className="viewport-lighting-preview-note">
            Temporary comparison — not saved
          </span>
          <button
            type="button"
            className="viewport-lighting-preview-exit"
            data-lighting-preview-exit=""
            title="Exit the temporary lighting preview and restore the saved lighting (Escape)"
            onClick={() => props.onExitLightingPreview?.()}
          >
            Exit lighting preview
          </button>
        </div>
      ) : null}
      <details className="viewport-help" data-viewport-help>
        <summary
          className="viewport-help-toggle"
          aria-label="Viewport help"
          title="Viewport help and keyboard shortcuts"
        >
          <span aria-hidden="true">?</span>
        </summary>
        <div
          className="viewport-help-panel"
          role="group"
          aria-label="Viewport help"
        >
          <p className="viewport-help-hint">{viewportHint}</p>
          <dl className="viewport-help-shortcuts">
            <div><dt>Shift + drag</dt><dd>Orbit the pivot in any mode</dd></div>
            <div>
              <dt>1</dt>
              <dd>Move</dd>
            </div>
            <div>
              <dt>2</dt>
              <dd>Rotate</dd>
            </div>
            <div>
              <dt>3</dt>
              <dd>Resize</dd>
            </div>
            <div>
              <dt>4</dt>
              <dd>Shape</dd>
            </div>
            <div>
              <dt>5</dt>
              <dd>Paint</dd>
            </div>
            <div>
              <dt>6</dt>
              <dd>Animate</dd>
            </div>
            <div>
              <dt>⌘/Ctrl+Z</dt>
              <dd>Undo</dd>
            </div>
            <div>
              <dt>Esc</dt>
              <dd>Cancel a drag or pivot pick</dd>
            </div>
            <div>
              <dt>W/A/S/D · Q/E</dt>
              <dd>Fly locally · Q down, E up</dd>
            </div>
            <div>
              <dt>[ / ]</dt>
              <dd>Fly speed down/up</dd>
            </div>
            <div>
              <dt>F</dt>
              <dd>Focus selection</dd>
            </div>
          </dl>
          <p className="viewport-help-hint viewport-help-hint--muted">
            Tab moves through the toolbar, Parts, Shape tools, and this help.
            Number and camera keys are ignored in fields, non-Object tools and
            during drags; Fly movement also stops when the window loses focus.
          </p>
        </div>
      </details>
    </div>
  )
})

export default Viewport
