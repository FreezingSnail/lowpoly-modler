/**
 * Compact material inspector (M6): edits the selected face binding's
 * named material (name, colour, unlit/emissive/mapTint/alpha) through
 * the shared pure patch op — the same code the MCP planner wraps, so
 * GUI and scripted results agree exactly. Apply commits one undo step;
 * Cancel/Escape reverts inputs. Material edits never touch textures.
 * No transient preview: commits invalidate via the render fingerprint.
 */

import { useEffect, useState } from 'react'
import type { ProjectDocument } from '../editor/document'
import type { PartViewState } from '../editor/editability'
import {
  applyMaterialDraft,
  draftErrors,
  draftFromRecord,
  resolveMaterialInspector,
  type MaterialDraft,
} from './materialInspectorModel'

export interface MaterialInspectorProps {
  document: ProjectDocument
  faceIds: readonly string[]
  viewState: PartViewState
  /** Commit the next document as one undo step; returns whether it applied. */
  onCommit: (next: ProjectDocument) => boolean
}

function TripleInputs({
  label,
  prefix,
  values,
  disabled,
  onChange,
}: {
  label: string
  prefix: string
  values: [string, string, string]
  disabled: boolean
  onChange: (index: number, value: string) => void
}) {
  return (
    <label>
      {label}
      {values.map((value, index) => (
        <input
          key={index}
          data-material={`${prefix}-${index}`}
          value={value}
          placeholder="—"
          disabled={disabled}
          onChange={(event) => onChange(index, event.target.value)}
        />
      ))}
    </label>
  )
}

