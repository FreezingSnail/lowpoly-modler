/**
 * Browser harness for the sprite-sheet export dialog.
 *
 * Mounts the real dialog under React StrictMode with a deterministic capture
 * stub, so the probe covers native modal focus, settings validation, request
 * supersession, playback, save cancellation and retry without needing WebGL in
 * headless Chrome. The real renderer is covered by the vitest suites.
 */
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { createProject } from '../../../src/editor/document'
import { createPrimitivePart } from '../../../src/editor/primitives'
import {
  normalizeTurntableSettings,
  shotAngles,
} from '../../../src/export/turntableLayout'
import type {
  TurntableCaptureSnapshot,
  TurntableRenderOptions,
  TurntableRenderResult,
} from '../../../src/export/turntableRenderer'
import TurntableDialog from '../../../src/ui/TurntableDialog'
import '../../../src/App.css'

interface CaptureCall {
  shotCount: number
  delayMs: number
  aborted: boolean
}

declare global {
  interface Window {
    __turntableCalls: CaptureCall[]
    __turntableStatuses: string[]
    __turntableCaptureDelay: number
    __turntableSaveCalls: number
    __turntableClosed: boolean
  }
}

window.__turntableCalls = []
window.__turntableStatuses = []
window.__turntableCaptureDelay = 0
window.__turntableSaveCalls = 0
window.__turntableClosed = false

const checks: string[] = []

