import { useEffect, useRef, useState } from 'react'
import { APP_ID, APP_NAME } from './appInfo'
import { createProject } from './editor/document'
import {
  createPrimitivePart,
  type PrimitiveKind,
} from './editor/primitives'
import { EditorSession } from './editor/session'
import Viewport, { type ViewportHandle } from './viewport/Viewport'
import './App.css'

const tools = ['Move', 'Rotate', 'Resize', 'Shape', 'Paint']

const primitiveOptions: ReadonlyArray<{
  kind: PrimitiveKind
  label: string
}> = [
  { kind: 'box', label: 'Box' },
  { kind: 'cylinder', label: 'Cylinder' },
  { kind: 'sphere', label: 'Sphere' },
  { kind: 'plane', label: 'Plane' },
]

let idSequence = 0

function createPartId(kind: PrimitiveKind): string {
  idSequence += 1
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${idSequence}`
  return `part-${kind}-${suffix}`
}

function nextPartName(
  parts: ReadonlyArray<{ name: string }>,
  kind: PrimitiveKind,
): string {
  const label = kind.charAt(0).toUpperCase() + kind.slice(1)
  const names = new Set(parts.map((part) => part.name))

  if (!names.has(label)) {
    return label
  }

  let suffix = 2
  while (names.has(`${label} ${suffix}`)) {
    suffix += 1
  }
  return `${label} ${suffix}`
}

/** Spread new parts over the ground grid so each one stays pickable. */
function nextPartSlot(partCount: number): { x: number; z: number } {
  return {
    x: (partCount % 3) * 1.5,
    z: Math.floor(partCount / 3) * 1.5,
  }
}

export default function App() {
  const [session] = useState(
    () => new EditorSession(createProject({ name: 'Untitled project' })),
  )
  const [document, setDocument] = useState(() => session.document)
  const [selectedPartId, setSelectedPartId] = useState<string | null>(null)
  const [interactionMode, setInteractionMode] = useState<'orbit' | 'pan'>(
    'orbit',
  )
  const [addOpen, setAddOpen] = useState(false)
  const viewportRef = useRef<ViewportHandle>(null)
  const addMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => session.subscribe(setDocument), [session])

  useEffect(() => {
    if (!addOpen) {
      return
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setAddOpen(false)
      }
    }

    const onPointerDown = (event: PointerEvent): void => {
      if (
        addMenuRef.current !== null &&
        !addMenuRef.current.contains(event.target as Node)
      ) {
        setAddOpen(false)
      }
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown)

    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [addOpen])

  const handleAdd = (kind: PrimitiveKind): void => {
    const partId = createPartId(kind)
    const basePart = createPrimitivePart({
      id: partId,
      name: nextPartName(document.parts, kind),
      kind,
    })
    const slot = nextPartSlot(document.parts.length)
    const part = {
      ...basePart,
      position: {
        x: basePart.position.x + slot.x,
        y: basePart.position.y,
        z: basePart.position.z + slot.z,
      },
    }

    const applied = session.apply((current) => ({
      ...current,
      parts: [...current.parts, part],
    }))

    setAddOpen(false)
    if (applied) {
      setSelectedPartId(partId)
    }
  }

  return (
    <div className="app" data-app-id={APP_ID}>
      <header className="toolbar" aria-label="Toolbar">
        <span className="brand">{APP_NAME}</span>

        <div className="toolbar-group" aria-label="Transform tools">
          {tools.map((tool) => (
            <button key={tool} type="button">
              {tool}
            </button>
          ))}
        </div>

        <div
          className="toolbar-group toolbar-group--right"
          aria-label="Camera views"
        >
          <button
            type="button"
            onClick={() => viewportRef.current?.setNamedView('front')}
          >
            Front
          </button>
          <button
            type="button"
            onClick={() => viewportRef.current?.setNamedView('side')}
          >
            Side
          </button>
          <button
            type="button"
            onClick={() => viewportRef.current?.setNamedView('top')}
          >
            Top
          </button>
          <button
            type="button"
            aria-pressed={interactionMode === 'pan'}
            onClick={() =>
              setInteractionMode((mode) => (mode === 'pan' ? 'orbit' : 'pan'))
            }
          >
            Pan
          </button>
          <button
            type="button"
            onClick={() => viewportRef.current?.frameSelection()}
            disabled={selectedPartId === null}
          >
            Frame Selection
          </button>
        </div>
      </header>

      <main className="workspace">
        <section className="viewport" aria-label="3D viewport">
          <Viewport
            ref={viewportRef}
            document={document}
            selectedPartId={selectedPartId}
            interactionMode={interactionMode}
            onSelectPart={setSelectedPartId}
          />
        </section>

        <aside className="parts-panel" aria-label="Parts panel">
          <div className="panel-heading">
            <h2>Parts</h2>
            <div className="add-menu-wrap" ref={addMenuRef}>
              <button
                type="button"
                className="add-button"
                aria-haspopup="menu"
                aria-expanded={addOpen}
                onClick={() => setAddOpen((open) => !open)}
              >
                Add
              </button>
              {addOpen && (
                <div className="add-menu" role="menu" aria-label="Add primitive">
                  {primitiveOptions.map((option) => (
                    <button
                      key={option.kind}
                      type="button"
                      role="menuitem"
                      onClick={() => handleAdd(option.kind)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          <ul className="parts-list">
            {document.parts.length === 0 && (
              <li className="parts-empty">
                No parts yet. Use Add to create one.
              </li>
            )}
            {document.parts.map((part) => (
              <li key={part.id}>
                <button
                  type="button"
                  className="part-row"
                  aria-pressed={part.id === selectedPartId}
                  onClick={() => setSelectedPartId(part.id)}
                >
                  <span className="part-swatch" aria-hidden="true" />
                  <span className="part-name">{part.name}</span>
                </button>
              </li>
            ))}
          </ul>

          <div className="panel-section">
            <h3>Snap</h3>
            <p>Grid snap on</p>
          </div>
        </aside>
      </main>
    </div>
  )
}
