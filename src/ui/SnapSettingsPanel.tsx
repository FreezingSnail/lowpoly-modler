/**
 * Snap increment controls shown beside the master Snap toggle.
 *
 * Drafts stay local while typing; blur or Enter commits a valid positive
 * finite value to session state. Invalid text snaps back to the last valid
 * increment, matching the gesture behaviour. These controls never edit the
 * document or add an undo step.
 */

import { useEffect, useState, type KeyboardEvent } from 'react'
import {
  isValidSnapIncrement,
  type SnapSettingKey,
  type SnapSettings,
} from '../viewport/snapSettings'

export interface SnapSettingsPanelProps {
  settings: SnapSettings
  onCommit: (key: SnapSettingKey, value: number) => void
  onRestoreDefaults: () => void
}

function formatDistance(value: number): string {
  return String(value)
}

function formatAngle(value: number): string {
  return String(value)
}

function formatScale(value: number): string {
  return String(value * 100)
}

export default function SnapSettingsPanel({
  settings,
  onCommit,
  onRestoreDefaults,
}: SnapSettingsPanelProps) {
  const [distanceDraft, setDistanceDraft] = useState(
    formatDistance(settings.distance),
  )
  const [angleDraft, setAngleDraft] = useState(
    formatAngle(settings.angleDegrees),
  )
  const [scaleDraft, setScaleDraft] = useState(formatScale(settings.scale))

  useEffect(() => {
    setDistanceDraft(formatDistance(settings.distance))
    setAngleDraft(formatAngle(settings.angleDegrees))
    setScaleDraft(formatScale(settings.scale))
  }, [settings])

  const commitDistance = (): void => {
    const value = Number(distanceDraft)
    if (!isValidSnapIncrement(value)) {
      setDistanceDraft(formatDistance(settings.distance))
      return
    }
    onCommit('distance', value)
  }

  const commitAngle = (): void => {
    const value = Number(angleDraft)
    if (!isValidSnapIncrement(value)) {
      setAngleDraft(formatAngle(settings.angleDegrees))
      return
    }
    onCommit('angleDegrees', value)
  }

  const commitScale = (): void => {
    const percent = Number(scaleDraft)
    if (!isValidSnapIncrement(percent)) {
      setScaleDraft(formatScale(settings.scale))
      return
    }
    onCommit('scale', percent / 100)
  }

  const handleKeyDown = (
    event: KeyboardEvent<HTMLInputElement>,
    reset: () => void,
  ): void => {
    if (event.key === 'Enter') {
      event.preventDefault()
      event.currentTarget.blur()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      reset()
      event.currentTarget.blur()
    }
  }

  return (
    <div
      className="snap-settings"
      role="group"
      aria-label="Snap settings"
      data-snap-settings=""
    >
      <span className="snap-settings-label">Snap Settings</span>
      <label className="snap-field">
        <span>Dist m</span>
        <input
          type="number"
          min={0}
          step={0.05}
          aria-label="Snap distance in metres"
          data-snap-distance=""
          value={distanceDraft}
          onChange={(event) => setDistanceDraft(event.target.value)}
          onBlur={commitDistance}
          onKeyDown={(event) =>
            handleKeyDown(event, () =>
              setDistanceDraft(formatDistance(settings.distance)),
            )
          }
        />
      </label>
      <label className="snap-field">
        <span>Angle °</span>
        <input
          type="number"
          min={0}
          step={1}
          aria-label="Snap angle in degrees"
          data-snap-angle=""
          value={angleDraft}
          onChange={(event) => setAngleDraft(event.target.value)}
          onBlur={commitAngle}
          onKeyDown={(event) =>
            handleKeyDown(event, () =>
              setAngleDraft(formatAngle(settings.angleDegrees)),
            )
          }
        />
      </label>
      <label className="snap-field">
        <span>Scale %</span>
        <input
          type="number"
          min={0}
          step={1}
          aria-label="Snap scale increment in percent"
          data-snap-scale=""
          value={scaleDraft}
          onChange={(event) => setScaleDraft(event.target.value)}
          onBlur={commitScale}
          onKeyDown={(event) =>
            handleKeyDown(event, () => setScaleDraft(formatScale(settings.scale)))
          }
        />
      </label>
      <button
        type="button"
        data-snap-restore-defaults=""
        title="Restore 0.25 m, 15 degrees and 10 percent"
        onClick={onRestoreDefaults}
      >
        Defaults
      </button>
    </div>
  )
}
