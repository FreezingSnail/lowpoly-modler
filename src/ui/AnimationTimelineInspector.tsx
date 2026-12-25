import { useMemo, useState, type ReactElement, type ReactNode } from 'react'
import TextureKeyLane from './TextureKeyLane'
import type { CameraKeyEasing } from '../editor/animationTypes'
import {
  propertyLaneInspectorOptions,
  propertyLaneInspectorView,
} from './animationTimelineRows'
import {
  CAMERA_MOTION_PRESET_KINDS,
  cameraMotionPresetLabel,
} from '../editor/cameraMotionPresets'
import type {
  CameraMotionAxis,
  CameraMotionPresetKind,
} from '../editor/cameraMotionPresets'
import {
  cameraAxisLabel,
  type AnimationTimelineController,
} from './animationTimelineController'

export interface AnimationTimelineInspectorSlots {
  /** Replace the built-in texture key lane (defaults to TextureKeyLane). */
  readonly textureLane?: ReactNode
  /** Replace or explicitly suppress the App-supplied geometry review node. */
  readonly geometryReview?: ReactNode
  /** Replace the markers form/details block. */
  readonly markers?: ReactNode
  /** Replace the hard-cut lane section. */
  readonly cameraCuts?: ReactNode
  /** Replace the camera motion preset section. */
  readonly cameraMotion?: ReactNode
  /** Replace the camera follow preset section. */
  readonly cameraFollow?: ReactNode
  /** Replace the camera flythrough path section. */
  readonly cameraFlythrough?: ReactNode
}

export interface AnimationTimelineInspectorProps {
  readonly controller: AnimationTimelineController
  readonly slots?: AnimationTimelineInspectorSlots
}

/**
 * Inspect and edit content for the selected target: key actions, texture
 * lane, markers, camera cuts and camera path controls. All drafts and
 * selection state is read from the shared controller; slots let the shell
 * compose or replace panels without duplicating state.
 */
