/**
 * Installed-app Aseprite link smoke (macOS).
 *
 * Gated by LOWPOLY_ASEPRITE_E2E=1 because it installs the development Aseprite
 * extension and launches the real app. The spec adds a paintable box, starts
 * pairing from Paint, reads the connection code, launches Aseprite with the
 * test-only native code auto-submit (same parser/dialog path as a typed code),
 * and waits for the linked status. The proof harness separately covers the
 * connect dialog, Save As, wrong-token, wrong-size and cleanup cases.
 */
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { closeSync, existsSync, openSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..')
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-d1c', 'desktop')
const EXTENSION_SOURCE = path.join(ROOT, 'integrations', 'aseprite')
const EXTENSION_TARGET = path.join(
  homedir(),
  'Library/Application Support/Aseprite/extensions/lowpoly-modler-aseprite',
)
const ASEPRITE_BINARY = '/Applications/Aseprite.app/Contents/MacOS/aseprite'
const RUN = process.env.LOWPOLY_ASEPRITE_E2E === '1'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 30000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(150)
  }
  throw new Error(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`)
}

async function clickButton(label) {
  const buttons = await $$('button')
  for (const button of buttons) {
    if (!(await button.isDisplayed())) continue
    if ((await button.getText()).trim() !== label) continue
    if (!(await button.isEnabled())) continue
    await button.click()
    return
  }
  throw new Error(`enabled button not found: ${label}`)
}

async function clickAdd(label) {
  await $('.add-button').click()
  await waitFor(async () => (await $$('.add-menu button')).length > 0, { label: 'add menu' })
  for (const item of await $$('.add-menu button')) {
    if ((await item.getText()).trim() === label) {
      await item.click()
      return
    }
  }
  throw new Error(`add menu item not found: ${label}`)
}

async function textureHash() {
  return browser.execute(() => {
    const canvas = document.querySelector('canvas.texture-canvas-image')
    if (!(canvas instanceof HTMLCanvasElement)) return null
    const context = canvas.getContext('2d')
    if (context === null) return null
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data
    let hash = 2166136261
    for (const byte of data) {
      hash ^= byte
      hash = Math.imul(hash, 16777619)
    }
    return hash >>> 0
  })
}

async function appState() {  return browser.execute(() => {
    const panel = document.querySelector('.aseprite-panel')
    return {
      mode: document.querySelector('.app')?.dataset.editorMode ?? '',
      partCount: Number(document.querySelector('.app')?.dataset.partCount ?? 0),
      textureName:
        document.querySelector('[data-texture-name]')?.getAttribute('data-texture-name') ?? '',
      linkState: panel?.getAttribute('data-aseprite-state') ?? null,
      code: document.querySelector('[data-aseprite-code]')?.textContent?.trim() ?? null,
      lastApply:
        document.querySelector('.aseprite-panel')?.getAttribute(
          'data-aseprite-last-apply',
        ) ?? null,
      status: panel?.textContent?.trim() ?? '',
      globalStatus:
        document.querySelector('.panel-status:not(.panel-status--error)')
          ?.textContent?.trim() ?? '',
    }
  })
}

describe('Aseprite live texture link', function () {
  this.timeout(240000)
  if (!RUN) {
    it.skip('requires LOWPOLY_ASEPRITE_E2E=1 and a desktop session', () => {})
    return
  }

  let aseprite = null
  let logFd = null

  before(async () => {
    expect(existsSync(ASEPRITE_BINARY)).toBe(true)
    await mkdir(EVIDENCE, { recursive: true })
    await rm(EXTENSION_TARGET, { recursive: true, force: true })
    await cp(EXTENSION_SOURCE, EXTENSION_TARGET, { recursive: true })
  })

  after(async () => {
    if (aseprite && aseprite.exitCode === null) aseprite.kill('SIGTERM')
    if (logFd !== null) closeSync(logFd)
    await rm(EXTENSION_TARGET, { recursive: true, force: true }).catch(() => {})
  })

  it('seeds a new Aseprite sprite from the Paint page and reports linked', async () => {
    await clickAdd('Box')
    await waitFor(async () => (await appState()).partCount === 1, { label: 'added box' })
    await clickButton('Paint')
    await waitFor(async () => (await appState()).mode === 'paint', { label: 'paint mode' })
    await waitFor(async () => (await appState()).textureName !== '', { label: 'texture page' })
    const before = await textureHash()
    expect(before).not.toBeNull()

    await $('[data-aseprite-action="start"]').click()
    const code = await waitFor(
      async () => (await appState()).code,
      { label: 'connection code' },
    )
    const match = /^lpm1:(\d+):([0-9a-f]+)$/.exec(code)
    expect(match).not.toBeNull()
    const [, port, token] = match
    const url = `ws://127.0.0.1:${port}/texture`
    await writeFile(
      path.join(EVIDENCE, 'pairing.json'),
      `${JSON.stringify({ code, url, token }, null, 2)}\n`,
    )

    const logPath = path.join(EVIDENCE, 'aseprite-desktop.log')
    logFd = openSync(logPath, 'w')
    aseprite = spawn(ASEPRITE_BINARY, [], {
      env: {
        ...process.env,
        LOWPOLY_MODLER_TEST_CODE: code,
        LOWPOLY_MODLER_HARNESS: '1',
        LOWPOLY_MODLER_TEST_NO_ALERT: '1',
        LOWPOLY_MODLER_TEMP_DIR: EVIDENCE,
        LOWPOLY_MODLER_DEBUG_LOG: path.join(EVIDENCE, 'extension-desktop.log'),
        LOWPOLY_MODLER_TEST_STROKE: '30,30,220,230',
      },
      stdio: ['ignore', logFd, logFd],
    })

    try {
      await waitFor(
        async () => (await appState()).linkState === 'linked',
        { label: 'linked Aseprite sprite', timeout: 45000 },
      )
    } catch (error) {
      const state = await appState()
      await writeFile(
        path.join(EVIDENCE, 'timeout-state.json'),
        `${JSON.stringify(state, null, 2)}\n`,
      )
      throw error
    }
    expect((await appState()).status).toContain('Linked')

    await clickButton('Paint')
    await waitFor(async () => (await appState()).mode === 'object', { label: 'object mode' })
    await clickButton('Paint')
    await waitFor(async () => (await appState()).mode === 'paint', { label: 'paint mode again' })
    expect((await appState()).linkState).toBe('linked')

    let updated
    try {
      updated = await waitFor(
        async () => {
          const snapshot = await appState()
          if (snapshot.lastApply === null) return null
          const [seq, changedBytes, latencyMs] = snapshot.lastApply
            .split(':')
            .map(Number)
          return changedBytes > 0 ? { seq, changedBytes, latencyMs } : null
        },
        { label: 'applied Aseprite stroke', timeout: 30000 },
      )
    } catch (error) {
      const state = await appState()
      await writeFile(
        path.join(EVIDENCE, 'stroke-timeout.json'),
        `${JSON.stringify({ state }, null, 2)}\n`,
      )
      throw error
    }
    const updatedState = updated
    expect(updatedState.changedBytes).toBeGreaterThan(0)
    expect(updatedState.latencyMs).toBeLessThan(250)
    await writeFile(
      path.join(EVIDENCE, 'stroke-applied.json'),
      `${JSON.stringify(
        {
          seq: updatedState.seq,
          changedBytes: updatedState.changedBytes,
          latencyMs: updatedState.latencyMs,
          spriteComposeNote:
            'extension log records the Aseprite composite checksum change',
        },
        null,
        2,
      )}\n`,
    )
    await clickButton('Undo')
    await waitFor(async () => (await textureHash()) !== null, {
      label: 'texture canvas after undo',
    }).catch(async (error) => {
      const state = await appState()
      const dom = await browser.execute(() => ({
        canvases: document.querySelectorAll('canvas').length,
        texturePanels: document.querySelectorAll('[data-texture-canvas]').length,
        appMode: document.querySelector('.app')?.dataset.editorMode ?? null,
        partCount: document.querySelector('.app')?.dataset.partCount ?? null,
        textureCount: document.querySelector('.app')?.dataset.textureCount ?? null,
      }))
      await writeFile(
        path.join(EVIDENCE, 'undo-state.json'),
        `${JSON.stringify({ state, dom }, null, 2)}\n`,
      )
      throw error
    })
    expect(await textureHash()).toBe(before)

    aseprite.kill('SIGTERM')
    await waitFor(
      async () => (await appState()).linkState === 'disconnected',
      { label: 'disconnect after Aseprite quits', timeout: 15000 },
    )
  })
})
