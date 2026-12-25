import { memo, type ReactElement, type PointerEvent, type KeyboardEvent } from 'react'
import { SUPPORTED_CLIP_FPS } from '../editor/animationTypes'
import {
  PLAYBACK_SPEED_LADDER,
  clampFrame,
  rowTargetKey,
  type AnimationTimelineController,
} from './animationTimelineController'
import { useLiveAnimationWorkspace } from './useLiveAnimationWorkspace'

export interface AnimationTimelineTracksProps {
  readonly controller: AnimationTimelineController
}

/**
 * Scrollable ruler, key rows and playhead band. Key selection, drag state and
 * frame math stay on the shared controller so remounting the track surface
 * keeps the selected key and an in-flight drag target.
 */
export default function AnimationTimelineTracks({
  controller,
}: AnimationTimelineTracksProps): ReactElement {
  const props = controller.timelineProps
  // F2 live leaf: scrub value + playhead follow the full snapshot per
  // publish. KeyGrid below is memoized on stable row/selection/drag inputs,
  // so fractional advances move only the playhead — the grid does not commit.
  const live = useLiveAnimationWorkspace(controller.animationWorkspace)
  const activeClip = props.activeClip
  const playing = live?.playing ?? props.playing
  const liveFrame = live?.frame ?? props.frame
  const endFrame = controller.endFrame
  const rows = controller.rows
  const visibleRows = controller.visibleRows
  const playheadPct =
    (clampFrame(liveFrame, endFrame) / Math.max(endFrame, 1)) * 100
  const shotRegions = controller.shotRegions
  const selectedShot = controller.selectedShot
  const cameraNameById = new Map(
    (props.document.cameras ?? []).map((camera) => [camera.id, camera.name] as const),
  )
  const shotDisabled =
    activeClip === null || playing || selectedShot === undefined
  const speedOptions = (PLAYBACK_SPEED_LADDER as readonly number[]).includes(
    controller.playbackSpeed,
  )
    ? PLAYBACK_SPEED_LADDER
    : [...PLAYBACK_SPEED_LADDER, controller.playbackSpeed]

  return (
    <div className="timeline-scroll">
      <input
        className="timeline-frame-range"
        type="range"
        min={0}
        max={Math.max(endFrame, 1)}
        step={1}
        aria-label="Scrub animation frame"
        data-animation-scrub=""
        value={clampFrame(liveFrame, Math.max(endFrame, 1))}
        disabled={activeClip === null}
        onChange={(event) => controller.scrub(Number(event.target.value))}
      />
      {activeClip !== null && (
        <div
          className="timeline-shot-band"
          role="group"
          aria-label="Shot regions"
          data-animation-shot-band=""
          data-animation-shot-count={shotRegions.length}
        >
          {shotRegions.map((region) => {
            const pct =
              ((region.endFrameExclusive - region.startFrame) /
                Math.max(endFrame, 1)) *
              100
            const label =
              region.name ??
              (region.cameraId === null
                ? `Shot ${region.index + 1}`
                : (cameraNameById.get(region.cameraId) ?? region.cameraId))
            const isSelected =
              controller.selectedShotId !== null &&
              (region.shotId === controller.selectedShotId ||
                region.derivedId === controller.selectedShotId)
            return (
              <button
                key={region.derivedId}
                type="button"
                className="timeline-shot-segment"
                style={{ width: `${pct}%`, minWidth: region.empty ? '3px' : undefined }}
                aria-pressed={isSelected}
                aria-label={`Select shot ${label} frames ${region.startFrame} to ${region.endFrameExclusive}`}
                title={`${label} · frames ${region.startFrame}-${region.endFrameExclusive}${region.cameraId === null ? '' : ` · ${cameraNameById.get(region.cameraId) ?? region.cameraId}`}${region.groupId === null ? '' : ` · group ${region.groupId}`}`}
                data-animation-shot-id={region.derivedId}
                data-animation-shot-persisted-id={region.shotId ?? ''}
                data-animation-shot-camera-id={region.cameraId ?? ''}
                data-animation-shot-empty={region.empty ? 'true' : 'false'}
                onClick={() =>
                  controller.selectShotRegion(region.shotId ?? region.derivedId)
                }
              >
                {label}
              </button>
            )
          })}
        </div>
      )}
      {activeClip !== null && controller.routeRows.length > 0 && (
        <div
          className="timeline-grid timeline-route-band"
          role="group"
          aria-label="Bézier rail paths"
          data-animation-route-band=""
          data-animation-route-count={controller.routeRows.length}
        >
          {controller.routeRows.map((row) => {
            const collapsed = controller.isRouteCollapsed(row.routeId)
            const selected = controller.selectedRouteId === row.routeId
            const bakeReason = controller.routeBakeReason(row.routeId)
            const leftPct = (row.startFrame / Math.max(endFrame, 1)) * 100
            const widthPct =
              ((row.endFrame - row.startFrame) / Math.max(endFrame, 1)) * 100
            return (
              <div
                key={row.routeId}
                className="timeline-row timeline-route-row"
                data-animation-row-kind="route"
                data-animation-route-id={row.routeId}
                data-animation-route-selected={selected ? 'true' : 'false'}
                data-animation-route-collapsed={collapsed ? 'true' : 'false'}
                data-animation-route-anchor-count={row.summary.anchorCount}
                data-animation-route-arc-length={row.summary.arcLengthMeters}
                data-animation-route-tick-spacing={row.spacingMeters}
                data-animation-route-speed={row.speedLabel}
                data-animation-route-acceleration={row.accelerationLabel}
                data-animation-route-start-frame={row.startFrame}
                data-animation-route-end-frame={row.endFrame}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'var(--timeline-label-width) minmax(0, 1fr)',
                }}
              >
                <div
                  className="timeline-route-label-cell"
                  style={{ display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0 }}
                >
                  <button
                    type="button"
                    className="timeline-folder-toggle"
                    aria-expanded={!collapsed}
                    aria-label={`${collapsed ? 'Show' : 'Hide'} ${row.name} stations`}
                    data-animation-route-disclosure=""
                    data-animation-route-id={row.routeId}
                    onClick={() => controller.toggleRouteCollapsed(row.routeId)}
                  >
                    {collapsed ? '▸' : '▾'}
                  </button>
                  <button
                    type="button"
                    className="timeline-row-label"
                    aria-pressed={selected}
                    aria-label={`Select route ${row.name}`}
                    data-animation-route-select=""
                    data-animation-route-id={row.routeId}
                    onClick={() => controller.selectRoute(row.routeId)}
                  >
                    <span>{row.name}</span>
                    <span className="timeline-route-readback">
                      {row.summary.arcLengthMeters.toFixed(2)} m · {row.speedLabel} ·{' '}
                      {row.accelerationLabel}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="timeline-route-bake"
                    disabled={bakeReason !== null}
                    title={
                      bakeReason ??
                      'Bake this route to camera keys as one undoable edit'
                    }
                    aria-label={`Bake route ${row.name} to keys`}
                    data-animation-route-bake=""
                    data-animation-route-id={row.routeId}
                    onClick={() => controller.bakeRouteToKeys(row.routeId)}
                  >
                    Bake path
                  </button>
                </div>
                {!collapsed && (
                  <div
                    className="timeline-route-span"
                    data-animation-route-span=""
                    data-animation-route-id={row.routeId}
                    data-animation-route-station-count={row.stations.length}
                    data-animation-route-tick-spacing={row.spacingMeters}
                    style={{ position: 'relative', height: '18px', minWidth: 0 }}
                  >
                    <span
                      className="timeline-route-bar"
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        top: '50%',
                        height: '2px',
                        background: 'currentColor',
                        opacity: 0.35,
                        left: `${leftPct}%`,
                        width: `${widthPct}%`,
                      }}
                    />
                    {row.stations.map((station) => {
                      const isSelected =
                        selected &&
                        controller.selectedRouteStationIndex === station.index
                      return (
                        <button
                          key={station.index}
                          type="button"
                          className={
                            isSelected
                              ? 'timeline-route-station timeline-route-station--selected'
                              : 'timeline-route-station'
                          }
                          style={{
                            position: 'absolute',
                            top: 0,
                            transform: 'translateX(-50%)',
                            left: `${(station.frame / Math.max(endFrame, 1)) * 100}%`,
                          }}
                          aria-pressed={isSelected}
                          aria-label={`Station ${station.index} of ${row.intervals} for ${row.name}: frame ${station.frame}, distance ${station.distanceMeters.toFixed(2)} m, speed ${station.speedMetersPerSecond.toFixed(2)} m/s, acceleration ${station.accelerationMetersPerSecondSquared.toFixed(2)} m/s²`}
                          data-animation-route-station=""
                          data-animation-route-id={row.routeId}
                          data-animation-route-station-index={station.index}
                          data-animation-route-station-frame={station.frame}
                          data-animation-route-station-distance={
                            station.distanceMeters
                          }
                          data-animation-route-station-speed={
                            station.speedMetersPerSecond
                          }
                          data-animation-route-station-acceleration={
                            station.accelerationMetersPerSecondSquared
                          }
                          onClick={() =>
                            controller.selectRouteStation(row.routeId, station.index)
                          }
                          onKeyDown={(event) => {
                            if (
                              controller.handleRouteStationKeyDown(
                                row.routeId,
                                station.index,
                                event.key,
                              )
                            ) {
                              event.preventDefault()
                              event.stopPropagation()
                            }
                          }}
                        />
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
          {controller.routeStatus !== null && (
            <span
              role="status"
              aria-live="polite"
              data-animation-route-status=""
            >
              {controller.routeStatus}
            </span>
          )}
        </div>
      )}
      {activeClip !== null && (
        <div className="timeline-tools" data-animation-timeline-tools="">
          <span role="group" aria-label="Keyboard transport">
            <button type="button" data-animation-step-back=""
              title="Step back one frame (ArrowLeft)"
              onClick={() => controller.stepFrameBy(-1)}>‹ Frame</button>
            <button type="button" data-animation-step-forward=""
              title="Step forward one frame (ArrowRight)"
              onClick={() => controller.stepFrameBy(1)}>Frame ›</button>
            <label className="timeline-field"><span>Speed</span>
              <select aria-label="Playback speed" data-animation-speed-select=""
                value={String(controller.playbackSpeed)}
                onChange={(e) => controller.setPlaybackSpeed(Number(e.target.value))}>
                {speedOptions.map((speed) => (
                  <option key={speed} value={speed}>{speed}×</option>
                ))}
              </select>
            </label>
            <span data-animation-speed-value="">{controller.playbackSpeed}×</span>
          </span>
          <span role="group" aria-label="Grouped key editing">
            <label className="timeline-field">
              <input type="checkbox" data-animation-marker-snap=""
                checked={controller.markerSnapEnabled}
                onChange={(e) => controller.setMarkerSnapEnabled(e.target.checked)} />
              <span>Snap to markers</span>
            </label>
            <span data-animation-selected-key-count="">
              {controller.selectedKeys.length} key(s) selected
            </span>
            <label className="timeline-field"><span>Move by</span>
              <input type="number" step={1} aria-label="Grouped move delta frames"
                data-animation-group-move-delta=""
                value={controller.groupMoveDelta}
                onChange={(e) => controller.setDraft('groupMoveDelta', e.target.value)} />
            </label>
            <button type="button" data-animation-move-selected-keys=""
              disabled={controller.groupedMoveReason !== null}
              title={controller.groupedMoveReason ?? 'Move every selected key by the delta as one undoable edit'}
              onClick={() => controller.moveSelectedKeysByDelta()}>Move keys</button>
          </span>
          <span role="group" aria-label="Shot editing">
            <button type="button" data-animation-split-shot=""
              disabled={controller.splitShotReason !== null}
              title={controller.splitShotReason ?? 'Split the shot at the playhead by inserting a camera cut there'}
              onClick={() => controller.splitSelectedShot()}>Split shot at playhead</button>
            <label className="timeline-field"><span>Shot name</span>
              <input type="text" aria-label="Shot name" data-animation-shot-name=""
                value={controller.shotNameDraft}
                disabled={shotDisabled}
                onChange={(e) => controller.setDraft('shotNameDraft', e.target.value)} />
            </label>
            <label className="timeline-field"><span>Shot group</span>
              <input type="text" aria-label="Shot group" data-animation-shot-group=""
                value={controller.shotGroupDraft}
                disabled={shotDisabled}
                onChange={(e) => controller.setDraft('shotGroupDraft', e.target.value)} />
            </label>
            <button type="button" data-animation-save-shot-metadata=""
              disabled={shotDisabled}
              title={shotDisabled ? 'Select a shot region first' : 'Save shot name/group as one undoable edit'}
              onClick={() => controller.commitSelectedShotMetadata()}>Save shot</button>
            <button type="button" data-animation-move-shot-earlier=""
              disabled={shotDisabled}
              title={shotDisabled ? 'Select a shot region first' : 'Move this shot earlier (all lanes follow)'}
              onClick={() => controller.moveSelectedShot(-1)}>Shot earlier</button>
            <button type="button" data-animation-move-shot-later=""
              disabled={shotDisabled}
              title={shotDisabled ? 'Select a shot region first' : 'Move this shot later (all lanes follow)'}
              onClick={() => controller.moveSelectedShot(1)}>Shot later</button>
          </span>
          <span role="group" aria-label="Animation layer authoring">
            <button type="button" data-animation-layer-bake=""
              disabled={controller.animationLayerBakeReason() !== null}
              title={controller.animationLayerBakeReason() ?? 'Bake composed animation layers into this clip as one undoable edit'}
              onClick={() => controller.bakeAnimationLayers('replace')}>Bake layers</button>
          </span>
          <span role="group" aria-label="Range stretch and rate conversion">
            <label className="timeline-field"><span>Stretch shot to (frames)</span>
              <input type="number" step={1} min={1} aria-label="Stretch selected shot duration frames"
                data-animation-stretch-duration=""
                value={controller.stretchDurationDraft}
                disabled={selectedShot === undefined}
                onChange={(e) => controller.setDraft('stretchDurationDraft', e.target.value)} />
            </label>
            {controller.stretchPreviewSummary !== null && (
              <span data-animation-stretch-summary="">{controller.stretchPreviewSummary}</span>
            )}
            <button type="button" data-animation-apply-stretch=""
              disabled={controller.stretchPreview === null || !controller.stretchPreview.ok}
              title="Previewed with the shared time-remap planner; applies as one undoable edit"
              onClick={() => controller.applyStretchPreview()}>Apply stretch</button>
            <label className="timeline-field"><span>Rate</span>
              <select aria-label="Target clip rate" data-animation-rate-target=""
                value={controller.rateTargetFps}
                onChange={(e) => controller.setDraft('rateTargetFps', e.target.value)}>
                {SUPPORTED_CLIP_FPS.map((fps) => (
                  <option key={fps} value={fps}>{fps} fps</option>
                ))}
              </select>
            </label>
            {controller.ratePreviewSummary !== null && (
              <span data-animation-rate-summary="">{controller.ratePreviewSummary}</span>
            )}
            <button type="button" data-animation-apply-rate=""
              disabled={controller.ratePreview === null || !controller.ratePreview.ok}
              title="Duration-preserving conversion previewed with the shared time-remap planner; applies as one undoable edit"
              onClick={() => controller.applyRatePreview()}>Apply rate</button>
          </span>
          {controller.shotReorderPreview !== null && (
            <span data-animation-shot-reorder-preview="">
              Reorder preview: {controller.shotReorderPreview.boundaryChanges
                .map(
                  (change) =>
                    `${change.shotId} ${change.fromStartFrame}-${change.fromEndFrameExclusive} → ${change.toStartFrame}-${change.toEndFrameExclusive}`,
                )
                .join(' · ')}
              {controller.shotReorderPreview.ok
                ? ''
                : ` · refused: ${controller.shotReorderPreview.errors.map((issue) => issue.message).join(' ')}`}
            </span>
          )}
          {controller.shotError !== null && (
            <span role="status" data-animation-shot-error="">{controller.shotError}</span>
          )}
          {controller.timelineEditStatus !== null && (
            <span role="status" aria-live="polite" data-animation-timeline-edit-status="">
              {controller.timelineEditStatus}
            </span>
          )}
        </div>
      )}
      <div
        className="timeline-grid"
        data-animation-rows=""
        data-animation-row-count={rows.length}
        data-animation-visible-row-count={visibleRows.length}
      >
        <KeyGrid
          controller={controller}
          rows={visibleRows}
          activeClip={activeClip}
          playing={playing}
          endFrame={endFrame}
          selectedCameraId={props.selectedCameraId ?? null}
          selectedNodeId={props.selectedNodeId}
          selectedKey={controller.selectedKey}
          dragState={controller.dragState}
          dragFrame={controller.dragFrame}
          collapsedGroupIds={controller.collapsedGroupIds}
          lockedRowKeys={controller.lockedRowKeys}
        />
        {activeClip !== null && (
          <div className="timeline-playhead-band" aria-hidden="true">
            <span
              className="timeline-playhead"
              style={{ left: `${playheadPct}%` }}
              data-animation-playhead=""
            />
          </div>
        )}
      </div>
    </div>
  )
}

// Snapshot every mutable input used by the grid. In particular, the controller
// keeps its identity across selection, drag and fractional playhead updates.
const KeyGrid = memo(function KeyGrid(props: AnimationTimelineTracksProps & {
  rows: AnimationTimelineController['rows']
  activeClip: AnimationTimelineController['activeClip']
  playing: boolean
  endFrame: number
  selectedCameraId: string | null
  selectedNodeId: string | null
  selectedKey: AnimationTimelineController['selectedKey']
  dragState: AnimationTimelineController['dragState']
  dragFrame: number | null
  collapsedGroupIds: ReadonlySet<string>
  lockedRowKeys: ReadonlySet<string>
}): ReactElement {
  const { controller, rows, activeClip, playing, endFrame } = props
  const ticks = controller.ticks

  const handleKeyPointerMove = (
    event: PointerEvent<HTMLButtonElement>,
  ): void => {
    if (controller.dragState === null) {
      return
    }
    const track = event.currentTarget.closest<HTMLElement>(
      '[data-animation-key-track]',
    )
    if (track === null) {
      return
    }
    const rect = track.getBoundingClientRect()
    controller.updateKeyDrag(event.clientX, rect.left, rect.width)
  }

  const handleKeyDown = (
    row: (typeof rows)[number],
    keyFrame: number,
    event: KeyboardEvent<HTMLButtonElement>,
  ): void => {
    if (playing) {
      return
    }
    if (
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'Delete' ||
      event.key === 'Backspace'
    ) {
      event.preventDefault()
      controller.handleKeyDown(row, keyFrame, event.key)
    }
  }

  return (
    <>
      <div className="timeline-row timeline-ruler-row">
        <span className="timeline-row-spacer" aria-hidden="true">
          Target
        </span>
        <div className="timeline-ruler" aria-hidden="true">
          {ticks.map((tick) => (
            <span
              key={tick}
              className="timeline-tick"
              style={{ left: `${(tick / Math.max(endFrame, 1)) * 100}%` }}
            >
              {tick}
            </span>
          ))}
        </div>
      </div>
      <div className="timeline-rows">
        {rows.map((row) => {
          const targetKind = row.kind === 'camera' ? 'camera' : 'node'
          const targetId =
            row.kind === 'camera' ? row.cameraId ?? row.nodeId : row.nodeId
          const rowLayerId = row.layerId
          const rowKey = rowTargetKey(targetKind, targetId)
          const rowSelected =
            row.kind === 'camera'
              ? props.selectedCameraId === targetId
              : props.selectedNodeId === row.nodeId
          if (row.kind === 'property') {
            // M03 minimal surface: typed-lane diamonds scrub to their key
            // frame; scalar lanes also draw their normalized curve behind
            // the diamonds. Full curve editing is a named follow-up.
            const curvePoints = (row.curve ?? [])
              .map(
                (point) =>
                  `${(point.frame / Math.max(endFrame, 1)) * 100},${100 - point.value01 * 100}`,
              )
              .join(' ')
            return (
              <div
                key={`${row.layerId ?? ''}:${row.propertyTargetKind ?? ''}:${targetId}:${row.property ?? ''}`}
                className="timeline-row"
                data-animation-row-kind="property"
                data-animation-row-property={row.property ?? ''}
                data-animation-row-target-kind={row.propertyTargetKind ?? ''}
                data-animation-row-target-id={targetId}
                data-animation-row-layer-id={row.layerId ?? ''}
                data-animation-row-keyed={row.keyed ? 'true' : 'false'}
                data-animation-row-depth={row.depth}
              >
                <span
                  className="timeline-row-label"
                  style={{ paddingLeft: `${4 + row.depth * 10}px` }}
                  aria-label={`${row.name} property lane`}
                  data-animation-row-label=""
                >
                  {row.layerId === undefined ? row.name : `${row.layerId} · ${row.name}`}
                </span>
                {rowLayerId !== undefined && (
                  <>
                    <button
                      type="button"
                      className="timeline-layer-mute"
                      aria-pressed={controller.animationLayerRowMuted(rowLayerId)}
                      aria-label={`${controller.animationLayerRowMuted(rowLayerId) ? 'Unmute' : 'Mute'} animation layer ${rowLayerId}`}
                      title={controller.animationLayerMuteReason(rowLayerId) ?? 'Toggle this animation layer\'s persisted mute flag as one undoable edit'}
                      data-animation-layer-mute=""
                      data-animation-layer-id={rowLayerId}
                      onClick={() => controller.toggleAnimationLayerMuted(rowLayerId)}
                    >
                      {controller.animationLayerRowMuted(rowLayerId) ? 'Muted' : 'Mute'}
                    </button>
                    <button
                      type="button"
                      className="timeline-layer-bake"
                      disabled={controller.animationLayerBakeReason() !== null}
                      title={controller.animationLayerBakeReason() ?? 'Bake composed animation layers into this clip as one undoable edit'}
                      aria-label={`Bake animation layer ${rowLayerId} with composed clip layers`}
                      data-animation-layer-row-bake=""
                      data-animation-layer-id={rowLayerId}
                      onClick={() => controller.bakeAnimationLayers('replace')}
                    >
                      Bake
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="timeline-row-lock"
                  aria-pressed={controller.isRowLocked(row)}
                  aria-label={`${controller.isRowLocked(row) ? 'Unlock' : 'Lock'} ${row.name} lane`}
                  data-animation-row-lock=""
                  onClick={() => controller.toggleRowLock(row)}
                >
                  {controller.isRowLocked(row) ? 'Locked' : 'Lock'}
                </button>
                <div
                  className="timeline-key-row"
                  data-animation-key-row=""
                  data-animation-property-key-row=""
                  data-animation-row-property={row.property ?? ''}
                  data-animation-key-frames={row.frames.join(',')}
                >
                  {curvePoints.length > 0 && (
                    <svg
                      className="timeline-property-curve"
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        inset: 0,
                        width: '100%',
                        height: '100%',
                      }}
                      data-animation-property-curve=""
                    >
                      <polyline
                        points={curvePoints}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1"
                        vectorEffect="non-scaling-stroke"
                      />
                    </svg>
                  )}
                  {row.frames.map((keyFrame) => (
                    <button
                      key={keyFrame}
                      type="button"
                      className="timeline-key"
                      style={{
                        left: `${(keyFrame / Math.max(endFrame, 1)) * 100}%`,
                        position: 'absolute',
                      }}
                      aria-label={`Property key for ${row.name} at frame ${keyFrame}`}
                      data-animation-property-key=""
                      data-animation-property-key-frame={keyFrame}
                      data-animation-key-frame={keyFrame}
                      onClick={() => controller.scrub(keyFrame)}
                    />
                  ))}
                </div>
              </div>
            )
          }
          return (
            <div
              key={`${row.layerId ?? ''}:${rowKey}`}
              className="timeline-row"
              data-animation-row-kind={row.kind}
              data-animation-row-node-id={
                row.kind === 'camera' ? '' : row.nodeId
              }
              data-animation-row-camera-id={
                row.kind === 'camera' ? targetId : ''
              }
              data-animation-row-layer-id={row.layerId ?? ''}
              data-animation-row-keyed={row.keyed ? 'true' : 'false'}
              data-animation-row-depth={row.depth}
            >
              {row.kind === 'group' && (
                <button
                  type="button"
                  className="timeline-folder-toggle"
                  aria-expanded={!props.collapsedGroupIds.has(row.nodeId)}
                  aria-label={`${props.collapsedGroupIds.has(row.nodeId) ? 'Expand' : 'Collapse'} ${row.name} folder`}
                  title={`${props.collapsedGroupIds.has(row.nodeId) ? 'Expand' : 'Collapse'} track folder`}
                  data-animation-folder-toggle=""
                  data-animation-folder-id={row.nodeId}
                  onClick={() => controller.toggleGroupCollapsed(row.nodeId)}
                >
                  {props.collapsedGroupIds.has(row.nodeId) ? '▸' : '▾'}
                </button>
              )}
              <button
                type="button"
                className="timeline-row-label"
                style={{ paddingLeft: `${4 + row.depth * 10}px` }}
                aria-pressed={rowSelected}
                aria-label={`Select ${row.name}`}
                data-animation-row-label=""
                data-animation-row-node-id={
                  row.kind === 'camera' ? '' : row.nodeId
                }
                data-animation-row-camera-id={
                  row.kind === 'camera' ? targetId : ''
                }
                onClick={() => {
                  if (row.kind === 'camera') {
                    controller.selectCamera(targetId)
                  } else {
                    controller.selectNode(row.nodeId)
                  }
                }}
              >
                {row.name}
              </button>
              <button
                type="button"
                className="timeline-row-lock"
                aria-pressed={controller.isRowLocked(row)}
                aria-label={`${controller.isRowLocked(row) ? 'Unlock' : 'Lock'} ${row.name} lane`}
                data-animation-row-lock=""
                onClick={() => controller.toggleRowLock(row)}
              >
                {controller.isRowLocked(row) ? 'Locked' : 'Lock'}
              </button>
              <div
                className="timeline-key-row"
                data-animation-key-row=""
                data-animation-key-track=""
                data-animation-row-node-id={
                  row.kind === 'camera' ? '' : row.nodeId
                }
                data-animation-row-camera-id={
                  row.kind === 'camera' ? targetId : ''
                }
                data-animation-key-frames={row.frames.join(',')}
              >
                {row.frames.map((keyFrame) => {
                  const isDragging = controller.isDraggingKey(
                    targetKind,
                    targetId,
                    keyFrame,
                  )
                  const shownFrame = isDragging
                    ? (controller.dragFrame ?? keyFrame)
                    : keyFrame
                  const isSelected = controller.isSelectedKey(
                    targetKind,
                    targetId,
                    keyFrame,
                  )
                  return (
                    <button
                      key={keyFrame}
                      type="button"
                      className={
                        isDragging
                          ? 'timeline-key timeline-key--dragging'
                          : 'timeline-key'
                      }
                      style={{
                        left: `${(shownFrame / Math.max(endFrame, 1)) * 100}%`,
                      }}
                      aria-label={`Key for ${row.name} at frame ${keyFrame}`}
                      aria-pressed={isSelected}
                      disabled={playing}
                      data-animation-key-frame={keyFrame}
                      data-animation-key-target-kind={targetKind}
                      data-animation-key-node-id={
                        row.kind === 'camera' ? '' : row.nodeId
                      }
                      data-animation-key-camera-id={
                        row.kind === 'camera' ? targetId : ''
                      }
                      onClick={(event) => {
                        if (controller.consumeSuppressedClick()) {
                          return
                        }
                        if (event.shiftKey || event.metaKey || event.ctrlKey) {
                          controller.toggleKeySelection(targetKind, targetId, keyFrame)
                        } else {
                          controller.selectKey(targetKind, targetId, keyFrame)
                        }
                      }}
                      onPointerDown={(event) => {
                        if (playing || activeClip === null) {
                          return
                        }
                        // M05 repair: Shift/Ctrl/Cmd pointerdown must NOT
                        // begin a drag — beginKeyDrag resets the selected
                        // key set, which would toggle the key straight back
                        // out on the following click. Modifier gestures are
                        // pure set toggles handled by onClick; plain
                        // pointerdown keeps drag + plain-click select.
                        if (event.shiftKey || event.metaKey || event.ctrlKey) {
                          return
                        }
                        controller.beginKeyDrag(targetKind, targetId, keyFrame)
                        try {
                          event.currentTarget.setPointerCapture(
                            event.pointerId,
                          )
                        } catch {
                          // Pointer capture is a drag nicety; capture loss
                          // still leaves click/keyboard selection working.
                        }
                      }}
                      onPointerMove={handleKeyPointerMove}
                      onPointerUp={() => controller.finishKeyDrag()}
                      onPointerCancel={() => controller.cancelKeyDrag()}
                      onKeyDown={(event) =>
                        handleKeyDown(row, keyFrame, event)
                      }
                    />
                  )
                })}
              </div>
            </div>
          )
        })}
        {activeClip !== null && rows.length === 0 && (
          <p className="timeline-empty" data-animation-rows-empty="">
            No keyed targets · select a part or pivot, then Add Keyframe
          </p>
        )}
      </div>
    </>
  )
})