export default function AnimationTimelineInspector({
  controller,
  slots,
}: AnimationTimelineInspectorProps): ReactElement {
  const props = controller.timelineProps
  const activeClip = props.activeClip
  const playing = props.playing
  const frame = props.frame
  const endFrame = controller.endFrame
  const selectedNodeId = props.selectedNodeId
  const selectedNodeEditable = props.selectedNodeEditable
  const selectedCameraId = controller.selectedCameraId
  const selectedCameraName = controller.selectedCameraName
  const selectedCameraLocked = controller.selectedCameraLocked
  const cameraPathEditing = controller.cameraPathEditing
  const cameraPathPoints = controller.cameraPathPoints
  const cameraPathClosed = controller.cameraPathClosed
  const cameraPathSelectedIndex = controller.cameraPathSelectedIndex
  const selectedKey = controller.selectedKey
  const keyError = controller.keyError
  const clipCuts = controller.clipCuts
  const cameraOptions = controller.cameraOptions
  const selectedCut = controller.selectedCut
  const selectedCutFrame = controller.selectedCutFrame
  const presetKind = controller.presetKind
  const presetPeriodic = controller.presetPeriodic
  const presetPreview = controller.presetPreview
  const presetPlan = presetPreview.plan
  const presetCamera = controller.presetCamera
  const followNodes = controller.followNodes
  const followPreview = controller.followPreview
  const followPlan = followPreview.plan
  const flythroughPreview = controller.flythroughPreview
  const flythroughPlan = flythroughPreview.plan
  const selectedRow = controller.selectedRow
  // M05 repair: session lane locks disable add/delete on the locked lane
  // (the controller also refuses them if invoked some other way).
  const selectedNodeRow =
    selectedNodeId === null
      ? undefined
      : controller.rows.find(
          (row) => row.kind !== 'camera' && row.nodeId === selectedNodeId,
        )
  const selectedNodeLaneLocked =
    selectedNodeRow !== undefined && controller.isRowLocked(selectedNodeRow)
  const selectedCameraRow =
    selectedCameraId === null
      ? undefined
      : controller.rows.find(
          (row) => row.kind === 'camera' && row.cameraId === selectedCameraId,
        )
  const selectedCameraLaneLocked =
    selectedCameraRow !== undefined && controller.isRowLocked(selectedCameraRow)
  const selectedKeyLaneLocked =
    selectedRow !== undefined && controller.isRowLocked(selectedRow)
  const cutError = controller.cutError
  const effectiveCutCameraId = controller.effectiveCutCameraId
  // 1.3.1: property lane diamond + cubic curve inspector. Lane identity is
  // local UI selection (the timeline controller owns pose/camera key state);
  // the default follows the selected node's property lane, or the first lane.
  const propertyLaneOptions = useMemo(
    () => propertyLaneInspectorOptions(controller.rows),
    [controller.rows],
  )
  const [selectedPropertyLaneId, setSelectedPropertyLaneId] = useState<string | null>(null)
  const propertyLaneView = propertyLaneInspectorView(activeClip, controller.rows, {
    selectedNodeId,
    selectedLaneIdentity: selectedPropertyLaneId,
  })
  const propertyCurvePoints = (propertyLaneView?.curvePoints ?? [])
    .map(
      (point) =>
        `${(point.frame / Math.max(endFrame, 1)) * 100},${100 - point.value01 * 100}`,
    )
    .join(' ')

  return (
    <>
      {keyError !== null && (
        <p
          className="timeline-key-error"
          role="alert"
          data-animation-key-error=""
        >
          {keyError}
        </p>
      )}

      <div className="timeline-key-actions">
        <button
          type="button"
          data-animation-set-key=""
          disabled={
            activeClip === null ||
            selectedNodeId === null ||
            !selectedNodeEditable ||
            playing ||
            selectedNodeLaneLocked
          }
          title={
            selectedNodeLaneLocked
              ? `Lane "${selectedNodeRow?.name ?? selectedNodeId}" is locked; unlock it before adding keys`
              : undefined
          }
          onClick={() => controller.addKey()}
        >
          Add Keyframe
        </button>
        <button
          type="button"
          data-animation-set-camera-key=""
          disabled={
            activeClip === null ||
            selectedCameraId === null ||
            selectedCameraLocked ||
            selectedCameraLaneLocked ||
            playing ||
            props.onSetCameraKey === undefined
          }
          title={
            selectedCameraLaneLocked
              ? `Lane "${selectedCameraRow?.name ?? selectedCameraId}" is locked; unlock it before adding keys`
              : selectedCameraLocked
                ? 'Unlock the camera before keying its animation'
                : 'Key the selected saved camera pose at this frame'
          }
          onClick={() => controller.addCameraKey()}
        >
          Add Camera Key
        </button>
        <button
          type="button"
          data-animation-delete-key=""
          disabled={selectedKey === null || playing || selectedKeyLaneLocked}
          title={
            selectedKeyLaneLocked
              ? `Lane "${selectedRow?.name ?? selectedKey?.nodeId}" is locked; unlock it before deleting keys`
              : undefined
          }
          onClick={() => controller.deleteSelectedKey()}
        >
          Delete Key
        </button>
        <label className="timeline-field timeline-move-field">
          <span>Move to</span>
          <input
            type="number"
            min={0}
            max={endFrame}
            step={1}
            aria-label="Move key to frame"
            data-animation-move-target=""
            value={controller.moveTarget}
            disabled={activeClip === null}
            onChange={(event) =>
              controller.setDraft('moveTarget', event.target.value)
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                controller.moveSelectedKey()
              }
            }}
          />
        </label>
        <button
          type="button"
          data-animation-move-key=""
          disabled={selectedKey === null || playing}
          onClick={() => controller.moveSelectedKey()}
        >
          Move Key
        </button>
      </div>

      {slots?.textureLane !== undefined
        ? slots.textureLane
        : props.applyTextureEdit && activeClip && (
            <TextureKeyLane
              pages={props.document.textures}
              clip={activeClip}
              frame={frame}
              disabled={playing || props.staged}
              apply={props.applyTextureEdit}
              scrub={(nextFrame) => controller.scrub(nextFrame)}
            />
          )}

      {slots?.geometryReview !== undefined
        ? slots.geometryReview
        : props.geometryReview}

      {slots?.markers !== undefined
        ? slots.markers
        : activeClip && props.onEditMarker && (
            <details
              className="timeline-camera-cuts"
              data-animation-markers=""
              data-animation-marker-count={activeClip.markers?.length ?? 0}
            >
              <summary>Markers ({activeClip.markers?.length ?? 0})</summary>
              <form
                className="timeline-cut-track"
                onSubmit={(event) => {
                  event.preventDefault()
                  const name = String(
                    new FormData(event.currentTarget).get('name') ?? '',
                  ).trim()
                  if (name && props.onEditMarker) {
                    props.onEditMarker(null, name, frame)
                    event.currentTarget.reset()
                  }
                }}
              >
                <input
                  name="name"
                  aria-label="New marker name"
                  placeholder="Marker name"
                  required
                  disabled={playing}
                />
                <button disabled={playing}>Add at {frame}</button>
              </form>
              {activeClip.markers?.map((marker) => (
                <form
                  key={JSON.stringify([activeClip.id, marker])}
                  className="timeline-cut-track"
                  onSubmit={(event) => {
                    event.preventDefault()
                    const fields = new FormData(event.currentTarget)
                    props.onEditMarker?.(
                      marker.id,
                      String(fields.get('name')),
                      Number(fields.get('frame')),
                    )
                  }}
                >
                  <button
                    type="button"
                    disabled={playing}
                    onClick={() => controller.scrub(marker.frame)}
                  >
                    Go to {marker.frame}
                  </button>
                  <input
                    aria-label="Marker name"
                    name="name"
                    defaultValue={marker.name}
                    required
                    disabled={playing}
                  />
                  <input
                    aria-label="Marker frame"
                    type="number"
                    name="frame"
                    defaultValue={marker.frame}
                    min={0}
                    max={activeClip.endFrame}
                    required
                    disabled={playing}
                  />
                  <button disabled={playing}>Update</button>
                  <button
                    type="button"
                    disabled={playing}
                    onClick={() =>
                      props.onEditMarker?.(marker.id, null, marker.frame)
                    }
                  >
                    Remove
                  </button>
                </form>
              ))}
            </details>
          )}

      {slots?.cameraCuts !== undefined
        ? slots.cameraCuts
        : activeClip !== null && (
            <section
              className="timeline-camera-cuts"
              aria-label="Camera cut lane"
              data-animation-cut-lane=""
              data-animation-cut-count={clipCuts.length}
            >
              <div className="panel-section-heading">
                <h3>Camera Cuts</h3>
                <span
                  className="tool-readout"
                  data-animation-cut-summary=""
                >
                  {clipCuts.length === 0
                    ? 'No cuts'
                    : `${clipCuts.length} cut${clipCuts.length === 1 ? '' : 's'} · sequence`}
                </span>
              </div>
              <div
                className="timeline-cut-track"
                data-animation-cut-track=""
                data-animation-cut-frames={clipCuts
                  .map((cut) => cut.frame)
                  .join(',')}
              >
                {clipCuts.map((cut) => {
                  const camera = cameraOptions.find(
                    (candidate) => candidate.id === cut.cameraId,
                  )
                  const label =
                    camera?.name.trim().length ? camera.name : cut.cameraId
                  const pct = (cut.frame / Math.max(endFrame, 1)) * 100
                  return (
                    <button
                      key={`${cut.frame}:${cut.cameraId}`}
                      type="button"
                      className={
                        selectedCutFrame === cut.frame
                          ? 'timeline-cut timeline-cut--selected'
                          : 'timeline-cut'
                      }
                      style={{ left: `${pct}%` }}
                      aria-label={`Camera cut to ${label} at frame ${cut.frame}`}
                      aria-pressed={selectedCutFrame === cut.frame}
                      data-animation-cut=""
                      data-animation-cut-frame={cut.frame}
                      data-animation-cut-camera-id={cut.cameraId}
                      onClick={() => controller.selectCut(cut)}
                    >
                      {cut.frame}
                    </button>
                  )
                })}
              </div>
              <div className="timeline-cut-actions">
                <label className="timeline-field">
                  <span>Cut frame</span>
                  <input
                    type="number"
                    min={0}
                    max={endFrame}
                    step={1}
                    aria-label="Insert cut frame"
                    data-animation-cut-frame-input=""
                    value={controller.cutFrameDraft}
                    disabled={activeClip === null || playing}
                    onChange={(event) =>
                      controller.setDraft('cutFrameDraft', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>Camera</span>
                  <select
                    aria-label="Cut camera"
                    data-animation-cut-camera=""
                    value={effectiveCutCameraId}
                    disabled={cameraOptions.length === 0 || playing}
                    onChange={(event) =>
                      controller.setDraft('cutCameraDraft', event.target.value)
                    }
                  >
                    {cameraOptions.length === 0 && (
                      <option value="">No saved cameras</option>
                    )}
                    {cameraOptions.map((camera) => (
                      <option key={camera.id} value={camera.id}>
                        {camera.name.trim().length > 0
                          ? camera.name
                          : camera.id}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  data-animation-insert-cut=""
                  disabled={
                    activeClip === null ||
                    playing ||
                    cameraOptions.length === 0 ||
                    props.onInsertCameraCut === undefined
                  }
                  onClick={() => controller.commitInsertCut()}
                >
                  Add Cut
                </button>
                <label className="timeline-field">
                  <span>Retime to</span>
                  <input
                    type="number"
                    min={0}
                    max={endFrame}
                    step={1}
                    aria-label="Retime selected cut frame"
                    data-animation-cut-retime-input=""
                    value={controller.cutRetimeDraft}
                    disabled={selectedCut === undefined || playing}
                    onChange={(event) =>
                      controller.setDraft(
                        'cutRetimeDraft',
                        event.target.value,
                      )
                    }
                  />
                </label>
                <button
                  type="button"
                  data-animation-retime-cut=""
                  disabled={
                    selectedCut === undefined ||
                    playing ||
                    props.onRetimeCameraCut === undefined
                  }
                  onClick={() => controller.commitRetimeCut()}
                >
                  Retime Cut
                </button>
                <button
                  type="button"
                  data-animation-remove-cut=""
                  disabled={
                    selectedCut === undefined ||
                    playing ||
                    props.onRemoveCameraCut === undefined ||
                    (selectedCut.frame === 0 && clipCuts.length > 1)
                  }
                  onClick={() => controller.commitRemoveCut()}
                >
                  Remove Cut
                </button>
              </div>
              {selectedCut !== undefined && (
                <p
                  className="timeline-selected-cut"
                  data-animation-selected-cut=""
                  data-animation-selected-cut-frame={selectedCut.frame}
                  data-animation-selected-cut-camera-id={selectedCut.cameraId}
                >
                  Cut at frame {selectedCut.frame} · camera{' '}
                  {selectedCut.cameraId}
                </p>
              )}
              {cutError !== null && (
                <p
                  className="timeline-key-error"
                  role="alert"
                  data-animation-cut-error=""
                >
                  {cutError}
                </p>
              )}
            </section>
          )}

      {selectedRow !== undefined && selectedKey !== null && (
        <p className="timeline-selected-key" data-animation-selected-key="">
          Key for {selectedRow.name} at frame {selectedKey.frame}
          {selectedRow.kind === 'camera' ? ' · camera lane' : ''}
          {selectedRow.frames.length > 1
            ? ` · ${selectedRow.frames.length} keys`
            : ''}
        </p>
      )}

      {propertyLaneView !== null && activeClip !== null && (
        <section
          className="timeline-property-inspector"
          data-animation-property-inspector=""
          aria-label="Property lane inspector"
        >
          <div className="panel-section-heading">
            <h3>Property Curve</h3>
            <span
              className="tool-readout"
              data-animation-property-inspector-summary=""
            >
              {propertyLaneView.name} · {propertyLaneView.keyFrames.length} key
              {propertyLaneView.keyFrames.length === 1 ? '' : 's'}
            </span>
          </div>
          {propertyLaneOptions.length > 1 && (
            <label className="timeline-field">
              <span>Lane</span>
              <select
                aria-label="Selected property lane"
                data-animation-property-inspector-select=""
                value={propertyLaneView.laneIdentity}
                onChange={(event) =>
                  setSelectedPropertyLaneId(event.target.value)
                }
              >
                {propertyLaneOptions.map((option) => (
                  <option
                    key={option.laneIdentity}
                    value={option.laneIdentity}
                  >
                    {option.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div
            className="timeline-property-inspector-track"
            data-animation-property-inspector-track=""
            data-animation-property-lane={propertyLaneView.laneIdentity}
            data-animation-property-key-frames={propertyLaneView.keyFrames.join(',')}
          >
            {propertyCurvePoints.length > 0 && (
              <svg
                className="timeline-property-curve"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                aria-hidden="true"
                data-animation-property-inspector-curve=""
                style={{
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                }}
              >
                <polyline
                  points={propertyCurvePoints}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
            )}
            {propertyLaneView.keyFrames.map((keyFrame) => (
              <button
                key={keyFrame}
                type="button"
                className="timeline-key"
                style={{
                  left: `${(keyFrame / Math.max(endFrame, 1)) * 100}%`,
                  position: 'absolute',
                }}
                aria-label={`Property key for ${propertyLaneView.name} at frame ${keyFrame}`}
                data-animation-inspector-property-key=""
                data-animation-property-key=""
                data-animation-property-key-frame={keyFrame}
                data-animation-key-frame={keyFrame}
                onClick={() => controller.scrub(keyFrame)}
              />
            ))}
          </div>
        </section>
      )}

      {selectedCameraId !== null && (
        <p className="timeline-selected-camera" data-animation-selected-camera="">
          Camera: {selectedCameraName ?? selectedCameraId}
          {selectedCameraLocked ? ' · locked' : ''}
        </p>
      )}

      {slots?.cameraMotion !== undefined
        ? slots.cameraMotion
        : activeClip !== null && selectedCameraId !== null && (
            <section
              className="timeline-camera-motion"
              data-camera-preset-panel=""
              aria-label="Camera motion preset"
            >
              <div className="panel-section-heading">
                <h3>Camera Move</h3>
                <span
                  className="tool-readout"
                  data-camera-preset-summary=""
                >
                  {cameraMotionPresetLabel(presetKind)}
                </span>
              </div>
              <div className="timeline-camera-motion-grid">
                <label className="timeline-field">
                  <span>Preset</span>
                  <select
                    data-camera-preset-kind=""
                    value={presetKind}
                    onChange={(event) =>
                      controller.setPresetKind(
                        event.target.value as CameraMotionPresetKind,
                      )
                    }
                  >
                    {CAMERA_MOTION_PRESET_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {cameraMotionPresetLabel(kind)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="timeline-field">
                  <span>Start</span>
                  <input
                    type="number"
                    min={0}
                    max={endFrame}
                    step={1}
                    data-camera-preset-start=""
                    value={controller.presetStart}
                    onChange={(event) =>
                      controller.setDraft('presetStart', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>End</span>
                  <input
                    type="number"
                    min={0}
                    max={endFrame}
                    step={1}
                    data-camera-preset-end=""
                    value={controller.presetEnd}
                    onChange={(event) =>
                      controller.setDraft('presetEnd', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>
                    {presetKind === 'orbit' || presetKind === 'drift'
                      ? 'Radius'
                      : 'Distance'}
                  </span>
                  <input
                    type="number"
                    min={0}
                    step={0.1}
                    data-camera-preset-amplitude=""
                    value={controller.presetAmplitude}
                    onChange={(event) =>
                      controller.setDraft(
                        'presetAmplitude',
                        event.target.value,
                      )
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>Axis</span>
                  <select
                    data-camera-preset-axis=""
                    value={controller.presetAxis}
                    onChange={(event) =>
                      controller.setPresetAxis(
                        event.target.value as CameraMotionAxis,
                      )
                    }
                  >
                    {(presetPeriodic
                      ? (['x', 'y', 'z'] as const)
                      : (['forward', 'right', 'x', 'y', 'z'] as const)
                    ).map((axis) => (
                      <option key={axis} value={axis}>
                        {cameraAxisLabel(axis)}
                      </option>
                    ))}
                  </select>
                </label>
                {presetPeriodic && (
                  <label className="timeline-field">
                    <span>Sweep°</span>
                    <input
                      type="number"
                      step={15}
                      data-camera-preset-sweep=""
                      value={controller.presetSweep}
                      onChange={(event) =>
                        controller.setDraft('presetSweep', event.target.value)
                      }
                    />
                  </label>
                )}
                <label className="timeline-field">
                  <span>Easing</span>
                  <select
                    data-camera-preset-easing=""
                    value={controller.presetEasing}
                    onChange={(event) =>
                      controller.setPresetEasing(
                        event.target.value as CameraKeyEasing,
                      )
                    }
                  >
                    <option value="linear">Linear</option>
                    <option value="eased">Eased</option>
                  </select>
                </label>
                <label className="timeline-field">
                  <span>Pivot X</span>
                  <input
                    type="number"
                    step={0.1}
                    placeholder={
                      presetCamera === undefined
                        ? ''
                        : String(presetCamera.target.x)
                    }
                    data-camera-preset-pivot-x=""
                    value={controller.presetPivotX}
                    onChange={(event) =>
                      controller.setDraft('presetPivotX', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>Pivot Y</span>
                  <input
                    type="number"
                    step={0.1}
                    placeholder={
                      presetCamera === undefined
                        ? ''
                        : String(presetCamera.target.y)
                    }
                    data-camera-preset-pivot-y=""
                    value={controller.presetPivotY}
                    onChange={(event) =>
                      controller.setDraft('presetPivotY', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>Pivot Z</span>
                  <input
                    type="number"
                    step={0.1}
                    placeholder={
                      presetCamera === undefined
                        ? ''
                        : String(presetCamera.target.z)
                    }
                    data-camera-preset-pivot-z=""
                    value={controller.presetPivotZ}
                    onChange={(event) =>
                      controller.setDraft('presetPivotZ', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field timeline-camera-motion-loop">
                  <input
                    type="checkbox"
                    data-camera-preset-loop=""
                    checked={presetPeriodic && controller.presetLoop}
                    disabled={!presetPeriodic}
                    onChange={(event) =>
                      controller.setPresetLoop(event.target.checked)
                    }
                  />
                  <span>Loop intent</span>
                </label>
              </div>

              {presetPreview.error !== null && (
                <p
                  className="timeline-key-error"
                  role="alert"
                  data-camera-preset-error=""
                >
                  {presetPreview.error}
                </p>
              )}

              {presetPlan !== null && (
                <div
                  className="timeline-camera-motion-preview"
                  data-camera-preset-preview=""
                  data-camera-preset-key-count={presetPlan.keys.length}
                  data-camera-preset-key-frames={presetPlan.keyFrames.join(',')}
                  data-camera-preset-range={`${presetPlan.range.startFrame}-${presetPlan.range.endFrame}`}
                  data-camera-preset-conflicts={presetPlan.replacement.conflicts.join(',')}
                  data-camera-preset-preserved={presetPlan.replacement.preservedFrames.join(',')}
                  data-camera-preset-closure={
                    presetPlan.closure.closed ? 'closed' : 'open'
                  }
                  data-camera-preset-duration={presetPlan.durationSeconds.toFixed(2)}
                  data-camera-preset-max-rotation-step={
                    presetPlan.closure.maxRotationStepDegrees.toFixed(2)
                  }
                >
                  <p className="timeline-camera-motion-line">
                    Preview: {presetPlan.keys.length} editable key
                    {presetPlan.keys.length === 1 ? '' : 's'} at frames{' '}
                    {presetPlan.keyFrames.join(', ')}
                  </p>
                  <p className="timeline-camera-motion-line">
                    {presetPlan.durationFrames} frames ·{' '}
                    {presetPlan.durationSeconds.toFixed(2)} s ·{' '}
                    {cameraMotionPresetLabel(presetPlan.kind)} ·{' '}
                    {cameraAxisLabel(presetPlan.axis)} ·{' '}
                    {presetPlan.amplitude.toFixed(2)} m
                  </p>
                  <p className="timeline-camera-motion-line">
                    Pivot ({presetPlan.pivot.x.toFixed(3)},{' '}
                    {presetPlan.pivot.y.toFixed(3)},{' '}
                    {presetPlan.pivot.z.toFixed(3)}) · sweep{' '}
                    {presetPlan.sweepDegrees.toFixed(1)}° · easing{' '}
                    {presetPlan.easing} ·{' '}
                    {presetPlan.closure.closed ? 'closed loop' : 'open path'}
                  </p>
                  <p className="timeline-camera-motion-line">
                    Replace range {presetPlan.range.startFrame}–
                    {presetPlan.range.endFrame} · max arc{' '}
                    {presetPlan.closure.maxRotationStepDegrees.toFixed(1)}° ·
                    max gap {presetPlan.closure.maxFrameStep} frame
                    {presetPlan.closure.maxFrameStep === 1 ? '' : 's'}
                  </p>
                  {presetPlan.replacement.conflicts.length > 0 ? (
                    <p
                      className="timeline-camera-motion-conflict"
                      data-camera-preset-conflict-text=""
                    >
                      Key conflict: replaces existing camera key
                      {presetPlan.replacement.conflicts.length === 1
                        ? ''
                        : 's'}{' '}
                      at frames{' '}
                      {presetPlan.replacement.conflicts.join(', ')} · keeps
                      outside frames{' '}
                      {presetPlan.replacement.preservedFrames.length === 0
                        ? 'none'
                        : presetPlan.replacement.preservedFrames.join(', ')}
                    </p>
                  ) : (
                    <p
                      className="timeline-camera-motion-line"
                      data-camera-preset-conflict-text=""
                    >
                      No key conflicts · keeps outside frames{' '}
                      {presetPlan.replacement.preservedFrames.length === 0
                        ? 'none'
                        : presetPlan.replacement.preservedFrames.join(', ')}
                    </p>
                  )}
                  {presetPlan.replacement.requiresConfirmation && (
                    <label className="timeline-field timeline-camera-motion-confirm">
                      <input
                        type="checkbox"
                        data-camera-preset-confirm-replacement=""
                        checked={controller.presetConfirmed}
                        onChange={(event) =>
                          controller.setPresetConfirmKey(
                            event.target.checked
                              ? controller.presetConflictKey
                              : null,
                          )
                        }
                      />
                      <span>
                        Confirm replacing{' '}
                        {presetPlan.replacement.conflicts.length} key
                        {presetPlan.replacement.conflicts.length === 1
                          ? ''
                          : 's'}{' '}
                        in range
                      </span>
                    </label>
                  )}
                </div>
              )}

              <button
                type="button"
                data-camera-preset-apply=""
                disabled={
                  presetPlan === null ||
                  presetPreview.error !== null ||
                  presetPreview.request === null ||
                  playing ||
                  props.onApplyCameraPreset === undefined ||
                  (presetPlan.replacement.requiresConfirmation &&
                    !controller.presetConfirmed)
                }
                title={
                  presetPlan?.replacement.requiresConfirmation === true
                    ? 'Confirm the replacement range before applying'
                    : 'Apply the previewed camera move as one undoable edit'
                }
                onClick={() => controller.applyCameraPreset()}
              >
                Apply Camera Move
              </button>
            </section>
          )}

      {slots?.cameraFollow !== undefined
        ? slots.cameraFollow
        : activeClip !== null && selectedCameraId !== null && (
            <section
              className="timeline-camera-motion timeline-camera-follow"
              data-camera-follow-panel=""
              aria-label="Camera follow preset"
            >
              <div className="panel-section-heading">
                <h3>Camera Follow</h3>
                <span
                  className="tool-readout"
                  data-camera-follow-summary=""
                >
                  Follow
                </span>
              </div>
              <div className="timeline-camera-motion-grid">
                <label className="timeline-field">
                  <span>Ride node</span>
                  <select
                    data-camera-follow-ride-node=""
                    value={controller.followRideNodeId}
                    onChange={(event) =>
                      controller.setFollowRideNodeId(event.target.value)
                    }
                  >
                    <option value="">Select node</option>
                    {followNodes.map((node) => (
                      <option key={`ride-${node.id}`} value={node.id}>
                        {node.name} ({node.kind})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="timeline-field">
                  <span>Aim node</span>
                  <select
                    data-camera-follow-aim-node=""
                    value={controller.followAimNodeId}
                    onChange={(event) =>
                      controller.setFollowAimNodeId(event.target.value)
                    }
                  >
                    <option value="">Ride node center</option>
                    {followNodes.map((node) => (
                      <option key={`aim-${node.id}`} value={node.id}>
                        {node.name} ({node.kind})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="timeline-field">
                  <span>Start</span>
                  <input
                    type="number"
                    min={0}
                    max={endFrame}
                    step={1}
                    data-camera-follow-start=""
                    value={controller.followStart}
                    onChange={(event) =>
                      controller.setFollowDraft(
                        'followStart',
                        event.target.value,
                      )
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>End</span>
                  <input
                    type="number"
                    min={0}
                    max={endFrame}
                    step={1}
                    data-camera-follow-end=""
                    value={controller.followEnd}
                    onChange={(event) =>
                      controller.setFollowDraft('followEnd', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>Ride space</span>
                  <select
                    data-camera-follow-ride-space=""
                    value={controller.followRideSpace}
                    onChange={(event) =>
                      controller.setFollowSpace(
                        'followRideSpace',
                        event.target.value === 'world' ? 'world' : 'local',
                      )
                    }
                  >
                    <option value="local">Local</option>
                    <option value="world">World</option>
                  </select>
                </label>
                {(
                  [
                    ['Ride X', 'camera-follow-ride-x', 'followRideX'],
                    ['Ride Y', 'camera-follow-ride-y', 'followRideY'],
                    ['Ride Z', 'camera-follow-ride-z', 'followRideZ'],
                  ] as const
                ).map(([label, attr, field]) => (
                  <label key={attr} className="timeline-field">
                    <span>{label}</span>
                    <input
                      type="number"
                      step={0.1}
                      placeholder="blank preserves pose"
                      {...{ [`data-${attr}`]: '' }}
                      value={controller[field]}
                      onChange={(event) =>
                        controller.setFollowDraft(field, event.target.value)
                      }
                    />
                  </label>
                ))}
                <label className="timeline-field">
                  <span>Aim space</span>
                  <select
                    data-camera-follow-aim-space=""
                    value={controller.followAimSpace}
                    disabled={controller.followAimNodeId.trim().length === 0}
                    onChange={(event) =>
                      controller.setFollowSpace(
                        'followAimSpace',
                        event.target.value === 'world' ? 'world' : 'local',
                      )
                    }
                  >
                    <option value="local">Local</option>
                    <option value="world">World</option>
                  </select>
                </label>
                {(
                  [
                    ['Aim X', 'camera-follow-aim-x', 'followAimX'],
                    ['Aim Y', 'camera-follow-aim-y', 'followAimY'],
                    ['Aim Z', 'camera-follow-aim-z', 'followAimZ'],
                  ] as const
                ).map(([label, attr, field]) => (
                  <label key={attr} className="timeline-field">
                    <span>{label}</span>
                    <input
                      type="number"
                      step={0.1}
                      placeholder="blank preserves pose"
                      {...{ [`data-${attr}`]: '' }}
                      value={controller[field]}
                      disabled={controller.followAimNodeId.trim().length === 0}
                      onChange={(event) =>
                        controller.setFollowDraft(field, event.target.value)
                      }
                    />
                  </label>
                ))}
                <label className="timeline-field">
                  <span>Roll°</span>
                  <input
                    type="number"
                    step={5}
                    data-camera-follow-roll=""
                    value={controller.followRoll}
                    onChange={(event) =>
                      controller.setFollowDraft('followRoll', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>Easing</span>
                  <select
                    data-camera-follow-easing=""
                    value={controller.followEasing}
                    onChange={(event) =>
                      controller.setFollowEasing(
                        event.target.value as CameraKeyEasing,
                      )
                    }
                  >
                    <option value="linear">Linear</option>
                    <option value="eased">Eased</option>
                  </select>
                </label>
              </div>

              {followPreview.error !== null && (
                <p
                  className="timeline-key-error"
                  role="alert"
                  data-camera-follow-error=""
                >
                  {followPreview.error}
                </p>
              )}

              {followPlan !== null && (
                <div
                  className="timeline-camera-motion-preview"
                  data-camera-follow-preview=""
                  data-camera-follow-key-count={followPlan.keys.length}
                  data-camera-follow-key-frames={followPlan.keyFrames.join(',')}
                  data-camera-follow-range={`${followPlan.range.startFrame}-${followPlan.range.endFrame}`}
                  data-camera-follow-conflicts={followPlan.replacement.conflicts.join(',')}
                  data-camera-follow-preserved={followPlan.replacement.preservedFrames.join(',')}
                  data-camera-follow-duration={followPlan.durationSeconds.toFixed(2)}
                  data-camera-follow-distance={followPlan.distance.toFixed(3)}
                  data-camera-follow-ride-node={followPlan.attachmentNodeId}
                  data-camera-follow-aim-node={followPlan.aimNodeId}
                  data-camera-follow-max-rotation-step={
                    followPlan.closure.maxRotationStepDegrees.toFixed(2)
                  }
                >
                  <p className="timeline-camera-motion-line">
                    Preview: {followPlan.keys.length} editable key
                    {followPlan.keys.length === 1 ? '' : 's'} at frames{' '}
                    {followPlan.keyFrames.join(', ')}
                  </p>
                  <p className="timeline-camera-motion-line">
                    {followPlan.durationFrames} frames ·{' '}
                    {followPlan.durationSeconds.toFixed(2)} s · Follow · ride{' '}
                    {followPlan.attachmentNodeId} → aim {followPlan.aimNodeId} ·{' '}
                    {followPlan.distance.toFixed(2)} m
                  </p>
                  <p className="timeline-camera-motion-line">
                    Target ({followPlan.target.x.toFixed(3)},{' '}
                    {followPlan.target.y.toFixed(3)},{' '}
                    {followPlan.target.z.toFixed(3)}) · ride offset (
                    {followPlan.attachmentOffset.x.toFixed(3)},{' '}
                    {followPlan.attachmentOffset.y.toFixed(3)},{' '}
                    {followPlan.attachmentOffset.z.toFixed(3)}) · aim offset (
                    {followPlan.aimOffset.x.toFixed(3)},{' '}
                    {followPlan.aimOffset.y.toFixed(3)},{' '}
                    {followPlan.aimOffset.z.toFixed(3)}) · roll{' '}
                    {followPlan.rollDegrees.toFixed(1)}°
                  </p>
                  <p className="timeline-camera-motion-line">
                    Replace range {followPlan.range.startFrame}–
                    {followPlan.range.endFrame} · max arc{' '}
                    {followPlan.closure.maxRotationStepDegrees.toFixed(1)}° ·
                    max gap {followPlan.closure.maxFrameStep} frame
                    {followPlan.closure.maxFrameStep === 1 ? '' : 's'}
                  </p>
                  {followPlan.replacement.conflicts.length > 0 ? (
                    <p
                      className="timeline-camera-motion-conflict"
                      data-camera-follow-conflict-text=""
                    >
                      Key conflict: replaces existing camera key
                      {followPlan.replacement.conflicts.length === 1
                        ? ''
                        : 's'}{' '}
                      at frames{' '}
                      {followPlan.replacement.conflicts.join(', ')} · keeps
                      outside frames{' '}
                      {followPlan.replacement.preservedFrames.length === 0
                        ? 'none'
                        : followPlan.replacement.preservedFrames.join(', ')}
                    </p>
                  ) : (
                    <p
                      className="timeline-camera-motion-line"
                      data-camera-follow-conflict-text=""
                    >
                      No key conflicts · keeps outside frames{' '}
                      {followPlan.replacement.preservedFrames.length === 0
                        ? 'none'
                        : followPlan.replacement.preservedFrames.join(', ')}
                    </p>
                  )}
                  {followPlan.replacement.requiresConfirmation && (
                    <label className="timeline-field timeline-camera-motion-confirm">
                      <input
                        type="checkbox"
                        data-camera-follow-confirm-replacement=""
                        checked={controller.followConfirmed}
                        onChange={(event) =>
                          controller.setFollowConfirmKey(
                            event.target.checked
                              ? controller.followConflictKey
                              : null,
                          )
                        }
                      />
                      <span>
                        Confirm replacing{' '}
                        {followPlan.replacement.conflicts.length} key
                        {followPlan.replacement.conflicts.length === 1
                          ? ''
                          : 's'}{' '}
                        in range
                      </span>
                    </label>
                  )}
                </div>
              )}

              <button
                type="button"
                data-camera-follow-apply=""
                disabled={
                  followPlan === null ||
                  followPreview.error !== null ||
                  followPreview.request === null ||
                  playing ||
                  props.onApplyCameraFollow === undefined ||
                  (followPlan.replacement.requiresConfirmation &&
                    !controller.followConfirmed)
                }
                title={
                  followPlan?.replacement.requiresConfirmation === true
                    ? 'Confirm the replacement range before applying'
                    : 'Apply the previewed follow move as one undoable edit'
                }
                onClick={() => controller.applyCameraFollow()}
              >
                Apply Camera Follow
              </button>
            </section>
          )}

      {slots?.cameraFlythrough !== undefined
        ? slots.cameraFlythrough
        : activeClip !== null && selectedCameraId !== null && (
            <section
              className="timeline-camera-motion timeline-camera-flythrough"
              data-camera-flythrough-panel=""
              aria-label="Camera flythrough path"
            >
              <div className="panel-section-heading">
                <h3>Flythrough Path</h3>
                <span
                  className="tool-readout"
                  data-camera-flythrough-summary=""
                >
                  {cameraPathPoints.length} point
                  {cameraPathPoints.length === 1 ? '' : 's'} ·{' '}
                  {cameraPathClosed ? 'closed' : 'open'}
                </span>
              </div>
              <div className="timeline-camera-motion-grid">
                <label className="timeline-field timeline-camera-motion-loop">
                  <input
                    type="checkbox"
                    data-camera-path-editing=""
                    checked={cameraPathEditing}
                    onChange={() => controller.toggleCameraPathEditing()}
                  />
                  <span>Path preview</span>
                </label>
                <label className="timeline-field">
                  <span>Start</span>
                  <input
                    type="number"
                    min={0}
                    max={endFrame}
                    step={1}
                    data-camera-flythrough-start=""
                    value={controller.pathStart}
                    onChange={(event) =>
                      controller.setPathDraft('pathStart', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>End</span>
                  <input
                    type="number"
                    min={0}
                    max={endFrame}
                    step={1}
                    data-camera-flythrough-end=""
                    value={controller.pathEnd}
                    onChange={(event) =>
                      controller.setPathDraft('pathEnd', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>Max gap</span>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    data-camera-flythrough-max-gap=""
                    value={controller.pathMaxGap}
                    onChange={(event) =>
                      controller.setPathDraft('pathMaxGap', event.target.value)
                    }
                  />
                </label>
                <label className="timeline-field">
                  <span>Easing</span>
                  <select
                    data-camera-flythrough-easing=""
                    value={controller.pathEasing}
                    onChange={(event) =>
                      controller.setPathEasing(
                        event.target.value as CameraKeyEasing,
                      )
                    }
                  >
                    <option value="linear">Linear</option>
                    <option value="eased">Eased</option>
                  </select>
                </label>
                <label className="timeline-field timeline-camera-motion-loop">
                  <input
                    type="checkbox"
                    data-camera-path-closed=""
                    checked={cameraPathClosed}
                    onChange={(event) =>
                      controller.setCameraPathClosed(event.target.checked)
                    }
                  />
                  <span>Closed</span>
                </label>
                {(
                  [
                    ['Aim X', 'camera-flythrough-target-x', 'pathTargetX'],
                    ['Aim Y', 'camera-flythrough-target-y', 'pathTargetY'],
                    ['Aim Z', 'camera-flythrough-target-z', 'pathTargetZ'],
                  ] as const
                ).map(([label, attr, field]) => (
                  <label key={attr} className="timeline-field">
                    <span>{label}</span>
                    <input
                      type="number"
                      step={0.1}
                      placeholder="blank looks along path"
                      {...{ [`data-${attr}`]: '' }}
                      value={controller[field]}
                      onChange={(event) =>
                        controller.setPathDraft(field, event.target.value)
                      }
                    />
                  </label>
                ))}
              </div>
              <div className="timeline-camera-motion-grid">
                <button
                  type="button"
                  data-camera-path-add-point=""
                  disabled={cameraPathPoints.length >= 32}
                  onClick={() => controller.addCameraPathPoint()}
                >
                  Add Point
                </button>
                <button
                  type="button"
                  data-camera-path-remove-point=""
                  disabled={
                    cameraPathSelectedIndex === null ||
                    cameraPathPoints.length <= (cameraPathClosed ? 3 : 2)
                  }
                  onClick={() => {
                    if (cameraPathSelectedIndex !== null) {
                      controller.removeCameraPathPoint(cameraPathSelectedIndex)
                    }
                  }}
                >
                  Remove Selected
                </button>
                <button
                  type="button"
                  data-camera-path-reset=""
                  onClick={() => controller.resetCameraPath()}
                >
                  Reset Path
                </button>
              </div>
              {cameraPathPoints.length > 0 && (
                <div
                  className="timeline-camera-motion-grid"
                  data-camera-path-points=""
                >
                  {cameraPathPoints.map((_point, index) => (
                    <button
                      key={index}
                      type="button"
                      data-camera-path-select={String(index)}
                      aria-pressed={
                        cameraPathSelectedIndex === index ? 'true' : 'false'
                      }
                      onClick={() => controller.selectCameraPathPoint(index)}
                    >
                      Point {index + 1}
                    </button>
                  ))}
                </div>
              )}
              {cameraPathSelectedIndex !== null &&
                cameraPathPoints[cameraPathSelectedIndex] !== undefined && (
                  <p
                    className="timeline-camera-motion-line"
                    data-camera-path-selected-coordinates=""
                  >
                    Selected point {cameraPathSelectedIndex + 1}: (
                    {cameraPathPoints[cameraPathSelectedIndex].x.toFixed(3)},{' '}
                    {cameraPathPoints[cameraPathSelectedIndex].y.toFixed(3)},{' '}
                    {cameraPathPoints[cameraPathSelectedIndex].z.toFixed(3)}) ·
                    drag its handle in the viewport
                  </p>
                )}

              {flythroughPreview.error !== null && (
                <p
                  className="timeline-key-error"
                  role="alert"
                  data-camera-flythrough-error=""
                >
                  {flythroughPreview.error}
                </p>
              )}

              {flythroughPlan !== null && (
                <div
                  className="timeline-camera-motion-preview"
                  data-camera-flythrough-preview=""
                  data-camera-flythrough-key-count={flythroughPlan.keys.length}
                  data-camera-flythrough-key-frames={flythroughPlan.keyFrames.join(',')}
                  data-camera-flythrough-range={`${flythroughPlan.range.startFrame}-${flythroughPlan.range.endFrame}`}
                  data-camera-flythrough-conflicts={flythroughPlan.replacement.conflicts.join(',')}
                  data-camera-flythrough-preserved={flythroughPlan.replacement.preservedFrames.join(',')}
                  data-camera-flythrough-closure={
                    flythroughPlan.closure.closed ? 'closed' : 'open'
                  }
                  data-camera-flythrough-duration={flythroughPlan.durationSeconds.toFixed(2)}
                  data-camera-flythrough-arc-length={flythroughPlan.arcLength.toFixed(3)}
                  data-camera-flythrough-points={flythroughPlan.points.length}
                  data-camera-flythrough-closed={
                    flythroughPlan.closed ? 'true' : 'false'
                  }
                  data-camera-flythrough-look-mode={flythroughPlan.lookMode}
                  data-camera-flythrough-max-rotation-step={
                    flythroughPlan.closure.maxRotationStepDegrees.toFixed(2)
                  }
                >
                  <p className="timeline-camera-motion-line">
                    Preview: {flythroughPlan.keys.length} editable key
                    {flythroughPlan.keys.length === 1 ? '' : 's'} at frames{' '}
                    {flythroughPlan.keyFrames.join(', ')}
                  </p>
                  <p className="timeline-camera-motion-line">
                    {flythroughPlan.durationFrames} frames ·{' '}
                    {flythroughPlan.durationSeconds.toFixed(2)} s · Flythrough
                    · {flythroughPlan.points.length} control points ·{' '}
                    {flythroughPlan.arcLength.toFixed(2)} m ·{' '}
                    {flythroughPlan.closed ? 'closed loop' : 'open path'}
                  </p>
                  <p className="timeline-camera-motion-line">
                    Aim: {flythroughPlan.lookMode === 'target'
                      ? `target (${flythroughPlan.target!.x.toFixed(3)}, ${flythroughPlan.target!.y.toFixed(3)}, ${flythroughPlan.target!.z.toFixed(3)})`
                      : 'path tangent'} · focus{' '}
                    {flythroughPlan.focusDistance.toFixed(2)} m · easing{' '}
                    {flythroughPlan.easing}
                  </p>
                  <p className="timeline-camera-motion-line">
                    Replace range {flythroughPlan.range.startFrame}–
                    {flythroughPlan.range.endFrame} · max arc{' '}
                    {flythroughPlan.closure.maxRotationStepDegrees.toFixed(1)}°
                    · max gap {flythroughPlan.closure.maxFrameStep} frame
                    {flythroughPlan.closure.maxFrameStep === 1 ? '' : 's'}
                  </p>
                  {flythroughPlan.replacement.conflicts.length > 0 ? (
                    <p
                      className="timeline-camera-motion-conflict"
                      data-camera-flythrough-conflict-text=""
                    >
                      Key conflict: replaces existing camera key
                      {flythroughPlan.replacement.conflicts.length === 1
                        ? ''
                        : 's'}{' '}
                      at frames{' '}
                      {flythroughPlan.replacement.conflicts.join(', ')} ·
                      keeps outside frames{' '}
                      {flythroughPlan.replacement.preservedFrames.length === 0
                        ? 'none'
                        : flythroughPlan.replacement.preservedFrames.join(', ')}
                    </p>
                  ) : (
                    <p
                      className="timeline-camera-motion-line"
                      data-camera-flythrough-conflict-text=""
                    >
                      No key conflicts · keeps outside frames{' '}
                      {flythroughPlan.replacement.preservedFrames.length === 0
                        ? 'none'
                        : flythroughPlan.replacement.preservedFrames.join(', ')}
                    </p>
                  )}
                  {flythroughPlan.replacement.requiresConfirmation && (
                    <label className="timeline-field timeline-camera-motion-confirm">
                      <input
                        type="checkbox"
                        data-camera-flythrough-confirm-replacement=""
                        checked={controller.flythroughConfirmed}
                        onChange={(event) =>
                          controller.setPathConfirmKey(
                            event.target.checked
                              ? controller.flythroughConflictKey
                              : null,
                          )
                        }
                      />
                      <span>
                        Confirm replacing{' '}
                        {flythroughPlan.replacement.conflicts.length} key
                        {flythroughPlan.replacement.conflicts.length === 1
                          ? ''
                          : 's'}{' '}
                        in range
                      </span>
                    </label>
                  )}
                </div>
              )}

              <button
                type="button"
                data-camera-flythrough-apply=""
                disabled={
                  flythroughPlan === null ||
                  flythroughPreview.error !== null ||
                  flythroughPreview.request === null ||
                  playing ||
                  props.onApplyCameraFlythrough === undefined ||
                  (flythroughPlan.replacement.requiresConfirmation &&
                    !controller.flythroughConfirmed)
                }
                title={
                  flythroughPlan?.replacement.requiresConfirmation === true
                    ? 'Confirm the replacement range before applying'
                    : 'Bake the previewed flythrough path as one undoable edit'
                }
                onClick={() => controller.applyCameraFlythrough()}
              >
                Apply Flythrough Path
              </button>
            </section>
          )}

      <p className="timeline-hint" data-animation-hint="">
        {activeClip === null
          ? 'Add a clip to start. Keys save the selected part or pivot at the current frame.'
          : props.staged
            ? 'Pose staged in memory · Add Keyframe saves it · scrubbing discards it'
            : props.autoKey
              ? selectedNodeId === null
                ? 'Auto Key armed · select a part or pivot to key completed drags.'
                : 'Auto Key armed · a completed drag writes one key at this frame.'
              : selectedNodeId === null
                ? 'Select a part or pivot in Parts, then move it and Add Keyframe.'
                : 'Move, rotate or resize the selected target, then Add Keyframe at this frame.'}
      </p>
    </>
  )
}
