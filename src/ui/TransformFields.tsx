/**
 * Compact, collapsed-by-default transform editor for one selected part.
 *
 * Each field keeps a local draft so typing does not rebuild the document on
 * every keystroke. Enter or blur commits only that field through the parent;
 * Escape restores the last document value. A focused field stops accepting
 * external refresh until it blurs, so a gizmo move cannot overwrite typing.
 */

import { useEffect, useRef, useState } from 'react'
import type { GroupRecord, PartRecord } from '../editor/document'
import {
  TRANSFORM_AXES,
  describeTransformField,
  formatTransformFieldValue,
  parseTransformValue,
  readTransformField,
  splitTransformField,
  type TransformField,
} from '../viewport/transformFields'

interface TransformFieldInputProps {
  part: PartRecord
  field: TransformField
  disabled?: boolean
  onCommit: (field: TransformField, value: number) => boolean
  onInvalid: (field: TransformField) => void
}

function TransformFieldInput({
  part,
  field,
  disabled = false,
  onCommit,
  onInvalid,
}: TransformFieldInputProps) {
  const display = readTransformField(part, field)
  const [draft, setDraft] = useState(display)
  const focusedRef = useRef(false)
  const cancelRef = useRef(false)
  const { kind } = splitTransformField(field)

  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(display)
    }
  }, [display])

  const commit = (raw: string): void => {
    const value = parseTransformValue(raw)

    if (value === null) {
      setDraft(display)
      onInvalid(field)
      return
    }

    if (value === Number(display)) {
      setDraft(display)
      return
    }

    if (onCommit(field, value)) {
      setDraft(formatTransformFieldValue(field, value))
    } else {
      setDraft(display)
    }
  }

  const unit = kind === 'position' ? 'metres' : 'degrees'

  return (
    <input
      type="text"
      inputMode="decimal"
      autoComplete="off"
      spellCheck={false}
      className="transform-input"
      data-transform-field={field}
      aria-label={`${describeTransformField(field)} in ${unit}`}
      value={draft}
      disabled={disabled}
      onFocus={() => {
        focusedRef.current = true
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focusedRef.current = false
        if (cancelRef.current) {
          cancelRef.current = false
          setDraft(display)
          return
        }
        commit(draft)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          commit(draft)
        } else if (event.key === 'Escape') {
          event.preventDefault()
          cancelRef.current = true
          setDraft(display)
          event.currentTarget.blur()
        }
      }}
    />
  )
}

interface TransformFieldsProps {
  part: PartRecord
  parentGroup: GroupRecord | null
  /** Locked and hidden parts show their values but reject edits. */
  disabled?: boolean
  onCommit: (field: TransformField, value: number) => boolean
  onInvalid: (field: TransformField) => void
}

export default function TransformFields({
  part,
  parentGroup,
  disabled = false,
  onCommit,
  onInvalid,
}: TransformFieldsProps) {
  const frame = parentGroup === null ? 'scene' : 'parent'
  const frameLabel =
    parentGroup === null ? 'Scene' : `Parent: ${parentGroup.name}`

  return (
    <details className="transform-section" data-transform-section="">
      <summary data-transform-summary="">
        <span>Transform</span>
        <span className="transform-frame-tag" data-transform-frame={frame}>
          {parentGroup === null ? 'Scene' : 'Parent'}
        </span>
      </summary>
      <div className="transform-body">
        <p className="transform-note" data-transform-frame={frame}>
          {frameLabel} · metres / degrees · XYZ Euler
        </p>
        <div className="transform-row transform-row--head" aria-hidden="true">
          <span />
          {TRANSFORM_AXES.map((axisName) => (
            <span key={axisName}>{axisName.toUpperCase()}</span>
          ))}
        </div>
        <div
          className="transform-row"
          role="group"
          aria-label="Position in metres"
        >
          <span className="transform-row-label">Pos m</span>
          {TRANSFORM_AXES.map((axisName) => (
            <TransformFieldInput
              key={`position-${axisName}`}
              part={part}
              field={`position-${axisName}`}
              disabled={disabled}
              onCommit={onCommit}
              onInvalid={onInvalid}
            />
          ))}
        </div>
        <div
          className="transform-row"
          role="group"
          aria-label="Rotation in degrees"
        >
          <span className="transform-row-label">Rot °</span>
          {TRANSFORM_AXES.map((axisName) => (
            <TransformFieldInput
              key={`rotation-${axisName}`}
              part={part}
              field={`rotation-${axisName}`}
              disabled={disabled}
              onCommit={onCommit}
              onInvalid={onInvalid}
            />
          ))}
        </div>
      </div>
    </details>
  )
}