function check(condition: unknown, label: string): asserts condition {
  if (!condition) {
    throw new Error(`Check failed: ${label}`)
  }
  checks.push(label)
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

async function waitFor<T>(
  read: () => T | null | false | undefined,
  label: string,
  timeout = 8000,
): Promise<T> {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const value = read()
    if (value !== null && value !== undefined && value !== false) {
      return value
    }
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function finish(status: 'pass' | 'fail', detail: unknown): void {
  const result = document.getElementById('result')
  if (result !== null) {
    result.dataset.status = status
    result.textContent = JSON.stringify(detail, null, 2)
  }
  document.body.dataset.result = status
  document.title = `Turntable dialog ${status}`
}

function documentFixture() {
  return createProject({
    name: 'Turntable fixture',
    parts: [
      createPrimitivePart({ id: 'box-a', name: 'Box A', kind: 'box' }),
      createPrimitivePart({ id: 'box-b', name: 'Box B', kind: 'box' }),
    ],
  })
}

/** Deterministic frames; an aborted call deliberately finishes late. */
async function renderFrames(
  snapshot: TurntableCaptureSnapshot,
  options: TurntableRenderOptions = {},
): Promise<TurntableRenderResult> {
  const settings = normalizeTurntableSettings(snapshot.settings)
  const call: CaptureCall = {
    shotCount: settings.shotCount,
    delayMs: window.__turntableCaptureDelay,
    aborted: false,
  }
  window.__turntableCalls.push(call)
  options.signal?.addEventListener('abort', () => {
    call.aborted = true
  })

  await sleep(call.delayMs)
  const anglesDegrees = shotAngles({
    shotCount: settings.shotCount,
    startAngleDegrees: settings.startAngleDegrees,
  })
  const frames = Array.from({ length: settings.shotCount }, (_, frameIndex) => {
    const rgba = new Uint8Array(settings.cellWidth * settings.cellHeight * 4)
    for (let index = 0; index < rgba.length; index += 4) {
      rgba[index] = 40 + frameIndex * 8
      rgba[index + 1] = 90
      rgba[index + 2] = 140
      rgba[index + 3] = 255
    }
    return {
      frameIndex,
      angleDegrees: anglesDegrees[frameIndex],
      relativeAngleDegrees: anglesDegrees[frameIndex],
      width: settings.cellWidth,
      height: settings.cellHeight,
      rgba,
    }
  })

  return {
    frames,
    framing: null as unknown as TurntableRenderResult['framing'],
    settings,
    anglesDegrees,
  }
}

function Harness() {
  const [open, setOpen] = useState(true)
  const [document] = useState(documentFixture)

  if (!open) {
    return <p id="closed">closed</p>
  }

  return (
    <div className="app">
      <TurntableDialog
        snapshot={{
          document,
          hiddenPartIds: new Set(),
          headingDegrees: 40,
          tiltDegrees: -22,
          ditheredLighting: true,
        }}
        projectName={document.name}
        renderFrames={renderFrames}
        onStatus={(message) => window.__turntableStatuses.push(message)}
        onClose={() => {
          window.__turntableClosed = true
          setOpen(false)
        }}
        savePng={async () => {
          window.__turntableSaveCalls += 1
          return window.__turntableSaveCalls === 1
            ? null
            : 'turntable-fixture-sprites.png'
        }}
      />
    </div>
  )
}

function dialog(): HTMLDialogElement {
  const element = document.querySelector('[data-turntable-dialog]')
  check(element instanceof HTMLDialogElement, 'dialog element mounted')
  return element
}

function maybeDialog(): HTMLDialogElement | null {
  const element = document.querySelector('[data-turntable-dialog]')
  return element instanceof HTMLDialogElement ? element : null
}

function state(): string {
  return dialog().dataset.turntableState ?? ''
}

function summary(): string {
  return (
    document.querySelector('[data-turntable-summary]')?.textContent ?? ''
  )
}

function exportButton(): HTMLButtonElement {
  const element = document.querySelector('[data-turntable-export]')
  check(element instanceof HTMLButtonElement, 'export button exists')
  return element
}

function click(selector: string): void {
  const element = document.querySelector(selector)
  check(element instanceof HTMLElement, `${selector} exists`)
  element.click()
}

async function run(): Promise<void> {
  const loaded = await waitFor(
    () => maybeDialog()?.dataset.turntableState === 'ready',
    'initial preview',
  )
  check(loaded, 'initial preview is ready')
  check(dialog().open, 'dialog is open as a modal')
  check(window.innerWidth === 1024, 'viewport is 1024 px wide')
  check(window.innerHeight === 768, 'viewport is 768 px tall')
  check(
    dialog().contains(document.activeElement),
    'focus starts inside the dialog',
  )
  check(summary().includes('256 × 128 px'), 'default sheet dimensions')

  const controls = Array.from(
    dialog().querySelectorAll<HTMLElement>('button, input'),
  )
  check(controls.length >= 14, 'all dialog controls are mounted')
  check(
    controls.every((control) => control.tabIndex >= 0),
    'every control participates in the tab order',
  )
  const body = dialog().querySelector<HTMLElement>('.turntable-dialog-body')
  check(body !== null, 'dialog body exists')
  const dialogRect = dialog().getBoundingClientRect()
  check(
    dialogRect.width <= window.innerWidth &&
      dialogRect.height <= window.innerHeight,
    'dialog fits the 1024 × 768 viewport',
  )
  check(
    getComputedStyle(body).overflowY !== 'hidden',
    'dialog body can scroll when controls exceed the viewport',
  )

  click('[data-turntable-preset="4"]')
  await waitFor(() => summary().includes('256 × 64 px'), 'four-shot sheet')
  check(state() === 'ready', 'four-shot preview is ready')

  // Rapid changes: the first request finishes late but must not win.
  window.__turntableCaptureDelay = 250
  const callsBefore = window.__turntableCalls.length
  click('[data-turntable-preset="8"]')
  await waitFor(
    () =>
      window.__turntableCalls.length > callsBefore &&
      state() === 'capturing',
    'slow capture starts',
  )
  window.__turntableCaptureDelay = 0
  click('[data-turntable-preset="16"]')
  await sleep(30)
  click('[data-turntable-preset="4"]')
  await waitFor(
    () => state() === 'ready' && summary().includes('256 × 64 px'),
    'newest capture wins',
  )
  const calls = window.__turntableCalls
  check(
    calls.some((call) => call.shotCount === 8 && call.aborted),
    'superseded capture is aborted',
  )
  check(
    calls[calls.length - 1]?.shotCount === 4,
    'newest capture uses the current shot count',
  )
  check(!exportButton().disabled, 'current preview enables export')

  // Playback loops through frames and can be paused.
  const readout = () =>
    document.querySelector('[data-turntable-frame-readout]')?.textContent ??
    ''
  const beforePlay = readout()
  click('[data-turntable-play]')
  await sleep(260)
  check(readout() !== beforePlay, 'playback advances the frame scrubber')
  const play = document.querySelector('[data-turntable-play]')
  check(
    play instanceof HTMLButtonElement && play.getAttribute('aria-pressed') === 'true',
    'play button reflects active playback',
  )
  click('[data-turntable-play]')

  // Desktop save cancellation returns to the preview.
  click('[data-turntable-export]')
  await waitFor(
    () =>
      document.querySelector('[data-turntable-save-status]') !== null,
    'cancelled save status',
  )
  check(
    (
      document.querySelector('[data-turntable-save-status]')?.textContent ?? ''
    ).includes('cancelled'),
    'save cancellation is explained',
  )
  check(!window.__turntableClosed, 'cancel keeps the dialog open')
  check(state() === 'ready', 'cancel returns to the preview')

  // A retry after cancellation saves E2E stub bytes and closes.
  check(!exportButton().disabled, 'export remains available after cancel')
  click('[data-turntable-export]')
  await waitFor(() => window.__turntableClosed, 'successful export')
  check(
    window.__turntableStatuses.includes(
      'Exported turntable-fixture-sprites.png',
    ),
    'success status reports the saved name',
  )
}

function main(): void {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Harness />
    </StrictMode>,
  )

  void (async () => {
    try {
      await run()
      finish('pass', { checks })
    } catch (error) {
      finish('fail', {
        checks,
        error: error instanceof Error ? error.stack ?? error.message : error,
      })
    }
  })()
}

main()
