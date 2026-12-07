import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './index.css'

const root = document.getElementById('root')

if (!root) {
  throw new Error('Root element not found')
}

async function start(): Promise<void> {
  // Test-only bridge for the embedded WebDriver harness. Normal production
  // builds leave VITE_WDIO unset and do not ship the plugin import.
  if (import.meta.env.VITE_WDIO === '1') {
    await import('@wdio/tauri-plugin')
  }

  createRoot(root as HTMLElement).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}

void start()
