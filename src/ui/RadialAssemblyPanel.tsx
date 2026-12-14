/**
 * Selected-recipe controls for radial assemblies and annular sectors (VUB.6).
 *
 * The panel edits declarative recipe fields and asks the editor for an
 * ephemeral preview on every change. Apply commits through the normal
 * one-undo DSL path, Cancel restores the committed snapshot, and Bake drops
 * recipe ownership while keeping the resolved mesh. Keyboard: Enter applies
 * (form submit), Escape cancels.
 */

import { useEffect, useState } from 'react'
import type {
  AnnularContourDraftPoint,
  AnnularDraft,
  RadialDraft,
  RecipePanelDraft,
  RecipePanelFeedback,
  RecipePanelTarget,
} from './recipePanel'

export interface RadialAssemblyPanelProps {
  target: RecipePanelTarget
  /** Committed recipe signature; a change resets the fields. */
  recipeSignature: string
  initialDraft: RecipePanelDraft
  preview: (draft: RecipePanelDraft) => RecipePanelFeedback
  commit: (draft: RecipePanelDraft) => RecipePanelFeedback
  cancel: () => void
  bake: () => RecipePanelFeedback
  /** Initial status (tests and restored panels); defaults to empty. */
  initialFeedback?: RecipePanelFeedback | null
}

const RECTANGLE_CONTOUR: ReadonlyArray<AnnularContourDraftPoint> = [
  { radial: '0', axial: '0' },
  { radial: '1', axial: '0' },
  { radial: '1', axial: '1' },
  { radial: '0', axial: '1' },
]

function targetKey(target: RecipePanelTarget): string {
  return target.kind === 'radial' ? target.sourceGroupId : target.partId
}

function fieldId(target: RecipePanelTarget, field: string): string {
  return `recipe-${targetKey(target)}-${field}`
}

function Feedback({
  feedback,
}: {
  feedback: RecipePanelFeedback | null
}) {
  if (feedback === null) return null
  return (
    <p
      className={
        feedback.ok
          ? 'panel-hint recipe-feedback'
          : 'panel-hint recipe-feedback recipe-feedback--error'
      }
      role="status"
      aria-live="polite"
      data-recipe-feedback={feedback.ok ? 'ok' : 'error'}
      data-recipe-code={feedback.code ?? ''}
      data-recipe-field={feedback.field ?? ''}
    >
      {feedback.message}
      {feedback.summary !== undefined && (
        <span className="recipe-estimate" data-recipe-estimate="">
          {' · '}
          {feedback.summary}
        </span>
      )}
    </p>
  )
}

function RadialFields({
  target,
  draft,
  onDraft,
}: {
  target: Extract<RecipePanelTarget, { kind: 'radial' }>
  draft: RadialDraft
  onDraft: (draft: RadialDraft) => void
}) {
  return (
    <>
      <div className="recipe-field-grid">
        <label htmlFor={fieldId(target, 'count')}>
          <span>District count</span>
          <input
            id={fieldId(target, 'count')}
            type="number"
            min={1}
            max={256}
            step={1}
            inputMode="numeric"
            data-recipe-field="count"
            value={draft.count}
            onChange={(event) =>
              onDraft({ ...draft, count: event.target.value })
            }
          />
        </label>
        <label htmlFor={fieldId(target, 'radius')}>
          <span>Radius</span>
          <input
            id={fieldId(target, 'radius')}
            type="number"
            min={0.001}
            step={0.1}
            inputMode="decimal"
            data-recipe-field="radius"
            value={draft.radius}
            onChange={(event) =>
              onDraft({ ...draft, radius: event.target.value })
            }
          />
        </label>
        <label htmlFor={fieldId(target, 'phase')}>
          <span>Phase°</span>
          <input
            id={fieldId(target, 'phase')}
            type="number"
            step={1}
            inputMode="decimal"
            data-recipe-field="phaseDegrees"
            value={draft.phaseDegrees}
            onChange={(event) =>
              onDraft({ ...draft, phaseDegrees: event.target.value })
            }
          />
        </label>
        <label htmlFor={fieldId(target, 'sweep')}>
          <span>Sweep°</span>
          <input
            id={fieldId(target, 'sweep')}
            type="number"
            min={-360}
            max={360}
            step={1}
            inputMode="decimal"
            data-recipe-field="sweepDegrees"
            value={draft.sweepDegrees}
            onChange={(event) =>
              onDraft({ ...draft, sweepDegrees: event.target.value })
            }
          />
        </label>
      </div>
      <p className="panel-hint" data-recipe-source="">
        Linked source: <strong>{target.sourceName}</strong> ·{' '}
        {target.recipe.params.includeSource
          ? 'includes the source district'
          : 'copies exclude the source'}
      </p>
    </>
  )
}

