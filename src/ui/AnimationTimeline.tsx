/**
 * Animate-mode Timeline pane.
 *
 * The pane is presentational: App owns the session edits and the workspace
 * controller owns the playhead, playback and staged pose. One shared ruler
 * shows a row per keyed target in scene-tree order (see
 * `animationTimelineRows`), plus the selected editable target when unkeyed.
 * Selecting a row selects the same node in the Parts tree and viewport;
 * selecting a key also moves the shared playhead. Keys move by drag, by the
 * frame field, or by arrow keys, and delete by button or Delete key. Every
 * finished move, delete, rename, create or clip delete is one session edit.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import type { Vec3 } from '../editor/document'
import {
  evaluateLoopClosure,
  type LoopClosureMismatch,
} from '../editor/animationPose'
import type { ProjectDocument } from '../editor/document'
import {
  buildTimelineRows,
  frameAtPointer,
  keyMoveError,
  rulerTicks,
  snapFrame,
  type TimelineRow,
} from './animationTimelineRows'

export interface AnimationTimelineProps {
  document: ProjectDocument
  activeClip: AnimationClip | null
  selectedNodeId: string | null
  selectedNodeName: string | null
  /** Whether the selected node can be transformed (editable) right now. */
  selectedNodeEditable: boolean
  /** Current sampled or staged scale of the selected target, when available. */
  selectedScale: Vec3 | null
  frame: number
  playing: boolean
  staged: boolean
  /** Session-only Auto Key switch; visibly armed while a completed drag keys. */
  autoKey: boolean
  onToggleAutoKey: (enabled: boolean) => void
  onCreateClip: (name: string) => void
  onRenameClip: (name: string) => void
  onDeleteClip: () => void
  onSelectClip: (clipId: string) => void
  onSelectNode: (nodeId: string) => void
  onScrub: (frame: number) => void
  onTogglePlay: () => void
  onToggleLoop: () => void
  onCloseLoop: () => void
  /** Session-only preview; applies while a selected clip is playing or paused. */
  vertexSnapEnabled: boolean
  onToggleVertexSnap: () => void
  onSetLength: (endFrame: number) => void
  onSetKey: () => void
  onMoveKey: (nodeId: string, fromFrame: number, toFrame: number) => void
  onDeleteKey: (nodeId: string, frame: number) => void
  /** Selected saved camera for the dedicated camera lane (FL8.10). */
  selectedCameraId?: string | null
  selectedCameraName?: string | null
  selectedCameraLocked?: boolean
  onSelectCamera?: (cameraId: string) => void
  onSetCameraKey?: () => void
  onMoveCameraKey?: (
    cameraId: string,
    fromFrame: number,
    toFrame: number,
  ) => void
  onDeleteCameraKey?: (cameraId: string, frame: number) => void
}

function clampFrame(frame: number, endFrame: number): number {
  return snapFrame(frame, endFrame)
}

function frameLabel(frame: number): string {
  return String(Math.round(frame))
}

function formatScale(scale: Vec3): string {
  const round = (component: number): number =>
    Math.round(component * 1000) / 1000
  return `${round(scale.x)}, ${round(scale.y)}, ${round(scale.z)}`
}

type ScaleKeyState = 'none' | 'no-key' | 'rest' | 'keyed'

function scaleKeyState(
  activeClip: AnimationClip | null,
  selectedNodeId: string | null,
  frame: number,
): ScaleKeyState {
  if (activeClip === null || selectedNodeId === null) {
    return 'none'
  }
  const current = trackKeys(activeClip, selectedNodeId).find(
    (key) => key.frame === clampFrame(frame, activeClip.endFrame),
  )
  if (current === undefined) {
    return 'no-key'
  }
  return current.scale === undefined ? 'rest' : 'keyed'
}

function scaleKeyStateLabel(state: ScaleKeyState): string {
  switch (state) {
    case 'keyed':
      return 'Scale key at this frame'
    case 'rest':
      return 'Key here inherits rest scale'
    case 'no-key':
      return 'No scale key at this frame'
    case 'none':
      return 'No target'
  }
}

function trackKeys(clip: AnimationClip | null, nodeId: string | null): PoseKey[] {
  if (clip === null || nodeId === null) {
    return []
  }
  return clip.tracks.find((track) => track.nodeId === nodeId)?.keys ?? []
}

