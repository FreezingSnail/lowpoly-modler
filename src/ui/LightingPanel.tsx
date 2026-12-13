/**
 * Accessible lighting panel (P01).
 *
 * One disclosure consolidating the former toolbar Light group, glow and
 * the dithered-lighting toggle. Sections: Shading, Sun, Ambient, Points.
 * Open state is local to this component (transient, never persisted);
 * values are controlled by App via `patchPresentation`, so add/remove,
 * reset, glow and undo retain existing values across close/reopen.
 * Escape closes the panel and returns focus to the disclosure toggle.
 * All existing data hooks, aria labels, limits and disabled states are
 * preserved verbatim from the toolbar group.
 *
 * The session-only Helpers toggle is rendered only when the caller
 * supplies `helpersVisible` — that seam lands with L03; no helper
 * state is invented here.
 */

import { useRef, useState, type KeyboardEvent } from 'react'
import type { ProjectPresentationPatch } from '../editor/document'
import {
  addPointLightPatch,
  ambientLightPatch,
  canAddPointLight,
  directionalLightPatch,
  hexToRgb,
  isLightingPanelEscapeKey,
  nextLightingPanelDisclosure,
  removePointLightPatch,
  rgbToHex,
  toggleGlowPatch,
  updatePointLightPatch,
  type LightingControlValues,
  type LightingPanelDisclosureState,
} from './lightingControls'

export interface LightingPanelProps {
  values: LightingControlValues
  /** Dithered lighting master toggle (Shading section). */
  ditheredLighting: boolean
  /** Session editing lock; disables every control when true. */
  disabled: boolean
  onPatch: (patch: ProjectPresentationPatch) => void
  /** Initial disclosure state (default closed). */
  initiallyOpen?: boolean
  /** Session-only helpers visibility (L03). Omit until L03 lands. */
  helpersVisible?: boolean
  onHelpersVisibleChange?: (visible: boolean) => void
}

