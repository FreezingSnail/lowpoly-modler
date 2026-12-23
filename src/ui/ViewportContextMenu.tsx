import { useEffect, useRef } from 'react'
import type { EditorCommand } from './CommandSearch'
import './ViewportContextMenu.css'

/**
 * X5 trial: context menu rendering the SAME EditorCommand definitions as
 * CommandSearch (run/disabled/unavailableReason/title), so there is one
 * command registry. Opening/hovering never commits; selecting an item runs
 * its existing handler (single undo semantics unchanged) and closes.
 * Standard menu keys: arrows/Home/End move, Enter/Space runs, Esc closes.
 */
export default function ViewportContextMenu({
  commands,
  x,
  y,
  onClose,
}: {
  readonly commands: readonly EditorCommand[]
  readonly x: number
  readonly y: number
  readonly onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const items = () =>
      Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])
    items()[0]?.focus()
    const onPointerDown = (event: PointerEvent): void => {
      if (ref.current !== null && !ref.current.contains(event.target as Node)) onClose()
    }
    const onResize = (): void => onClose()
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('resize', onResize)
    }
  }, [onClose])

  const onKeyDown = (event: React.KeyboardEvent): void => {
    const items = Array.from(
      ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    )
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (items.length === 0) return
      const next =
        index === -1
          ? event.key === 'ArrowDown'
            ? items[0]
            : items[items.length - 1]
          : event.key === 'ArrowDown'
            ? items[(index + 1) % items.length]
            : items[(index - 1 + items.length) % items.length]
      next?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault(); items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault(); items[items.length - 1]?.focus()
    }
  }

  return (
    <div
      ref={ref}
      className="viewport-context-menu"
      role="menu"
      aria-label="Context actions"
      style={{ left: x, top: y }}
      onKeyDown={onKeyDown}
    >
      {commands.map((command) => (
        <button
          key={command.id}
          type="button"
          role="menuitem"
          disabled={command.disabled}
          title={command.disabled ? command.unavailableReason : command.title}
          onClick={() => { onClose(); command.run() }}
        >
          <span>{command.label}</span>
          {(command.detail || command.disabled) && (
            <small>{command.detail ?? command.unavailableReason ?? 'Unavailable right now'}</small>
          )}
        </button>
      ))}
      {commands.length === 0 && <p role="status">No actions for this target</p>}
    </div>
  )
}
