import { useEffect, useMemo, useRef, useState } from 'react'
import './CommandSearch.css'

export interface EditorCommand {
  readonly id: string
  readonly label: string
  readonly aliases: readonly string[]
  readonly title: string
  readonly detail?: string
  readonly disabled?: boolean
  readonly unavailableReason?: string
  readonly run: () => void
}

export function rankEditorCommands(commands: readonly EditorCommand[], query: string): EditorCommand[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return [...commands]
  return commands
    .map((command, index) => {
      const label = command.label.toLocaleLowerCase()
      const haystack = [label, ...command.aliases].join(' ').toLocaleLowerCase()
      const score = terms.every((term) => haystack.includes(term))
        ? (label.startsWith(query.trim().toLocaleLowerCase()) ? 0 : label.includes(query.trim().toLocaleLowerCase()) ? 1 : 2)
        : Number.POSITIVE_INFINITY
      return { command, index, score }
    })
    .filter((item) => Number.isFinite(item.score))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((item) => item.command)
}

export default function CommandSearch({ commands }: { readonly commands: readonly EditorCommand[] }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const results = useMemo(() => rankEditorCommands(commands, query), [commands, query])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        const target = event.target
        if (target instanceof HTMLElement && (
          target.isContentEditable ||
          target.closest('input, textarea, select, [role="textbox"]') !== null
        )) return
        event.preventDefault()
        setOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  const close = (restoreFocus: boolean): void => {
    setOpen(false)
    setQuery('')
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus())
  }

  return (
    <div className="command-search" data-command-search="">
      <button ref={triggerRef} type="button" className="command-search__trigger" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        Find <kbd>Ctrl K</kbd>
      </button>
      {open && <div className="command-search__popover" role="dialog" aria-label="Find an action" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); close(true) } }}>
        <label className="command-search__label">Find an action
          <input ref={inputRef} type="search" value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="Try bevel, round, frame…" aria-label="Search actions" />
        </label>
        <div className="command-search__results" role="listbox" aria-label="Actions">
          {results.map((command) => <button key={command.id} type="button" role="option" aria-disabled={command.disabled ?? false} disabled={command.disabled} title={command.disabled ? command.unavailableReason : command.title} onClick={() => { command.run(); close(true) }}>
          <span>{command.label}</span>
            {(command.detail || command.disabled) && <small>{command.detail ?? command.unavailableReason ?? 'Unavailable right now'}</small>}
          </button>)}
          {results.length === 0 && <p role="status">No actions found</p>}
        </div>
        <p className="command-search__hint">Enter runs the focused action · Esc closes</p>
      </div>}
    </div>
  )
}