export default function LightingPanel({
  values,
  ditheredLighting,
  disabled,
  onPatch,
  initiallyOpen = false,
  helpersVisible,
  onHelpersVisibleChange,
}: LightingPanelProps) {
  const [disclosure, setDisclosure] = useState<LightingPanelDisclosureState>({
    open: initiallyOpen,
    returnFocus: false,
  })
  const toggleRef = useRef<HTMLButtonElement>(null)
  const { open } = disclosure

  const applyDisclosure = (event: Parameters<typeof nextLightingPanelDisclosure>[1]) => {
    const next = nextLightingPanelDisclosure(disclosure, event)
    setDisclosure(next)
    if (next.returnFocus) {
      // Focus return happens after the panel unmounts its inputs.
      queueMicrotask(() => toggleRef.current?.focus())
    }
  }

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isLightingPanelEscapeKey(event.key)) {
      event.preventDefault()
      applyDisclosure('escape')
    }
  }

  return (
    <div className="lighting-panel" onKeyDown={handlePanelKeyDown}>
      <button
        ref={toggleRef}
        type="button"
        id="lighting-panel-toggle"
        className="lighting-panel-toggle"
        data-lighting-panel-toggle=""
        aria-expanded={open}
        aria-controls="lighting-panel"
        onClick={() => applyDisclosure('toggle')}
      >
        <span className="camera-group-label">Light</span>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div
          id="lighting-panel"
          className="toolbar-group lighting-group lighting-panel-body"
          role="group"
          aria-label="Lighting"
          data-lighting-panel=""
        >
          <fieldset className="lighting-panel-section">
            <legend>Shading</legend>
            <button
              type="button"
              aria-pressed={ditheredLighting}
              data-dithered-lighting-toggle=""
              disabled={disabled}
              onClick={() =>
                onPatch({ ditheredLighting: !ditheredLighting })
              }
            >
              Dithered lighting
            </button>
            <button
              type="button"
              aria-pressed={values.glow}
              data-glow-toggle=""
              disabled={disabled}
              onClick={() => onPatch(toggleGlowPatch(values.glow))}
            >
              Glow
            </button>
            {helpersVisible !== undefined && (
              <button
                type="button"
                aria-pressed={helpersVisible}
                data-lighting-helpers-toggle=""
                disabled={disabled}
                onClick={() => onHelpersVisibleChange?.(!helpersVisible)}
              >
                Helpers
              </button>
            )}
          </fieldset>

          <fieldset className="lighting-panel-section">
            <legend>Sun</legend>
            <input
              type="color"
              aria-label="Directional light color"
              data-directional-color=""
              disabled={disabled}
              value={rgbToHex(values.directional.color)}
              onChange={(event) => {
                const rgb = hexToRgb(event.target.value)
                if (rgb !== null) {
                  onPatch(
                    directionalLightPatch({
                      ...values.directional,
                      color: rgb,
                    }),
                  )
                }
              }}
            />
            <input
              type="number"
              aria-label="Directional light intensity"
              data-directional-intensity=""
              min={0}
              step={0.1}
              disabled={disabled}
              value={values.directional.intensity}
              onChange={(event) => {
                const intensity = Number(event.target.value)
                if (Number.isFinite(intensity) && intensity >= 0) {
                  onPatch(
                    directionalLightPatch({
                      ...values.directional,
                      intensity,
                    }),
                  )
                }
              }}
            />
            {(['x', 'y', 'z'] as const).map((axis) => (
              <input
                key={axis}
                type="number"
                aria-label={`Directional light direction ${axis}`}
                data-directional-direction={axis}
                step={0.5}
                disabled={disabled}
                value={values.directional.direction[axis]}
                onChange={(event) => {
                  const value = Number(event.target.value)
                  if (Number.isFinite(value)) {
                    onPatch(
                      directionalLightPatch({
                        ...values.directional,
                        direction: {
                          ...values.directional.direction,
                          [axis]: value,
                        },
                      }),
                    )
                  }
                }}
              />
            ))}
            {values.directional.customized && (
              <button
                type="button"
                data-directional-reset=""
                disabled={disabled}
                onClick={() => onPatch({ directional: null })}
              >
                Reset dir
              </button>
            )}
          </fieldset>

          <fieldset className="lighting-panel-section">
            <legend>Ambient</legend>
            <input
              type="color"
              aria-label="Ambient light color"
              data-ambient-color=""
              disabled={disabled}
              value={rgbToHex(values.ambient.color)}
              onChange={(event) => {
                const rgb = hexToRgb(event.target.value)
                if (rgb !== null) {
                  onPatch(
                    ambientLightPatch({
                      ...values.ambient,
                      color: rgb,
                    }),
                  )
                }
              }}
            />
            <input
              type="number"
              aria-label="Ambient light intensity"
              data-ambient-intensity=""
              min={0}
              step={0.1}
              disabled={disabled}
              value={values.ambient.intensity}
              onChange={(event) => {
                const intensity = Number(event.target.value)
                if (Number.isFinite(intensity) && intensity >= 0) {
                  onPatch(
                    ambientLightPatch({
                      ...values.ambient,
                      intensity,
                    }),
                  )
                }
              }}
            />
            {values.ambient.customized && (
              <button
                type="button"
                data-ambient-reset=""
                disabled={disabled}
                onClick={() => onPatch({ ambient: null })}
              >
                Reset amb
              </button>
            )}
          </fieldset>

          <fieldset className="lighting-panel-section">
            <legend>Points</legend>
            {values.pointLights.map((light) => (
              <span key={light.id} className="lighting-point-row">
                <input
                  type="color"
                  aria-label={`Point light ${light.id} color`}
                  data-point-color={light.id}
                  disabled={disabled}
                  value={rgbToHex(light.color)}
                  onChange={(event) => {
                    const rgb = hexToRgb(event.target.value)
                    if (rgb !== null) {
                      onPatch(
                        updatePointLightPatch(
                          values.pointLights,
                          light.id,
                          { color: rgb },
                        ),
                      )
                    }
                  }}
                />
                <input
                  type="number"
                  aria-label={`Point light ${light.id} intensity`}
                  data-point-intensity={light.id}
                  min={0}
                  step={0.1}
                  disabled={disabled}
                  value={light.intensity}
                  onChange={(event) => {
                    const intensity = Number(event.target.value)
                    if (Number.isFinite(intensity) && intensity >= 0) {
                      onPatch(
                        updatePointLightPatch(
                          values.pointLights,
                          light.id,
                          { intensity },
                        ),
                      )
                    }
                  }}
                />
                <input
                  type="number"
                  aria-label={`Point light ${light.id} range`}
                  data-point-range={light.id}
                  min={0}
                  step={0.5}
                  disabled={disabled}
                  value={light.range}
                  onChange={(event) => {
                    const range = Number(event.target.value)
                    if (Number.isFinite(range) && range > 0) {
                      onPatch(
                        updatePointLightPatch(values.pointLights, light.id, {
                          range,
                        }),
                      )
                    }
                  }}
                />
                <button
                  type="button"
                  aria-label={`Remove point light ${light.id}`}
                  data-point-remove={light.id}
                  disabled={disabled}
                  onClick={() =>
                    onPatch(removePointLightPatch(values.pointLights, light.id))
                  }
                >
                  ×
                </button>
              </span>
            ))}
            <button
              type="button"
              data-point-add=""
              disabled={disabled || !canAddPointLight(values)}
              onClick={() => onPatch(addPointLightPatch(values))}
            >
              + Point
            </button>
          </fieldset>
        </div>
      )}
    </div>
  )
}
