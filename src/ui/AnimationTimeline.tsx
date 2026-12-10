/**
 * Animate-mode Timeline pane.
 *
 * The pane is deliberately presentational: App owns the session edits and the
 * workspace controller owns the playhead, playback and staged pose. This file
 * renders one compact clip picker, a frame ruler with the current target's key
 * markers, frame/length fields, Set Key, key move/delete, Play/Pause and Loop.
 */

import { useEffect, useMemo, useState } from 'react'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import type { Vec3 } from '../editor/document'
import {
  evaluateLoopClosure,
  type LoopClosureMismatch,
} from '../editor/animationPose'
import type { ProjectDocument } from '../editor/document'

export interface AnimationTimelineProps {
  document: ProjectDocument
  activeClip: AnimationClip | null
  selectedNodeId: string | null
  selectedNodeName: string | null
  /** Current sampled or staged scale of the selected target, when available. */
  selectedScale: Vec3 | null
  frame: number
  playing: boolean
  staged: boolean
  onCreateClip: (name: string) => void
  onSelectClip: (clipId: string) => void
  onScrub: (frame: number) => void
  onTogglePlay: () => void
  onToggleLoop: () => void
  onCloseLoop: () => void
  /** Session-only preview; applies while a selected clip is playing or paused. */
  vertexSnapEnabled: boolean
  onToggleVertexSnap: () => void
  onSetLength: (endFrame: number) => void
  onSetKey: () => void
  onMoveKey: (fromFrame: number, toFrame: number) => void
  onDeleteKey: (frame: number) => void
}

function clampFrame(frame: number, endFrame: number): number {
  if (!Number.isFinite(frame)) {
    return 0
  }
  return Math.min(Math.max(Math.round(frame), 0), endFrame)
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

export default function AnimationTimeline({
  document,
  activeClip,
  selectedNodeId,
  selectedNodeName,
  selectedScale,
  frame,
  playing,
  staged,
  onCreateClip,
  onSelectClip,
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
  const [newClipName, setNewClipName] = useState('')
  const [selectedKeyFrame, setSelectedKeyFrame] = useState<number | null>(null)
  const [moveTarget, setMoveTarget] = useState('0')
  const [lengthDraft, setLengthDraft] = useState(String(endFrame))

  useEffect(() => {
    setLengthDraft(String(endFrame))
  }, [activeClip?.id, endFrame])

  useEffect(() => {
    if (
      selectedKeyFrame !== null &&
      !keys.some((key) => key.frame === selectedKeyFrame)
    ) {
      setSelectedKeyFrame(null)
    }
  }, [keys, selectedKeyFrame])

  useEffect(() => {
    setSelectedKeyFrame(null)
  }, [activeClip?.id, selectedNodeId])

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

  const selectKey = (key: PoseKey): void => {
    setSelectedKeyFrame(key.frame)
    setMoveTarget(String(key.frame))
    onScrub(key.frame)
  }

  const moveSelectedKey = (): void => {
    if (selectedKeyFrame === null) {
      return
    }
    const next = Number.parseInt(moveTarget, 10)
    if (!Number.isSafeInteger(next) || next < 0 || next > endFrame) {
      setMoveTarget(String(selectedKeyFrame))
      return
    }
    onMoveKey(selectedKeyFrame, next)
    setSelectedKeyFrame(next)
  }

  const createClip = (): void => {
    const fallback = `Clip ${document.clips.length + 1}`
    const name = newClipName.trim().length === 0 ? fallback : newClipName.trim()
    onCreateClip(name)
    setNewClipName('')
  }

  return (
    <section
      className="timeline-panel"
      aria-label="Animation timeline"
      data-animation-timeline=""
      data-active-clip-id={activeClip?.id ?? ''}
      data-animation-frame={frameLabel(frame)}
      data-animation-playing={playing ? 'true' : 'false'}
      data-animation-staged={staged ? 'true' : 'false'}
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
        <div className="timeline-ruler" aria-hidden="true">
          {Array.from({ length: Math.floor(endFrame / 6) + 1 }, (_, index) => {
            const tick = index * 6
            return (
              <span
                key={tick}
                className="timeline-tick"
                style={{ left: `${(tick / Math.max(endFrame, 1)) * 100}%` }}
              >
                {tick}
              </span>
            )
          })}
        </div>
        <div
          className="timeline-key-row"
          data-animation-key-row=""
          data-animation-key-frames={keys.map((key) => key.frame).join(',')}
        >
          {keys.map((key) => (
            <button
              key={key.frame}
              type="button"
              className="timeline-key"
              style={{
                left: `${(key.frame / Math.max(endFrame, 1)) * 100}%`,
              }}
              aria-label={`Key at frame ${key.frame}`}
              aria-pressed={selectedKeyFrame === key.frame}
              data-animation-key-frame={key.frame}
              onClick={() => selectKey(key)}
            />
          ))}
          {activeClip !== null && (
            <span
              className="timeline-playhead"
              style={{
                left: `${(clampFrame(frame, endFrame) / Math.max(endFrame, 1)) * 100}%`,
              }}
              data-animation-playhead=""
            />
          )}
        </div>
      </div>

      <div className="timeline-key-actions">
        <button
          type="button"
          data-animation-set-key=""
          disabled={activeClip === null || selectedNodeId === null || playing}
          onClick={onSetKey}
        >
          Set Key
        </button>
        <button
          type="button"
          data-animation-delete-key=""
          disabled={selectedKeyFrame === null}
          onClick={() => {
            if (selectedKeyFrame !== null) {
              onDeleteKey(selectedKeyFrame)
              setSelectedKeyFrame(null)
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
          />
        </label>
        <button
          type="button"
          data-animation-move-key=""
          disabled={selectedKeyFrame === null}
          onClick={moveSelectedKey}
        >
          Move Key
        </button>
      </div>

      <p className="timeline-hint" data-animation-hint="">
        {activeClip === null
          ? 'Add a clip to start. Keys save the selected part or pivot at the current frame.'
          : staged
            ? 'Pose staged in memory · Set Key saves it · scrubbing discards it'
            : selectedNodeId === null
              ? 'Select a part or pivot in Parts, then move it and Set Key.'
              : 'Move, rotate or resize the selected target, then Set Key at this frame.'}
      </p>
    </section>
  )
}
