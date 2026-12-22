import { useEffect, useMemo, useState } from 'react'
import type { ProjectDocument } from '../editor/document'
import { applyPropPalette, inspectPropPalette, PROP_PALETTES, type PropPaletteId } from '../editor/propPalette'
import './PropPalette.css'

export interface PropPaletteProps {
  readonly document: ProjectDocument
  readonly partIds: readonly string[]
  readonly disabled?: boolean
  readonly onPreview: (theme: PropPaletteId | null) => void
  readonly onApply: (theme: PropPaletteId) => void
}

export default function PropPalette({ document, partIds, disabled = false, onPreview, onApply }: PropPaletteProps) {
  const [theme, setTheme] = useState<PropPaletteId | null>(null)
  const summary = useMemo(() => inspectPropPalette(document, partIds), [document, partIds])
  const preview = useMemo(() => theme === null ? null : applyPropPalette(document, partIds, theme), [document, partIds, theme])
  useEffect(() => () => onPreview(null), [])
  const choose = (next: PropPaletteId): void => {
    setTheme(next)
    onPreview(next)
  }
  const reset = (): void => { setTheme(null); onPreview(null) }
  const apply = (): void => { if (theme !== null && summary.changedFaces > 0) onApply(theme) }

  return <section className="prop-palette" data-prop-palette="" aria-label="Assembly palette">
    <header><h3>Assembly palette</h3><span>{partIds.length} part{partIds.length === 1 ? '' : 's'}</span></header>
    <p className="prop-palette__summary" aria-live="polite">
      {summary.changedFaces} palette-ready solid face{summary.changedFaces === 1 ? '' : 's'}
      {summary.skippedMappedFaces ? ` · ${summary.skippedMappedFaces} textured/material faces kept as authored` : ''}
    </p>
    {summary.changedFaces === 0 ? <p className="prop-palette__empty">This selection has no annotated solid colors. Textured and shared-material surfaces are kept as authored.</p> : <>
      <div className="prop-palette__themes" role="group" aria-label="Choose a color theme">
        {Object.values(PROP_PALETTES).map((candidate) => <button key={candidate.id} type="button" disabled={disabled} aria-pressed={theme === candidate.id} onClick={() => choose(candidate.id as PropPaletteId)}>
          <span className="prop-palette__swatches" aria-hidden="true">{(['primary', 'secondary', 'metal', 'accent', 'glass', 'emission'] as const).map((role) => <i key={role} style={{ backgroundColor: `rgb(${candidate.colors[role].slice(0, 3).join(' ')})` }} />)}</span>
          {candidate.name}
        </button>)}
      </div>
      {theme !== null && preview !== null && <p className="prop-palette__preview">Preview: {PROP_PALETTES[theme].name} · {preview.summary.changedFaces} solid faces · original alpha and lighting settings preserved.</p>}
      <div className="prop-palette__actions">
        <button type="button" disabled={disabled || theme === null} onClick={reset}>Reset</button>
        <button type="button" disabled={disabled || theme === null} onClick={reset}>Cancel</button>
        <button type="button" disabled={disabled || theme === null || summary.changedFaces === 0} onClick={apply}>Apply</button>
      </div>
    </>}
  </section>
}
