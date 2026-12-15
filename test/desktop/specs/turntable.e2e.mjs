import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { decode as decodePng } from 'fast-png'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-cv6.5', 'wdio')
const MODE = process.env.LOWPOLY_WDIO_FILE_MODE ?? 'success'
const SPRITES_PATH =
  process.env.LOWPOLY_WDIO_SPRITES_PATH ?? path.join(EVIDENCE, 'sprites.png')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 20000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`)
}

async function appState() {
  return browser.execute(() => {
    const app = document.querySelector('.app')
    const viewport = document.querySelector('.viewport-host')
    return {
      partCount: Number(app?.dataset.partCount ?? 0),
      hiddenCount: Number(app?.dataset.hiddenPartCount ?? 0),
      mode: app?.dataset.editorMode ?? '',
      activeClipId: app?.dataset.animationActiveClipId ?? '',
      animationFrame: Number(app?.dataset.animationFrame ?? 0),
      turntableOpen: app?.dataset.turntableOpen === 'true',
      status:
        document.querySelector('.panel-status:not(.panel-status--error)')
          ?.textContent?.trim() ?? '',
      dialogState:
        document
          .querySelector('[data-turntable-dialog]')
          ?.getAttribute('data-turntable-state') ?? '',
      summary:
        document.querySelector('[data-turntable-summary]')?.textContent?.trim() ??
        '',
      saveStatus:
        document
          .querySelector('[data-turntable-save-status]')
          ?.textContent?.trim() ?? '',
      viewportContext: (() => {
        const canvas = viewport?.querySelector('canvas')
        if (!(canvas instanceof HTMLCanvasElement)) return false
        return (canvas.getContext('webgl2') ?? canvas.getContext('webgl')) !== null
      })(),
    }
  })
}

async function clickButton(label) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const buttons = await $('button')
    for (const button of buttons) {
      if (!(await button.isDisplayed())) continue
      if ((await button.getText()).trim() !== label) continue
      if (!(await button.isEnabled())) continue
      await button.click()
      return
    }
    // Export formats live behind the Export disclosure (aoz); open it once.
    if (!label.startsWith('Export ') || attempt === 1) break
    const toggle = await $('[data-export-menu-toggle]')
    if (!(await toggle.isExisting())) break
    await toggle.click()
    await sleep(100)
  }
  throw new Error(`enabled button not found: ${label}`)
}

async function clickAdd(label) {
  await $('.add-button').click()
  await waitFor(async () => (await $$('.add-menu button')).length > 0, {
    label: 'add menu',
  })
  const items = await $$('.add-menu button')
  for (const item of items) {
    if ((await item.getText()).trim() === label) {
      await item.click()
      return
    }
  }
  throw new Error(`add menu item not found: ${label}`)
}

async function dragCanvas() {
  const rect = await browser.execute(() => {
    const canvas = document.querySelector('.viewport-host canvas')
    if (!(canvas instanceof HTMLCanvasElement)) return null
    const bounds = canvas.getBoundingClientRect()
    return {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    }
  })
  if (rect === null) throw new Error('viewport canvas missing')
  const start = {
    x: Math.round(rect.x + rect.width * 0.14),
    y: Math.round(rect.y + rect.height * 0.18),
  }
  await browser.performActions([
    {
      type: 'pointer',
      id: 'turntable-mouse',
      parameters: { pointerType: 'mouse' },
      actions: [
        {
          type: 'pointerMove',
          origin: 'viewport',
          x: start.x,
          y: start.y,
          duration: 0,
        },
        { type: 'pointerDown', button: 0 },
        {
          type: 'pointerMove',
          origin: 'viewport',
          x: start.x + Math.round(rect.width * 0.18),
          y: start.y + Math.round(rect.height * 0.1),
          duration: 250,
        },
        { type: 'pointerUp', button: 0 },
      ],
    },
  ])
  await browser.releaseActions()
  await sleep(400)
}

async function openFixture() {
  await clickButton('Open')
  await waitFor(
    async () => (await appState()).status.includes('Opened'),
    { label: 'open fixture' },
  )
  const state = await appState()
  expect(state.partCount).toBeGreaterThan(0)
}

async function selectDoorSwingFrame12() {
  await clickButton('Animate')
  await waitFor(async () => (await appState()).mode === 'animate', {
    label: 'animate mode',
  })
  const selected = await browser.execute(() => {
    const picker = document.querySelector('[data-animation-clip-picker]')
    if (!(picker instanceof HTMLSelectElement)) return false
    const option = [...picker.options].find(
      (entry) => entry.textContent?.trim() === 'DoorSwing',
    )
    if (option === undefined) return false
    const setter = Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      'value',
    ).set
    setter.call(picker, option.value)
    picker.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })
  expect(selected).toBe(true)
  await waitFor(
    async () => (await appState()).activeClipId.length > 0,
    { label: 'clip selected' },
  )
  await browser.execute(() => {
    const input = document.querySelector('[data-animation-frame-input]')
    if (!(input instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    ).set
    setter.call(input, '12')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })
  await waitFor(async () => (await appState()).animationFrame === 12, {
    label: 'animation frame 12',
  })
}

async function readPreview() {
  return browser.execute(() => {
    const canvas = document.querySelector('[data-turntable-preview]')
    if (!(canvas instanceof HTMLCanvasElement)) return null
    const context = canvas.getContext('2d')
    if (context === null) return null
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
    let binary = ''
    const chunk = 0x8000
    for (let offset = 0; offset < data.length; offset += chunk) {
      binary += String.fromCharCode.apply(
        null,
        data.subarray(offset, Math.min(offset + chunk, data.length)),
      )
    }
    return {
      width: canvas.width,
      height: canvas.height,
      rgbaBase64: btoa(binary),
    }
  })
}

function compareSheet(previewBytes, pngBytes, width, height, cellWidth, cellHeight) {
  let compared = 0
  let mismatches = 0
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const cellX = x % cellWidth
      const cellY = y % cellHeight
      const frameIndex =
        Math.floor(y / cellHeight) * (width / cellWidth) +
        Math.floor(x / cellWidth)
      if (
        frameIndex === 0 &&
        (cellX < 2 ||
          cellY < 2 ||
          cellX >= cellWidth - 2 ||
          cellY >= cellHeight - 2)
      ) {
        continue
      }
      const offset = (y * width + x) * 4
      compared += 1
      for (let channel = 0; channel < 4; channel += 1) {
        if (previewBytes[offset + channel] !== pngBytes[offset + channel]) {
          mismatches += 1
        }
      }
    }
  }
  return { compared, mismatches }
}

async function waitForDialogReady(label) {
  await waitFor(
    async () => (await appState()).dialogState === 'ready',
    { label },
  )
}

describe(`packaged sprite-sheet export (${MODE})`, () => {
  if (MODE !== 'success' && MODE !== 'cancel') {
    it('is covered by the success and cancel sessions', () => {
      // The fail/invalid sessions already cover the file-error surfaces.
    })
    return
  }

  before(() => {
    mkdirSync(EVIDENCE, { recursive: true })
    rmSync(SPRITES_PATH, { force: true })
  })

  if (MODE === 'success') {
    it('exports the painted animated turntable through native save', async () => {
      await waitFor(async () => (await $('.app')).isExisting(), {
        label: 'editor app root',
      })
      await openFixture()
      await dragCanvas()
      await selectDoorSwingFrame12()

      await clickButton('Export Sprite Sheet')
      await waitForDialogReady('sprite dialog preview')
      const ready = await appState()
      expect(ready.turntableOpen).toBe(true)
      expect(ready.summary).toContain('256 × 128 px')
      const preview = await readPreview()
      expect(preview?.width).toBe(256)
      expect(preview?.height).toBe(128)

      await $('[data-turntable-export]').click()
      await waitFor(
        async () => {
          const state = await appState()
          return !state.turntableOpen && state.status.includes('Exported')
        },
        { label: 'native sprite save' },
      )
      expect(existsSync(SPRITES_PATH)).toBe(true)
      const bytes = readFileSync(SPRITES_PATH)
      expect(bytes[0]).toBe(0x89)
      expect(bytes.toString('ascii', 1, 4)).toBe('PNG')
      const decoded = decodePng(new Uint8Array(bytes))
      expect(decoded.width).toBe(256)
      expect(decoded.height).toBe(128)
      const comparison = compareSheet(
        new Uint8Array(Buffer.from(preview.rgbaBase64, 'base64')),
        new Uint8Array(decoded.data),
        decoded.width,
        decoded.height,
        64,
        64,
      )
      expect(comparison.compared).toBeGreaterThan(0)
      expect(comparison.mismatches).toBe(0)

      const after = await appState()
      expect(after.partCount).toBe(ready.partCount)
      expect(after.hiddenCount).toBe(ready.hiddenCount)
      expect(after.viewportContext).toBe(true)

      writeFileSync(
        path.join(EVIDENCE, 'success.json'),
        `${JSON.stringify(
          {
            mode: MODE,
            spritePath: SPRITES_PATH,
            summary: ready.summary,
            preview: { width: preview.width, height: preview.height },
            png: { width: decoded.width, height: decoded.height },
            comparison,
            animationFrame: ready.animationFrame,
            partCount: ready.partCount,
            viewportContext: after.viewportContext,
          },
          null,
          2,
        )}\n`,
      )
    })
  } else {
    it('cancels native save, keeps the dialog, and reopens it', async () => {
      await waitFor(async () => (await $('.app')).isExisting(), {
        label: 'editor app root',
      })
      await clickAdd('Box')
      await waitFor(async () => (await appState()).partCount === 1, {
        label: 'baseline box',
      })

      await clickButton('Export Sprite Sheet')
      await waitForDialogReady('initial sprite preview')
      const initial = await appState()
      expect(initial.summary).toContain('256 × 128 px')

      await $('[data-turntable-export]').click()
      await waitFor(
        async () => (await appState()).saveStatus.includes('cancelled'),
        { label: 'native save cancellation' },
      )
      const cancelled = await appState()
      expect(cancelled.turntableOpen).toBe(true)
      expect(cancelled.dialogState).toBe('ready')
      expect(existsSync(SPRITES_PATH)).toBe(false)

      await $('[data-turntable-cancel]').click()
      await waitFor(async () => !(await appState()).turntableOpen, {
        label: 'dialog closed after cancel',
      })

      await clickButton('Export Sprite Sheet')
      await waitForDialogReady('reopened sprite preview')
      const reopened = await appState()
      expect(reopened.turntableOpen).toBe(true)
      expect(reopened.summary).toContain('256 × 128 px')
      expect(reopened.partCount).toBe(1)
      expect(reopened.viewportContext).toBe(true)

      await $('[data-turntable-cancel]').click()
      await waitFor(async () => !(await appState()).turntableOpen, {
        label: 'reopened dialog closed',
      })

      writeFileSync(
        path.join(EVIDENCE, 'cancel.json'),
        `${JSON.stringify(
          {
            mode: MODE,
            spritePath: SPRITES_PATH,
            spriteExists: existsSync(SPRITES_PATH),
            initialSummary: initial.summary,
            cancelled: {
              turntableOpen: cancelled.turntableOpen,
              dialogState: cancelled.dialogState,
              saveStatus: cancelled.saveStatus,
            },
            reopened: {
              summary: reopened.summary,
              partCount: reopened.partCount,
              viewportContext: reopened.viewportContext,
            },
          },
          null,
          2,
        )}\n`,
      )
    })
  }
})
