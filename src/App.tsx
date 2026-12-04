import { APP_ID, APP_NAME } from './appInfo'
import './App.css'

const parts = ['Building', 'Sign', 'Awning']

const tools = ['Move', 'Rotate', 'Resize', 'Shape', 'Paint']

const views = ['Front', 'Side', 'Top', 'Pan', 'Frame']

export default function App() {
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

        <div className="toolbar-group toolbar-group--right" aria-label="Camera views">
          {views.map((view) => (
            <button key={view} type="button">
              {view}
            </button>
          ))}
        </div>
      </header>

      <main className="workspace">
        <section className="viewport" aria-label="3D viewport">
          <div className="viewport-placeholder">
            <p className="viewport-title">Viewport</p>
            <p className="viewport-copy">Orbit by dragging empty space. Two-finger scroll to zoom.</p>
          </div>
        </section>

        <aside className="parts-panel" aria-label="Parts panel">
          <div className="panel-heading">
            <h2>Parts</h2>
            <button type="button" className="add-button">
              Add
            </button>
          </div>

          <ul className="parts-list">
            {parts.map((part) => (
              <li key={part}>
                <span className="part-swatch" aria-hidden="true" />
                {part}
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