function mismatchChannels(mismatch: LoopClosureMismatch): string {
  const channels: string[] = []
  if (mismatch.position) {
    channels.push('position')
  }
  if (mismatch.rotation) {
    channels.push('rotation')
  }
  if (mismatch.scale) {
    channels.push('scale')
  }
  return channels.join(', ')
}

function mismatchSummary(mismatches: readonly LoopClosureMismatch[]): string {
  return mismatches
    .map(
      (mismatch) =>
        `${mismatch.nodeName} (${mismatch.nodeId}): ${mismatchChannels(mismatch)}`,
    )
    .join(' · ')
}

interface SelectedKey {
  readonly targetKind: 'node' | 'camera'
  readonly nodeId: string
  readonly frame: number
}

function rowTargetKey(targetKind: 'node' | 'camera', id: string): string {
  return `${targetKind}:${id}`
}

export default function AnimationTimeline({
  document,
  activeClip,
  selectedNodeId,
  selectedNodeName,
  selectedNodeEditable,
  selectedScale,
  frame,
  playing,
  staged,
  autoKey,
  onToggleAutoKey,
  onCreateClip,
  onRenameClip,
  onDeleteClip,
  onSelectClip,
  onSelectNode,
  onScrub,
  onTogglePlay,
  onToggleLoop,
  onCloseLoop,
  vertexSnapEnabled,
  onToggleVertexSnap,
  onSetLength,
  onSetKey,
  onMoveKey,
  onDeleteKey,
  selectedCameraId = null,
  selectedCameraName = null,
  selectedCameraLocked = false,
  onSelectCamera,
  onSetCameraKey,
  onMoveCameraKey,
  onDeleteCameraKey,
}: AnimationTimelineProps) {
  const endFrame = activeClip?.endFrame ?? 0
  const keys = trackKeys(activeClip, selectedNodeId)
  const scaleState = scaleKeyState(activeClip, selectedNodeId, frame)
  const loopClosure = useMemo(
    () =>
      activeClip === null
        ? null
        : evaluateLoopClosure(document, activeClip),
    [activeClip, document],
  )
  const loopOpen =
    activeClip?.loop === true &&
    loopClosure !== null &&
    !loopClosure.closed
  const loopState =
    activeClip === null
      ? 'none'
      : !activeClip.loop
        ? 'off'
        : loopOpen
          ? 'open'
          : 'closed'

  const selectedEditableNodeId =
    selectedNodeId !== null && selectedNodeEditable ? selectedNodeId : null
  const rows = useMemo(
    () =>
      buildTimelineRows(
        document,
        activeClip,
        selectedEditableNodeId,
        selectedCameraId,
      ),
    [document, activeClip, selectedEditableNodeId, selectedCameraId],
  )
  const ticks = useMemo(() => rulerTicks(endFrame), [endFrame])

  const [newClipName, setNewClipName] = useState('')
  const [clipNameDraft, setClipNameDraft] = useState(activeClip?.name ?? '')
  const [selectedKey, setSelectedKey] = useState<SelectedKey | null>(null)
  const [moveTarget, setMoveTarget] = useState('0')
  const [lengthDraft, setLengthDraft] = useState(String(endFrame))
  const [keyError, setKeyError] = useState<string | null>(null)
  const [dragFrame, setDragFrame] = useState<number | null>(null)
  const dragRef = useRef<{
    targetKind: 'node' | 'camera'
    nodeId: string
    fromFrame: number
  } | null>(null)
  const suppressClickRef = useRef(false)

  useEffect(() => {
    setLengthDraft(String(endFrame))
  }, [activeClip?.id, endFrame])

  useEffect(() => {
    setClipNameDraft(activeClip?.name ?? '')
  }, [activeClip?.id, activeClip?.name])

  useEffect(() => {
    setSelectedKey(null)
    setKeyError(null)
    dragRef.current = null
    setDragFrame(null)
  }, [activeClip?.id])

  useEffect(() => {
    if (selectedKey === null) {
      return
    }
    const row = rows.find(
      (candidate) =>
        candidate.kind === 'camera'
          ? selectedKey.targetKind === 'camera' &&
            candidate.cameraId === selectedKey.nodeId
          : selectedKey.targetKind === 'node' &&
            candidate.nodeId === selectedKey.nodeId,
    )
    if (row === undefined || !row.frames.includes(selectedKey.frame)) {
      setSelectedKey(null)
    }
  }, [rows, selectedKey])

  const commitLength = (): void => {
    const next = Number.parseInt(lengthDraft, 10)
    if (!Number.isSafeInteger(next) || next <= 0) {
      setLengthDraft(String(endFrame))
      return
    }
    if (next !== endFrame) {
      onSetLength(next)
    }
  }

  const rowForKey = (selected: SelectedKey | null): TimelineRow | undefined =>
    selected === null
      ? undefined
      : rows.find((row) =>
          row.kind === 'camera'
            ? selected.targetKind === 'camera' &&
              row.cameraId === selected.nodeId
            : selected.targetKind === 'node' &&
              row.nodeId === selected.nodeId,
        )

  const selectKey = (
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void => {
    setSelectedKey({ targetKind, nodeId: targetId, frame: keyFrame })
    setMoveTarget(String(keyFrame))
    setKeyError(null)
    if (targetKind === 'camera') {
      onSelectCamera?.(targetId)
    } else {
      onSelectNode(targetId)
    }
    onScrub(keyFrame)
  }

  const moveKeyForTarget = (
    targetKind: 'node' | 'camera',
    targetId: string,
    fromFrame: number,
    toFrame: number,
  ): void => {
    if (targetKind === 'camera') {
      onMoveCameraKey?.(targetId, fromFrame, toFrame)
    } else {
      onMoveKey(targetId, fromFrame, toFrame)
    }
  }

  const deleteKeyForTarget = (
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void => {
    if (targetKind === 'camera') {
      onDeleteCameraKey?.(targetId, keyFrame)
    } else {
      onDeleteKey(targetId, keyFrame)
    }
  }

  /**
   * Attempt one key move. An occupied or out-of-range destination keeps both
   * keys in place and explains why; a legal move is a single edit when the
   * pointer or keyboard gesture finishes.
   */
  const attemptMove = (
    row: TimelineRow,
    fromFrame: number,
    toFrame: number,
  ): boolean => {
    const targetKind = row.kind === 'camera' ? 'camera' : 'node'
    const targetId = row.kind === 'camera'
      ? row.cameraId ?? row.nodeId
      : row.nodeId
    if (toFrame === fromFrame) {
      return true
    }
    const error = keyMoveError(row.frames, fromFrame, toFrame, endFrame, row.name)
    if (error !== null) {
      setKeyError(error)
      setSelectedKey({ targetKind, nodeId: targetId, frame: fromFrame })
      setMoveTarget(String(fromFrame))
      return false
    }
    moveKeyForTarget(targetKind, targetId, fromFrame, toFrame)
    setSelectedKey({ targetKind, nodeId: targetId, frame: toFrame })
    setMoveTarget(String(toFrame))
    setKeyError(null)
    return true
  }

  const moveSelectedKey = (): void => {
    if (selectedKey === null) {
      return
    }
    const next = Number.parseInt(moveTarget, 10)
    if (!Number.isSafeInteger(next) || next < 0 || next > endFrame) {
      setKeyError(`Frame ${moveTarget} is outside the clip (0–${endFrame})`)
      setMoveTarget(String(selectedKey.frame))
      return
    }
    const row = rowForKey(selectedKey)
    if (row === undefined) {
      return
    }
    attemptMove(row, selectedKey.frame, next)
  }

  const deleteKey = (
    targetKind: 'node' | 'camera',
    targetId: string,
    keyFrame: number,
  ): void => {
    deleteKeyForTarget(targetKind, targetId, keyFrame)
    setSelectedKey(null)
    setKeyError(null)
  }

  const createClip = (): void => {
    const fallback = `Clip ${document.clips.length + 1}`
    const name = newClipName.trim().length === 0 ? fallback : newClipName.trim()
    onCreateClip(name)
    setNewClipName('')
  }

  const renameClip = (): void => {
    const name = clipNameDraft.trim()
    if (activeClip === null || name.length === 0 || name === activeClip.name) {
      return
    }
    onRenameClip(name)
  }

  const finishDrag = (): void => {
    const drag = dragRef.current
    dragRef.current = null
    const target = dragFrame
    setDragFrame(null)
    if (drag === null || target === null || target === drag.fromFrame) {
      return
    }
    const row = rows.find((candidate) =>
      candidate.kind === 'camera'
        ? drag.targetKind === 'camera' &&
          candidate.cameraId === drag.nodeId
        : drag.targetKind === 'node' && candidate.nodeId === drag.nodeId,
    )
    if (row === undefined) {
      return
    }
    suppressClickRef.current = true
    attemptMove(row, drag.fromFrame, target)
  }

  const handleKeyPointerMove = (
    event: React.PointerEvent<HTMLButtonElement>,
  ): void => {
    const drag = dragRef.current
    if (drag === null) {
      return
    }
    const track = event.currentTarget.closest<HTMLElement>(
      '[data-animation-key-track]',
    )
    if (track === null) {
      return
    }
    const rect = track.getBoundingClientRect()
    setDragFrame(
      frameAtPointer(event.clientX, rect.left, rect.width, endFrame),
    )
  }

  const handleKeyDown = (
    row: TimelineRow,
    keyFrame: number,
    event: React.KeyboardEvent<HTMLButtonElement>,
  ): void => {
    if (playing) {
      return
    }
    const targetKind = row.kind === 'camera' ? 'camera' : 'node'
    const targetId = row.kind === 'camera'
      ? row.cameraId ?? row.nodeId
      : row.nodeId
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const delta = event.key === 'ArrowLeft' ? -1 : 1
      const toFrame = snapFrame(keyFrame + delta, endFrame)
      setSelectedKey({ targetKind, nodeId: targetId, frame: keyFrame })
      attemptMove(row, keyFrame, toFrame)
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      deleteKey(targetKind, targetId, keyFrame)
    }
  }

  const selectedRow = rowForKey(selectedKey)
  const canRename =
    activeClip !== null &&
    clipNameDraft.trim().length > 0 &&
    clipNameDraft.trim() !== activeClip.name
  const playheadPct = (clampFrame(frame, endFrame) / Math.max(endFrame, 1)) * 100

  return (
    <section
      className="timeline-panel"
      aria-label="Animation timeline"
      data-animation-timeline=""
      data-active-clip-id={activeClip?.id ?? ''}
      data-animation-frame={frameLabel(frame)}
      data-animation-playing={playing ? 'true' : 'false'}
      data-animation-staged={staged ? 'true' : 'false'}
      data-animation-auto-key-state={autoKey ? 'true' : 'false'}
      data-animation-target-id={selectedNodeId ?? ''}
      data-animation-target-scale={
        selectedScale === null ? '' : formatScale(selectedScale)
      }
      data-animation-scale-key-state={scaleState}
      data-animation-key-count={keys.length}
      data-animation-loop-state={loopState}
      data-animation-loop-mismatch-count={
        loopClosure?.mismatches.length ?? 0
      }
      data-animation-vertex-snap-state={vertexSnapEnabled ? 'true' : 'false'}
      data-animation-row-count={rows.length}
      data-animation-selected-key-frame={selectedKey?.frame ?? ''}
      data-animation-selected-key-node-id={
        selectedKey?.targetKind === 'node' ? selectedKey.nodeId : ''
      }
      data-animation-selected-key-camera-id={
        selectedKey?.targetKind === 'camera' ? selectedKey.nodeId : ''
      }
      data-animation-selected-key-kind={selectedKey?.targetKind ?? ''}
      data-animation-camera-target-id={selectedCameraId ?? ''}
    >
      <div className="panel-section-heading">
        <h3>Timeline</h3>
        <span className="tool-readout" data-animation-target>
          {selectedNodeName === null ? 'No target' : selectedNodeName}
        </span>
      </div>

      <div className="timeline-clip-row">
        <label className="timeline-field">
          <span>Clip</span>
          <select
            value={activeClip?.id ?? ''}
            data-animation-clip-picker=""
            onChange={(event) => {
              if (event.target.value.length > 0) {
                onSelectClip(event.target.value)
              }
            }}
          >
            <option value="">
              {document.clips.length === 0 ? 'No clips' : 'Choose a clip'}
            </option>
            {document.clips.map((clip) => (
              <option key={clip.id} value={clip.id}>
                {clip.name}
              </option>
            ))}
          </select>
        </label>
        <input
          className="timeline-new-clip"
          aria-label="New clip name"
          placeholder="New clip"
          value={newClipName}
          data-animation-new-clip-name=""
          onChange={(event) => setNewClipName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              createClip()
            }
          }}
        />
        <button type="button" data-animation-create-clip="" onClick={createClip}>
          Add Clip
        </button>
      </div>

      <div className="timeline-clip-row timeline-clip-manage-row">
        <input
          className="timeline-clip-name-input"
          aria-label="Active clip name"
          value={clipNameDraft}
          data-animation-clip-name-input=""
          disabled={activeClip === null}
          onChange={(event) => setClipNameDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              renameClip()
            }
          }}
        />
        <button
          type="button"
          data-animation-rename-clip=""
          disabled={!canRename}
          onClick={renameClip}
        >
          Rename Clip
        </button>
        <button
          type="button"
          data-animation-delete-clip=""
          disabled={activeClip === null}
          onClick={onDeleteClip}
        >
          Delete Clip
        </button>
      </div>

      <div className="timeline-transport" role="group" aria-label="Playback">
        <button
          type="button"
          data-animation-play=""
          aria-pressed={playing}
          disabled={activeClip === null}
          onClick={onTogglePlay}
        >
          {playing ? 'Pause' : 'Play'}
        </button>
        <button
          type="button"
          data-animation-loop=""
          aria-pressed={activeClip?.loop ?? false}
          disabled={activeClip === null}
          onClick={onToggleLoop}
        >
          Loop
        </button>
        <button
          type="button"
          data-animation-auto-key=""
          aria-pressed={autoKey}
          title="When armed, a completed Move, Rotate or Resize drag writes one key at the current frame"
          onClick={() => onToggleAutoKey(!autoKey)}
        >
          Auto Key
        </button>
        <button
          type="button"
          data-animation-vertex-snap=""
          aria-pressed={vertexSnapEnabled}
          title="Round animated model vertices to a PS1-style screen grid while previewing the selected clip"
          onClick={onToggleVertexSnap}
        >
          Vertex Snap
        </button>
        <label className="timeline-field">
          <span>Frame</span>
          <input
            type="number"
            min={0}
            max={endFrame}
            step={1}
            aria-label="Current frame"
            data-animation-frame-input=""
            value={frameLabel(frame)}
            disabled={activeClip === null}
            onChange={(event) => {
              onScrub(clampFrame(Number(event.target.value), endFrame))
            }}
          />
        </label>
        <label className="timeline-field">
          <span>Length</span>
          <input
            type="number"
            min={1}
            step={1}
            aria-label="Clip length"
            data-animation-length-input=""
            value={lengthDraft}
            disabled={activeClip === null}
            onChange={(event) => setLengthDraft(event.target.value)}
            onBlur={commitLength}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                commitLength()
              }
            }}
          />
        </label>
      </div>

      <div className="timeline-scale-row">
        <span className="timeline-scale-label">Scale</span>
        <span className="timeline-scale-value" data-animation-scale-value="">
          {selectedScale === null ? '—' : formatScale(selectedScale)}
        </span>
        <span
          className="timeline-scale-state"
          data-animation-scale-state-label=""
        >
          {scaleKeyStateLabel(scaleState)}
        </span>
      </div>

      {loopOpen && loopClosure !== null && (
        <div
          className="timeline-loop-warning"
          role="status"
          aria-live="polite"
          data-animation-loop-warning=""
        >
          <span data-animation-loop-mismatches="">
            Loop seam open · {mismatchSummary(loopClosure.mismatches)}
          </span>
          <button
            type="button"
            data-animation-close-loop=""
            onClick={onCloseLoop}
          >
            Close Loop
          </button>
        </div>
      )}

      <div className="timeline-scroll">
        <input
          className="timeline-frame-range"
          type="range"
          min={0}
          max={Math.max(endFrame, 1)}
          step={1}
          aria-label="Scrub animation frame"
          data-animation-scrub=""
          value={clampFrame(frame, Math.max(endFrame, 1))}
          disabled={activeClip === null}
          onChange={(event) => onScrub(Number(event.target.value))}
        />
        <div
          className="timeline-grid"
          data-animation-rows=""
          data-animation-row-count={rows.length}
        >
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
              const targetId = row.kind === 'camera'
                ? row.cameraId ?? row.nodeId
                : row.nodeId
              const rowKey = rowTargetKey(targetKind, targetId)
              const rowSelected = row.kind === 'camera'
                ? selectedCameraId === targetId
                : selectedNodeId === row.nodeId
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
                        onSelectCamera?.(targetId)
                      } else {
                        onSelectNode(row.nodeId)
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
                      const isDragging =
                        dragRef.current?.targetKind === targetKind &&
                        dragRef.current?.nodeId === targetId &&
                        dragRef.current?.fromFrame === keyFrame &&
                        dragFrame !== null
                      const shownFrame = isDragging ? dragFrame : keyFrame
                      const isSelected =
                        selectedKey?.targetKind === targetKind &&
                        selectedKey?.nodeId === targetId &&
                        selectedKey?.frame === keyFrame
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
                            if (suppressClickRef.current) {
                              suppressClickRef.current = false
                              return
                            }
                            selectKey(targetKind, targetId, keyFrame)
                          }}
                          onPointerDown={(event) => {
                            if (playing || activeClip === null) {
                              return
                            }
                            dragRef.current = {
                              targetKind,
                              nodeId: targetId,
                              fromFrame: keyFrame,
                            }
                            setDragFrame(keyFrame)
                            setSelectedKey({
                              targetKind,
                              nodeId: targetId,
                              frame: keyFrame,
                            })
                            setMoveTarget(String(keyFrame))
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
                          onPointerUp={finishDrag}
                          onPointerCancel={() => {
                            dragRef.current = null
                            setDragFrame(null)
                          }}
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
            playing
          }
          onClick={onSetKey}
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
            playing ||
            onSetCameraKey === undefined
          }
          title={
            selectedCameraLocked
              ? 'Unlock the camera before keying its animation'
              : 'Key the selected saved camera pose at this frame'
          }
          onClick={() => onSetCameraKey?.()}
        >
          Add Camera Key
        </button>
        <button
          type="button"
          data-animation-delete-key=""
          disabled={selectedKey === null || playing}
          onClick={() => {
            if (selectedKey !== null) {
              deleteKey(
                selectedKey.targetKind,
                selectedKey.nodeId,
                selectedKey.frame,
              )
            }
          }}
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
            value={moveTarget}
            disabled={activeClip === null}
            onChange={(event) => setMoveTarget(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                moveSelectedKey()
              }
            }}
          />
        </label>
        <button
          type="button"
          data-animation-move-key=""
          disabled={selectedKey === null || playing}
          onClick={moveSelectedKey}
        >
          Move Key
        </button>
      </div>
      {selectedRow !== undefined && selectedKey !== null && (
        <p className="timeline-selected-key" data-animation-selected-key="">
          Key for {selectedRow.name} at frame {selectedKey.frame}
          {selectedRow.kind === 'camera' ? ' · camera lane' : ''}
          {selectedRow.frames.length > 1
            ? ` · ${selectedRow.frames.length} keys`
            : ''}
        </p>
      )}
      {selectedCameraId !== null && (
        <p className="timeline-selected-camera" data-animation-selected-camera="">
          Camera: {selectedCameraName ?? selectedCameraId}
          {selectedCameraLocked ? ' · locked' : ''}
        </p>
      )}

      <p className="timeline-hint" data-animation-hint="">
        {activeClip === null
          ? 'Add a clip to start. Keys save the selected part or pivot at the current frame.'
          : staged
            ? 'Pose staged in memory · Add Keyframe saves it · scrubbing discards it'
            : autoKey
              ? selectedNodeId === null
                ? 'Auto Key armed · select a part or pivot to key completed drags.'
                : 'Auto Key armed · a completed drag writes one key at this frame.'
              : selectedNodeId === null
                ? 'Select a part or pivot in Parts, then move it and Add Keyframe.'
                : 'Move, rotate or resize the selected target, then Add Keyframe at this frame.'}
      </p>
    </section>
  )
}
