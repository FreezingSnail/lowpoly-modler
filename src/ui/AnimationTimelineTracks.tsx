import { memo, type ReactElement, type PointerEvent, type KeyboardEvent } from 'react'
import {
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
  const playheadPct =
    (clampFrame(liveFrame, endFrame) / Math.max(endFrame, 1)) * 100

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
      <div
        className="timeline-grid"
        data-animation-rows=""
        data-animation-row-count={rows.length}
      >
        <KeyGrid
          controller={controller}
          rows={rows}
          activeClip={activeClip}
          playing={playing}
          endFrame={endFrame}
          selectedCameraId={props.selectedCameraId ?? null}
          selectedNodeId={props.selectedNodeId}
          selectedKey={controller.selectedKey}
          dragState={controller.dragState}
          dragFrame={controller.dragFrame}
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
          const rowKey = rowTargetKey(targetKind, targetId)
          const rowSelected =
            row.kind === 'camera'
              ? props.selectedCameraId === targetId
              : props.selectedNodeId === row.nodeId
          return (
            <div
              key={rowKey}
              className="timeline-row"
              data-animation-row-kind={row.kind}
              data-animation-row-node-id={
                row.kind === 'camera' ? '' : row.nodeId
              }
              data-animation-row-camera-id={
                row.kind === 'camera' ? targetId : ''
              }
              data-animation-row-keyed={row.keyed ? 'true' : 'false'}
              data-animation-row-depth={row.depth}
            >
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
                      onClick={() => {
                        if (controller.consumeSuppressedClick()) {
                          return
                        }
                        controller.selectKey(targetKind, targetId, keyFrame)
                      }}
                      onPointerDown={(event) => {
                        if (playing || activeClip === null) {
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