function AnnularFields({
  target,
  draft,
  onDraft,
}: {
  target: Extract<RecipePanelTarget, { kind: 'annular' }>
  draft: AnnularDraft
  onDraft: (draft: AnnularDraft) => void
}) {
  const canClearToRectangle = target.recipe.params.contour === undefined
  const updatePoint = (
    index: number,
    patch: Partial<AnnularContourDraftPoint>,
  ): void => {
    const contour = draft.contour
    if (contour === null) return
    onDraft({
      ...draft,
      contour: contour.map((point, pointIndex) =>
        pointIndex === index ? { ...point, ...patch } : point,
      ),
    })
  }
  const removePoint = (index: number): void => {
    const contour = draft.contour
    if (contour === null) return
    onDraft({
      ...draft,
      contour: contour.filter((_, pointIndex) => pointIndex !== index),
    })
  }
  const addPoint = (): void => {
    const contour = draft.contour
    if (contour === null) return
    const last = contour[contour.length - 1] ?? { radial: '0', axial: '0' }
    onDraft({ ...draft, contour: [...contour, { ...last }] })
  }

  return (
    <>
      <div className="recipe-field-grid">
        <label htmlFor={fieldId(target, 'innerRadius')}>
          <span>Inner radius</span>
          <input
            id={fieldId(target, 'innerRadius')}
            type="number"
            min={0.001}
            step={0.1}
            inputMode="decimal"
            data-recipe-field="innerRadius"
            value={draft.innerRadius}
            onChange={(event) =>
              onDraft({ ...draft, innerRadius: event.target.value })
            }
          />
        </label>
        <label htmlFor={fieldId(target, 'outerRadius')}>
          <span>Outer radius</span>
          <input
            id={fieldId(target, 'outerRadius')}
            type="number"
            min={0.001}
            step={0.1}
            inputMode="decimal"
            data-recipe-field="outerRadius"
            value={draft.outerRadius}
            onChange={(event) =>
              onDraft({ ...draft, outerRadius: event.target.value })
            }
          />
        </label>
        <label htmlFor={fieldId(target, 'height')}>
          <span>Height</span>
          <input
            id={fieldId(target, 'height')}
            type="number"
            min={0.001}
            step={0.1}
            inputMode="decimal"
            data-recipe-field="height"
            value={draft.height}
            onChange={(event) =>
              onDraft({ ...draft, height: event.target.value })
            }
          />
        </label>
        <label htmlFor={fieldId(target, 'segments')}>
          <span>Segments</span>
          <input
            id={fieldId(target, 'segments')}
            type="number"
            min={1}
            max={256}
            step={1}
            inputMode="numeric"
            data-recipe-field="segments"
            value={draft.segments}
            onChange={(event) =>
              onDraft({ ...draft, segments: event.target.value })
            }
          />
        </label>
        <label htmlFor={fieldId(target, 'span')}>
          <span>Span°</span>
          <input
            id={fieldId(target, 'span')}
            type="number"
            min={0.001}
            max={360}
            step={1}
            inputMode="decimal"
            data-recipe-field="spanDegrees"
            value={draft.spanDegrees}
            onChange={(event) =>
              onDraft({ ...draft, spanDegrees: event.target.value })
            }
          />
        </label>
      </div>
      <div
        className="recipe-profile"
        role="group"
        aria-label="Annular cross-section profile"
        data-recipe-profile={draft.contour === null ? 'rectangle' : 'contour'}
      >
        <span className="recipe-profile-label">Profile</span>
        {draft.contour === null ? (
          <button
            type="button"
            data-recipe-profile-custom=""
            onClick={() => onDraft({ ...draft, contour: [...RECTANGLE_CONTOUR] })}
          >
            Custom profile
          </button>
        ) : (
          <>
            <button
              type="button"
              data-recipe-profile-rectangle=""
              onClick={() =>
                onDraft({
                  ...draft,
                  contour: canClearToRectangle
                    ? null
                    : RECTANGLE_CONTOUR.map((point) => ({ ...point })),
                })
              }
            >
              {canClearToRectangle ? 'Rectangular section' : 'Rectangle points'}
            </button>
            <ol className="recipe-profile-points">
              {draft.contour.map((point, index) => (
                <li key={index}>
                  <span className="recipe-profile-index">{index + 1}</span>
                  <label>
                    <input
                      type="number"
                      min={0}
                      max={1}
                      step={0.01}
                      aria-label={`Point ${index + 1} radial`}
                      data-recipe-contour-radial={index}
                      value={point.radial}
                      onChange={(event) =>
                        updatePoint(index, { radial: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    <input
                      type="number"
                      min={0}
                      max={1}
                      step={0.01}
                      aria-label={`Point ${index + 1} axial`}
                      data-recipe-contour-axial={index}
                      value={point.axial}
                      onChange={(event) =>
                        updatePoint(index, { axial: event.target.value })
                      }
                    />
                  </label>
                  <button
                    type="button"
                    aria-label={`Remove point ${index + 1}`}
                    data-recipe-contour-remove={index}
                    disabled={draft.contour !== null && draft.contour.length <= 3}
                    onClick={() => removePoint(index)}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ol>
            <button
              type="button"
              data-recipe-contour-add=""
              disabled={draft.contour.length >= 32}
              onClick={addPoint}
            >
              Add point
            </button>
          </>
        )}
      </div>
    </>
  )
}

export default function RadialAssemblyPanel({
  target,
  recipeSignature,
  initialDraft,
  preview,
  commit,
  cancel,
  bake,
  initialFeedback = null,
}: RadialAssemblyPanelProps) {
  const [draft, setDraft] = useState<RecipePanelDraft>(initialDraft)
  const [feedback, setFeedback] = useState<RecipePanelFeedback | null>(
    initialFeedback,
  )

  useEffect(() => {
    setDraft(initialDraft)
    setFeedback(null)
    // Reset only when the committed recipe changes (a preview keeps the same
    // committed signature) or a different recipe is selected.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey(target), recipeSignature])

  const handleDraft = (next: RecipePanelDraft): void => {
    setDraft(next)
    setFeedback(preview(next))
  }

  const handleCancel = (): void => {
    cancel()
    setDraft(initialDraft)
    setFeedback(null)
  }

  const handleApply = (): void => {
    setFeedback(commit(draft))
  }

  const handleBake = (): void => {
    setFeedback(bake())
  }

  return (
    <section
      className="panel-section recipe-panel"
      aria-label={
        target.kind === 'radial'
          ? 'Radial assembly recipe'
          : 'Annular recipe'
      }
      data-recipe-panel={target.kind}
      data-recipe-id={targetKey(target)}
      data-recipe-dirty={feedback?.ok === false ? 'invalid' : 'ready'}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          handleCancel()
        }
      }}
    >
      <div className="panel-section-heading">
        <h3>{target.kind === 'radial' ? 'Radial assembly' : 'Annular sector'}</h3>
        <span className="recipe-badge" data-recipe-badge="">
          Recipe
        </span>
      </div>
      <div className="recipe-form">
        {target.kind === 'radial' ? (
          <RadialFields
            target={target}
            draft={draft.kind === 'radial' ? draft.values : { count: '', radius: '', phaseDegrees: '', sweepDegrees: '' }}
            onDraft={(values) => handleDraft({ kind: 'radial', values })}
          />
        ) : (
          <AnnularFields
            target={target}
            draft={
              draft.kind === 'annular'
                ? draft.values
                : {
                    innerRadius: '',
                    outerRadius: '',
                    height: '',
                    spanDegrees: '',
                    segments: '',
                    contour: null,
                  }
            }
            onDraft={(values) => handleDraft({ kind: 'annular', values })}
          />
        )}
        <Feedback feedback={feedback} />
        <div className="recipe-actions" role="group" aria-label="Recipe actions">
          <button
            type="button"
            data-recipe-apply=""
            aria-keyshortcuts="Enter"
            onClick={handleApply}
          >
            Apply
          </button>
          <button
            type="button"
            data-recipe-cancel=""
            aria-keyshortcuts="Escape"
            onClick={handleCancel}
          >
            Cancel
          </button>
          <button type="button" data-recipe-bake="" onClick={handleBake}>
            Bake to mesh
          </button>
        </div>
        <p className="panel-hint recipe-hint">
          Apply commits one undoable edit · Escape cancels the preview · Bake
          keeps the resolved mesh and drops recipe ownership.
        </p>
      </div>
    </section>
  )
}
