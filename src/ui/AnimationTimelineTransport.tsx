import type { ReactElement } from 'react'
import {
  formatScale,
  mismatchSummary,
  scaleKeyState,
  scaleKeyStateLabel,
  type AnimationTimelineController,
} from './animationTimelineController'
import AnimationTimelineRepeat from './AnimationTimelineRepeat'
import { useLiveAnimationWorkspace } from './useLiveAnimationWorkspace'

export interface AnimationTimelineTransportProps {
  readonly controller: AnimationTimelineController
}

/**
 * Persistent clip and playback controls. Holds no local state: clip-name and
 * length drafts live on the shared controller so moving the transport between
 * sidebar and dock never loses an edit.
 */
export default function AnimationTimelineTransport({
  controller,
}: AnimationTimelineTransportProps): ReactElement {
  const props = controller.timelineProps
  // F2 live leaf: frame input, scale readout and playing state follow the
  // full workspace snapshot per publish; the shell stays structural.
  const live = useLiveAnimationWorkspace(controller.animationWorkspace)
  const activeClip = props.activeClip
  const endFrame = controller.endFrame
  const liveFrame = live?.frame ?? props.frame
  const scaleState = live === null
    ? controller.scaleState
    : scaleKeyState(props.activeClip, props.selectedNodeId, liveFrame)
  const loopClosure = controller.loopClosure
  const loopOpen = controller.loopOpen
  const playing = live?.playing ?? props.playing
  const displayScale = live === null || props.selectedNodeId === null
    ? props.selectedScale
    : (live.poseOverrides.get(props.selectedNodeId)?.scale ?? props.selectedScale)

  return (
    <>
      <div className="panel-section-heading">
        <h3>Timeline</h3>
        <span className="tool-readout" data-animation-target="">
          {props.selectedNodeName === null ? 'No target' : props.selectedNodeName}
        </span>
      </div>

      <div className="timeline-clip-row">
        <label className="timeline-field">
          <span>Clip</span>
          <select
            value={activeClip?.id ?? ''}
            data-animation-clip-picker=""
            onChange={(event) => controller.selectClip(event.target.value)}
          >
            <option value="">
              {props.document.clips.length === 0 ? 'No clips' : 'Choose a clip'}
            </option>
            {props.document.clips.map((clip) => (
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
          value={controller.newClipName}
          data-animation-new-clip-name=""
          onChange={(event) =>
            controller.setDraft('newClipName', event.target.value)
          }
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              controller.createClip()
            }
          }}
        />
        <button
          type="button"
          data-animation-create-clip=""
          onClick={() => controller.createClip()}
        >
          {activeClip ? 'Add Clip' : 'Create clip'}
        </button>
      </div>

      <details hidden={!activeClip}>
        <summary>Manage clip</summary>
      <div className="timeline-clip-row timeline-clip-manage-row">
        <input
          className="timeline-clip-name-input"
          aria-label="Active clip name"
          value={controller.clipNameDraft}
          data-animation-clip-name-input=""
          disabled={activeClip === null}
          onChange={(event) =>
            controller.setDraft('clipNameDraft', event.target.value)
          }
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              controller.renameClip()
            }
          }}
        />
        <button
          type="button"
          data-animation-rename-clip=""
          disabled={!controller.canRename}
          onClick={() => controller.renameClip()}
        >
          Rename Clip
        </button>
        <button
          type="button"
          data-animation-delete-clip=""
          disabled={activeClip === null}
          onClick={() => controller.deleteClip()}
        >
          Delete Clip
        </button>
      </div>

      </details>

      {activeClip !== null && props.onRepeatNodeTracks !== undefined && (
        <AnimationTimelineRepeat
          document={props.document}
          source={activeClip}
          selectedNodeIds={props.repeatSelectedNodeIds ?? []}
          playing={props.playing}
          onApply={props.onRepeatNodeTracks}
        />
      )}

      <div className="timeline-transport" role="group" aria-label="Playback">
        {props.staged && <strong role="status">Scrubbing discards this pose</strong>}
        <button type="button" data-transport-key=""
          disabled={!activeClip || !props.selectedNodeId || !props.selectedNodeEditable || playing}
          onClick={() => controller.addKey()}>Add Keyframe</button>
        <button
          type="button"
          data-animation-play=""
          aria-pressed={playing}
          disabled={activeClip === null}
          onClick={() => controller.togglePlay()}
        >
          {playing ? 'Pause' : 'Play'}
        </button>
        <button
          type="button"
          data-animation-loop=""
          aria-pressed={activeClip?.loop ?? false}
          disabled={activeClip === null}
          onClick={() => controller.toggleLoop()}
        >
          Loop
        </button>
        <button
          type="button"
          data-animation-auto-key=""
          aria-pressed={props.autoKey}
          title="When armed, a completed Move, Rotate or Resize drag writes one key at the current frame"
          onClick={() => controller.toggleAutoKey()}
        >
          Auto Key
        </button>
        <button
          type="button"
          data-animation-vertex-snap=""
          aria-pressed={props.vertexSnapEnabled}
          title="Round animated model vertices to a PS1-style screen grid while previewing the selected clip"
          onClick={() => controller.toggleVertexSnap()}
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
            value={String(Math.round(liveFrame))}
            disabled={activeClip === null}
            onChange={(event) => controller.scrubFromInput(event.target.value)}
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
            value={controller.lengthDraft}
            disabled={activeClip === null}
            onChange={(event) =>
              controller.setDraft('lengthDraft', event.target.value)
            }
            onBlur={() => controller.commitLength()}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                controller.commitLength()
              }
            }}
          />
        </label>
      </div>

      <div className="timeline-scale-row">
        <span className="timeline-scale-label">Scale</span>
        <span className="timeline-scale-value" data-animation-scale-value="">
          {displayScale === null ? '—' : formatScale(displayScale)}
        </span>
        <span
          className="timeline-scale-state"
          data-animation-scale-state-label=""
        >
          {scaleKeyStateLabel(scaleState)}
        </span>
      </div>

      {activeClip !== null && (
        <div className="timeline-pose-trial" data-animation-pose-trial="">
          <div role="group" aria-label="Pose clipboard (trial)">
            {controller.poseClipboardSummary !== null && (
              <span data-animation-pose-clipboard-summary="">{controller.poseClipboardSummary}</span>
            )}
            <button type="button" data-animation-copy-pose="" disabled={controller.copyPoseReason !== null}
              title={controller.copyPoseReason ?? 'Copy the selected node pose at the current frame'}
              onClick={() => controller.copyPose()}>Copy pose</button>
            <button type="button" data-animation-paste-pose-preview="" disabled={controller.previewPoseReason !== null}
              title={controller.previewPoseReason ?? 'Stage the copied pose at the current frame (no key written)'}
              onClick={() => controller.previewPosePaste()}>Preview paste</button>
            <button type="button" data-animation-paste-pose-apply="" disabled={controller.pastePoseReason !== null}
              title={controller.pastePoseReason ?? 'Write the copied pose as keys at the current frame (one undo step)'}
              onClick={() => controller.applyPosePaste()}>Paste pose</button>
            <button type="button" data-animation-discard-pose-preview="" disabled={controller.posePastePreview === null}
              title="Discard the staged paste preview without writing keys"
              onClick={() => controller.discardPosePastePreview()}>Discard preview</button>
          </div>
          <div role="group" aria-label="Close loop on selection (trial)">
            <label className="timeline-field"><span>Loop from</span>
              <input type="number" step={1} aria-label="Range loop start frame" data-animation-range-loop-start=""
                value={controller.rangeLoopStart} disabled={controller.closeRangeLoopStructuralReason !== null}
                onChange={(e) => controller.setDraft('rangeLoopStart', e.target.value)} />
            </label>
            <label className="timeline-field"><span>to</span>
              <input type="number" step={1} aria-label="Range loop end frame" data-animation-range-loop-end=""
                value={controller.rangeLoopEnd} disabled={controller.closeRangeLoopStructuralReason !== null}
                onChange={(e) => controller.setDraft('rangeLoopEnd', e.target.value)} />
            </label>
            <button type="button" data-animation-close-range-loop="" disabled={controller.closeRangeLoopReason !== null}
              title={controller.closeRangeLoopReason ?? controller.closeRangeLoopReplaceNote ?? 'Write the sampled start pose at the range end on the selected node track only'}
              onClick={() => controller.closeSelectedRangeLoop()}>Close loop on selection</button>
            {controller.closeRangeLoopValidityReason !== null && (
              <span role="status" data-animation-close-range-loop-reason="">{controller.closeRangeLoopValidityReason}</span>
            )}
            {controller.closeRangeLoopReplaceNote !== null && (
              <span data-animation-close-range-loop-replace-note="">{controller.closeRangeLoopReplaceNote}</span>
            )}
          </div>
          {controller.poseTrialStatus !== null && (
            <span role="status" aria-live="polite" data-animation-pose-trial-status="">{controller.poseTrialStatus}</span>
          )}
          <div role="group" aria-label="Motion presets (trial)" data-animation-motion-preset="">
            <label className="timeline-field"><span>Motion</span>
              <select aria-label="Motion preset" data-animation-motion-kind=""
                value={controller.motionPresetKind}
                disabled={controller.motionPresetStructuralReason !== null}
                onChange={(e) => controller.setMotionPresetKind(e.target.value as never)}>
                <option value="spin">Spin</option>
                <option value="bob">Bob</option>
                <option value="swing">Swing</option>
                <option value="shake">Shake</option>
              </select>
            </label>
            <label className="timeline-field"><span>Axis</span>
              <select aria-label="Motion axis" data-animation-motion-axis=""
                value={controller.motionAxis}
                disabled={controller.motionPresetStructuralReason !== null}
                onChange={(e) => controller.setMotionPresetAxis(e.target.value as never)}>
                <option value="x">X</option>
                <option value="y">Y</option>
                <option value="z">Z</option>
              </select>
            </label>
            <label className="timeline-field"><span>Duration (frames)</span>
              <input type="number" step={1} min={1} aria-label="Motion duration frames" data-animation-motion-duration=""
                value={controller.motionDuration}
                disabled={controller.motionPresetStructuralReason !== null}
                onChange={(e) => controller.setMotionPresetDraft('motionDuration', e.target.value)} />
            </label>
            <label className="timeline-field"><span>Strength</span>
              <input type="number" step="any" aria-label="Motion strength" data-animation-motion-strength=""
                value={controller.motionStrength}
                disabled={controller.motionPresetStructuralReason !== null}
                onChange={(e) => controller.setMotionPresetDraft('motionStrength', e.target.value)} />
            </label>
            <label className="timeline-field"><span>Repeat</span>
              <select aria-label="Motion repeat" data-animation-motion-repeat=""
                value={controller.motionRepeat}
                disabled={controller.motionPresetStructuralReason !== null}
                onChange={(e) => controller.setMotionPresetRepeat(e.target.value as never)}>
                <option value="once">Once</option>
                <option value="loop-fill">Loop fill</option>
              </select>
            </label>
            <label className="timeline-field"><span>Seed (shake)</span>
              <input type="number" step={1} min={0} aria-label="Motion seed" data-animation-motion-seed=""
                value={controller.motionSeed}
                disabled={controller.motionPresetStructuralReason !== null}
                onChange={(e) => controller.setMotionPresetDraft('motionSeed', e.target.value)} />
            </label>
            <button type="button" data-animation-motion-preview="" disabled={controller.motionPresetStructuralReason !== null}
              title={controller.motionPresetStructuralReason ?? 'Stage the motion most-displaced pose (no key written)'}
              onClick={() => controller.previewMotionPreset()}>Preview motion</button>
            <button type="button" data-animation-motion-apply="" disabled={controller.motionPresetApplyReason !== null}
              title={controller.motionPresetApplyReason ?? 'Write the previewed motion as ordinary timeline keys (one undo step). Writes keys directly regardless of Auto Key.'}
              onClick={() => controller.applyMotionPreset()}>Apply motion</button>
            <button type="button" data-animation-motion-cancel="" disabled={controller.motionPresetPreview === null}
              title="Cancel the motion preview without writing keys"
              onClick={() => controller.cancelMotionPreset()}>Cancel motion</button>
            <label className="timeline-field">
              <input type="checkbox" data-animation-motion-overwrite=""
                checked={controller.motionOverwrite}
                onChange={(e) => controller.setMotionOverwrite(e.target.checked)} />
              <span>Overwrite existing keys in range</span>
            </label>
            <span data-animation-motion-note="">Spin strength is total degrees (360 = one turn, keyed every ≤45°/≤8 frames); bob/shake strength is amplitude in metres along the axis (m, ≤100); swing strength is peak degrees. Presets write keys directly regardless of Auto Key. Generated keys hold all channels at the start pose for the range (other channels flatten); untracked targets gain a new track from rest pose.</span>
            {controller.motionPresetSummary !== null && (
              <span data-animation-motion-summary="">{controller.motionPresetSummary}</span>
            )}
            {controller.motionPresetClipLoopWarning !== null && (
              <span role="status" data-animation-motion-clip-loop-warning="">{controller.motionPresetClipLoopWarning}</span>
            )}
            {controller.motionPresetUntrackedNote !== null && (
              <span data-animation-motion-untracked-note="">{controller.motionPresetUntrackedNote}</span>
            )}
            {controller.motionPresetCollisionSummary !== null && (
              <span data-animation-motion-collisions="">{controller.motionPresetCollisionSummary}</span>
            )}
            {controller.motionPresetStatus !== null && (
              <span role="status" aria-live="polite" data-animation-motion-status="">{controller.motionPresetStatus}</span>
            )}
          </div>
          {controller.posePastePreview !== null && (
            <span data-animation-pose-paste-preview="">
              Paste preview at frame {controller.posePastePreview.frame}
              {controller.posePastePreview.collisions.length > 0 && <> · overwrites on apply: {controller.posePastePreview.collisions.join(', ')}</>}
              {controller.posePastePreview.skipped.length > 0 && <> · {controller.posePastePreview.skipped.map((s) => s.reason).join(' ')}</>}
            </span>
          )}
        </div>
      )}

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
            onClick={() => controller.closeLoop()}
          >
            Close Loop
          </button>
        </div>
      )}
    </>
  )
}
