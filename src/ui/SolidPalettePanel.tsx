import { useMemo, useState } from 'react'
import type { ProjectDocument, Rgba } from '../editor/document'
import type { RemapSolidPaletteCommand } from '../scripting/editDsl'
import type { LiveEditorApi } from '../scripting/liveEditorApi'
import {
  buildRelativeBrightnessMappings,
  inspectSolidPalette,
  solidPaletteWindows,
  type SolidPaletteInventory,
} from '../scripting/solidPalette'

interface Props {
  api: Pick<LiveEditorApi, 'execute'>
  document: ProjectDocument
  revision: number
  partIds: readonly string[]
  onApplied: () => void
}

const rgb = (color: Rgba) => `rgb(${color.slice(0, 3).join(' ')})`

/** The same exact lookup table drives the swatches and the atomic edit. */
export function planPaletteChange(
  inventory: SolidPaletteInventory,
  selected: readonly string[],
  gain: number,
  offset: number,
) {
  if (selected.length > 64) throw new Error('Choose at most 64 colors.')
  const rows = inventory.colors.filter(row => selected.includes(row.color.join(',')))
  const mappings = buildRelativeBrightnessMappings(rows.map(row => row.color), gain, offset)
    .filter(({ from, to }) => from.some((channel, index) => channel !== to[index]))
  const targets = new Map(mappings.map(({ from, to }) => [from.join(','), to]))
  const affected = rows.reduce((n, row) =>
    n + (targets.has(row.color.join(',')) ? row.eligibleFaceCount : 0), 0)
  const commands: RemapSolidPaletteCommand[] = []
  for (const { partId, eligible, protected: skipped } of inventory.partTotals) {
    if (!affected || !eligible) continue
    for (const faceIndexRange of solidPaletteWindows(eligible + skipped)) {
      if (commands.length >= 256) throw new Error('Select fewer parts to keep the edit atomic.')
      commands.push({ type: 'remap-solid-palette' as const, selector: { partId, faceIndexRange }, mappings })
    }
  }
  const chunks = Array.from({ length: Math.ceil(commands.length / 64) },
    (_, i) => ({ commands: commands.slice(i * 64, (i + 1) * 64) }))
  return { affected, targets, chunks }
}

export function SolidPalettePanel({ api, document, revision, partIds, onApplied }: Props) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [gain, setGain] = useState('1.1')
  const [offset, setOffset] = useState('0')
  const [message, setMessage] = useState('')
  const [page, setPage] = useState(0)
  // Build once locally. Reading every MCP page here would rescan the whole
  // selection for each page. The parent keys this draft to the session pin.
  const inventory = useMemo(() => {
    if (!open) return null
    const ids = new Set(partIds)
    return inspectSolidPalette({ ...document, parts: document.parts.filter(p => ids.has(p.id)) })
  }, [document, partIds, open])
  const preview = useMemo(() => {
    if (!inventory || !selected.length) return null
    try {
      return planPaletteChange(inventory, selected, gain.trim() ? Number(gain) : NaN,
        offset.trim() ? Number(offset) : NaN)
    } catch (error) {
      return error instanceof Error ? error.message : 'Invalid adjustment'
    }
  }, [gain, inventory, offset, selected])
  const plan = typeof preview === 'string' ? null : preview
  const cancel = () => {
    setOpen(false)
    setSelected([])
    setPage(0)
    setGain('1.1')
    setOffset('0')
    setMessage('')
  }
  const apply = () => {
    if (!plan?.affected) return
    const result = api.execute({ dslVersion: 1, baseRevision: revision, chunks: plan.chunks })
    if (!result.ok) {
      setMessage(result.issues[0]?.message ?? 'Palette remap failed')
      return
    }
    cancel()
    onApplied()
  }
  return <details className="solid-palette-panel" open={open}
    onToggle={event => event.currentTarget.open ? setOpen(true) : cancel()}>
    <summary>Solid palette</summary>
    {inventory && <>
      <p>{inventory.colors.length} colors · {inventory.examinedFaceCount} faces · {inventory.protectedFaceCount} protected
        ({inventory.exclusions.mapped} mapped, {inventory.exclusions.materialBound} material, {inventory.exclusions.alpha} transparent)</p>
      <div className="solid-palette-swatches" role="group" aria-label="Original solid colors">
        {inventory.colors.slice(page * 64, page * 64 + 64).map(({ color, eligibleFaceCount }) => {
          const key = color.join(',')
          const target = plan?.targets.get(key)
          const checked = selected.includes(key)
          return <label key={key} title={target ? key + ' → ' + target.join(',') : key}>
            <input type="checkbox" checked={checked} disabled={!checked && selected.length >= 64}
              aria-label={`Select ${key} (${eligibleFaceCount} faces)`}
              onChange={() => setSelected(current => checked ? current.filter(id => id !== key) : [...current, key])} />
            <span style={{ background: target
              ? `linear-gradient(135deg, ${rgb(color)} 50%, ${rgb(target)} 50%)` : rgb(color) }} />
            <small>{eligibleFaceCount}</small>
          </label>
        })}
      </div>
      {inventory.colors.length > 64 && <div>
        <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>Previous</button>
        <button type="button" disabled={(page + 1) * 64 >= inventory.colors.length}
          onClick={() => setPage(page + 1)}>Next</button>
      </div>}
      <label>Gain <input type="number" min="0" max="4" step="0.05" value={gain} onChange={e => setGain(e.target.value)} /></label>
      <label>Offset <input type="number" min="-255" max="255" step="1" value={offset} onChange={e => setOffset(e.target.value)} /></label>
      <p aria-live="polite">{selected.length}/64 colors selected · {plan?.affected ?? 0} faces will change</p>
      {typeof preview === 'string' && <p role="alert">{preview}</p>}
      <button type="button" disabled={!plan?.affected} onClick={apply}>Apply palette change</button>
      <button type="button" onClick={cancel}>Cancel</button>
      {message && <p role="status">{message}</p>}
    </>}
  </details>
}