export default function MaterialInspector({
  document,
  faceIds,
  viewState,
  onCommit,
}: MaterialInspectorProps) {
  const state = resolveMaterialInspector(document, faceIds, viewState)
  const bound = state.kind === 'bound' ? state : null
  const [draft, setDraft] = useState<MaterialDraft | null>(() =>
    bound === null ? null : draftFromRecord(bound.record),
  )
  const [applyError, setApplyError] = useState<string | null>(null)

  useEffect(() => {
    setApplyError(null)
    setDraft(bound === null ? null : draftFromRecord(bound.record))
    // Reset whenever the bound material identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bound?.materialId])

  if (state.kind === 'missing') {
    return (
      <section data-material-inspector="">
        <h3>Material</h3>
        <p>
          {state.reason === 'no-selection'
            ? 'Select a face to inspect its named material.'
            : 'Selected faces have no named material.'}
        </p>
      </section>
    )
  }

  if (state.kind === 'mixed') {
    return (
      <section data-material-inspector="">
        <h3>Material</h3>
        <p data-material-mixed="">mixed selection — select faces with one binding to edit</p>
        <ul>
          {state.bindings.map((binding) => (
            <li key={binding.materialId ?? '(none)'}>
              {binding.name ?? '(unassigned)'}: {binding.faceCount} faces · {binding.partCount} parts
            </li>
          ))}
        </ul>
        <button type="button" data-material-apply="" disabled>
          Apply
        </button>
      </section>
    )
  }

  if (draft === null || bound === null) {
    return (
      <section data-material-inspector="">
        <h3>Material</h3>
        <p>{bound?.record.name ?? ''}</p>
      </section>
    )
  }
  const activeBound = bound

  const errors = draftErrors(draft)
  const allDisabled = !activeBound.enablement.all
  const applyDisabled = allDisabled || errors.length > 0
  const set = (patch: Partial<MaterialDraft>) =>
    setDraft((current) => (current === null ? current : { ...current, ...patch }))
  const reset = () => setDraft(draftFromRecord(activeBound.record))
  const apply = () => {
    const result = applyMaterialDraft(document, activeBound.materialId, draft, viewState.lockedPartIds)
    if (result.ok) {
      setApplyError(null)
      onCommit(result.document)
    } else {
      setApplyError(result.message)
    }
  }

  return (
    <section
      data-material-inspector=""
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          reset()
        }
      }}
    >
      <h3>Material</h3>
      <p data-material-users="">
        {activeBound.faceCount} faces · {activeBound.partCount} parts
        {activeBound.userPartNames.length > 0 ? ` · ${activeBound.userPartNames.join(', ')}` : ''}
      </p>
      {!activeBound.enablement.all && (
        <p data-material-disabled-reason="">{activeBound.enablement.reasons.join('; ')}</p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (!applyDisabled) apply()
        }}
      >
        <label>
          Name
          <input
            data-material-name=""
            value={draft.name}
            disabled={allDisabled}
            onChange={(event) => set({ name: event.target.value })}
          />
        </label>
        <label>
          Colour
          <input
            type="color"
            data-material-color=""
            value={draft.colorHex}
            disabled={allDisabled}
            onChange={(event) => set({ colorHex: event.target.value })}
          />
        </label>
        <label>
          Unlit
          <input
            type="checkbox"
            data-material-unlit=""
            checked={draft.unlit}
            disabled={allDisabled}
            onChange={(event) => set({ unlit: event.target.checked })}
          />
        </label>
        <TripleInputs
          label="Emissive"
          prefix="emissive"
          values={draft.emissive}
          disabled={allDisabled || !activeBound.enablement.emissive}
          onChange={(index, value) =>
            set({
              emissive: draft.emissive.map((v, i) => (i === index ? value : v)) as [string, string, string],
            })
          }
        />
        <label>
          Emission strength
          <input
            data-material-emissive-strength=""
            value={draft.emissiveStrength}
            disabled={allDisabled || !activeBound.enablement.emissiveStrength}
            onChange={(event) => set({ emissiveStrength: event.target.value })}
          />
        </label>
        <TripleInputs
          label="Map tint"
          prefix="tint"
          values={draft.mapTint}
          disabled={allDisabled || !activeBound.enablement.mapTint}
          onChange={(index, value) =>
            set({
              mapTint: draft.mapTint.map((v, i) => (i === index ? value : v)) as [string, string, string],
            })
          }
        />
        <label>
          Metallic
          <input
            data-material-metallic=""
            value={draft.metallic}
            disabled={allDisabled}
            onChange={(event) => set({ metallic: event.target.value })}
          />
        </label>
        <label>
          Roughness
          <input
            data-material-roughness=""
            value={draft.roughness}
            disabled={allDisabled}
            onChange={(event) => set({ roughness: event.target.value })}
          />
        </label>
        <label>
          Side mode
          <select
            data-material-double-sided=""
            value={draft.doubleSided}
            disabled={allDisabled}
            onChange={(event) =>
              set({ doubleSided: event.target.value as MaterialDraft['doubleSided'] })
            }
          >
            <option value="">Unspecified</option>
            <option value="true">Double-sided</option>
            <option value="false">Front only</option>
          </select>
        </label>
        <label>
          Opacity (0–255)
          <input
            data-material-opacity=""
            value={draft.opacity}
            disabled={allDisabled}
            onChange={(event) => set({ opacity: event.target.value })}
          />
        </label>
        <label>
          Alpha mode
          <select
            data-material-alpha-mode=""
            value={draft.alphaMode}
            disabled={allDisabled}
            onChange={(event) => set({ alphaMode: event.target.value as MaterialDraft['alphaMode'] })}
          >
            <option value="">Unspecified</option>
            <option value="OPAQUE">OPAQUE</option>
            <option value="MASK">MASK</option>
            <option value="BLEND">BLEND</option>
          </select>
        </label>
        <label>
          Alpha cutoff
          <input
            data-material-alpha-cutoff=""
            value={draft.alphaCutoff}
            disabled={allDisabled || !activeBound.enablement.alphaCutoff}
            onChange={(event) => set({ alphaCutoff: event.target.value })}
          />
        </label>
        {errors.length > 0 && (
          <p data-material-errors="" role="alert">
            {errors.join('; ')}
          </p>
        )}
        {applyError !== null && (
          <p data-material-apply-error="" role="alert">
            {applyError}
          </p>
        )}
        <button type="submit" data-material-apply="" disabled={applyDisabled}>
          Apply
        </button>
        <button type="button" data-material-cancel="" onClick={reset}>
          Cancel
        </button>
      </form>
    </section>
  )
}
