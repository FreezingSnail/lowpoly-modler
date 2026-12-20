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
import { cp, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { closeSync, existsSync, openSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { decode } from 'fast-png'
import { homedir } from 'node:os'
import path from 'node:path'
import { redactEvidenceSecrets, redactEvidenceText } from '../../aseprite/evidence-redaction.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..')
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-d1c.3')
const EXTENSION_SOURCE = path.join(ROOT, 'integrations', 'aseprite')
const EXTENSIONS_ROOT = path.join(
  homedir(),
  'Library/Application Support/Aseprite/extensions',
)
const EXTENSION_TARGET = path.join(EXTENSIONS_ROOT, 'lowpoly-modler-aseprite')
const EXTENSION_QUARANTINE = path.join(
  homedir(),
  'Library/Application Support/Aseprite/extension-backup',
)
const ASEPRITE_BINARY = '/Applications/Aseprite.app/Contents/MacOS/aseprite'
const RUN = process.env.LOWPOLY_ASEPRITE_E2E === '1'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const reportPath = path.join(EVIDENCE, 'apply-cases.json')
const report = { host: process.platform, cases: {} }

async function recordCase(name, value) {
  report.cases[name] = value
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`)
}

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

async function clickTexturePage(index) {
  const button = $(`[data-texture-page="${index}"]`)
  await button.waitForDisplayed({ timeout: 10000 })
  await button.click()
  await waitFor(async () => (await appState()).pageIndex === index, {
    label: `texture page ${index}`,
  })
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
      textureSize:
        document.querySelector('.app')?.dataset.textureSize ?? '',
      revision: Number(window.lowpolyEditorApi?.inspect?.()?.revision ?? 0),
      linkState: panel?.getAttribute('data-aseprite-state') ?? null,
      code: document.querySelector('[data-aseprite-code]')?.textContent?.trim() ?? null,
      textureId:
        document.querySelector('[data-texture-canvas]')?.getAttribute('data-texture-id') ?? '',
      pageIndex: Number(
        document.querySelector('[data-texture-canvas]')?.getAttribute('data-page-index') ?? -1,
      ),
      pageCount: document.querySelectorAll('[data-texture-page]').length,
      pinnedTarget:
        document.querySelector('[data-aseprite-target]')?.getAttribute('data-aseprite-target') ?? null,
      selectedPartId:
        document.querySelector('[data-part-id][aria-pressed="true"]')?.getAttribute('data-part-id') ?? null,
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

async function viewportHash(label) {
  const element = await $('.viewport-host')
  if (!(await element.isExisting())) {
    return { hash: null, error: 'viewport element missing' }
  }
  const file = path.join(EVIDENCE, `viewport-${label}.png`)
  try {
    const location = await element.getLocation()
    const size = await element.getSize()
    const windowSize = await browser.execute(() => {
      // Focus rings (e.g. the clicked texture-page tab) are chrome, not
      // scene state; blur so before/after hashes compare the 3D/2D views.
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur()
      }
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        ratio: window.devicePixelRatio || 1,
      }
    })
    await element.saveScreenshot(file)
    const image = decode(await readFile(file))
    // The embedded driver can return the whole window for an element
    // screenshot. Crop to the viewport rect so the hash excludes the 2D canvas,
    // status text and linked-panel chrome.
    const expectedWidth = Math.round(size.width * windowSize.ratio)
    const expectedHeight = Math.round(size.height * windowSize.ratio)
    const elementOnly =
      Math.abs(image.width - expectedWidth) <= 2 &&
      Math.abs(image.height - expectedHeight) <= 2
    const scaleX = image.width / windowSize.width
    const scaleY = image.height / windowSize.height
    const left = elementOnly ? 0 : Math.max(0, Math.round(location.x * scaleX))
    const top = elementOnly ? 0 : Math.max(0, Math.round(location.y * scaleY))
    const width = elementOnly
      ? image.width
      : Math.min(image.width - left, Math.round(size.width * scaleX))
    const height = elementOnly
      ? image.height
      : Math.min(image.height - top, Math.round(size.height * scaleY))
    const hash = createHash('sha256')
    for (let row = 0; row < height; row += 1) {
      const start = ((top + row) * image.width + left) * 4
      hash.update(image.data.subarray(start, start + width * 4))
    }
    return { hash: hash.digest('hex'), file, width, height, elementOnly }
  } catch (error) {
    return { hash: null, error: error instanceof Error ? error.message : String(error) }
  }
}

async function stableViewportHash(label, { timeout = 12000 } = {}) {
  const deadline = Date.now() + timeout
  let previous = null
  while (Date.now() < deadline) {
    const current = await viewportHash(label)
    if (current.hash === null) return current
    if (previous === current.hash) return current
    previous = current.hash
    await sleep(200)
  }
  return { hash: previous, error: 'viewport did not settle' }
}

async function viewportRect() {
  return browser.execute(() => {
    const canvas = document.querySelector('.viewport-host canvas')
    if (!(canvas instanceof HTMLCanvasElement)) return null
    const rect = canvas.getBoundingClientRect()
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  })
}

async function hoverAt(x, y) {
  await browser.performActions([
    {
      type: 'pointer',
      id: 'mouse',
      parameters: { pointerType: 'mouse' },
      actions: [{ type: 'pointerMove', origin: 'viewport', x: Math.round(x), y: Math.round(y), duration: 0 }],
    },
  ])
  await browser.releaseActions()
  await sleep(80)
}

async function dragAt(from, to, steps = 10) {
  const actions = [
    { type: 'pointerMove', origin: 'viewport', x: Math.round(from.x), y: Math.round(from.y), duration: 0 },
    { type: 'pointerDown', button: 0 },
  ]
  for (let i = 1; i <= steps; i += 1) {
    actions.push({
      type: 'pointerMove',
      origin: 'viewport',
      x: Math.round(from.x + ((to.x - from.x) * i) / steps),
      y: Math.round(from.y + ((to.y - from.y) * i) / steps),
      duration: 20,
    })
  }
  actions.push({ type: 'pointerUp', button: 0 })
  await browser.performActions([
    { type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions },
  ])
  await browser.releaseActions()
  await sleep(350)
}

async function findHoveredFace() {
  const rect = await viewportRect()
  if (rect === null) throw new Error('viewport canvas missing')
  for (let row = 2; row <= 8; row += 1) {
    for (let column = 2; column <= 8; column += 1) {
      const x = rect.x + (rect.width * column) / 10
      const y = rect.y + (rect.height * row) / 10
      await hoverAt(x, y)
      const faceId = await browser.execute(
        () => document.querySelector('.viewport-host')?.dataset.highlightFaceId ?? '',
      )
      if (faceId !== '') return { x, y, faceId }
    }
  }
  throw new Error('no paintable face found in viewport')
}

async function quarantineCompetingExtensions() {
  const displaced = []
  if (!existsSync(EXTENSIONS_ROOT)) return displaced
  await mkdir(EXTENSION_QUARANTINE, { recursive: true })
  try {
    for (const entry of await readdir(EXTENSIONS_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (!entry.name.toLowerCase().startsWith('lowpoly')) continue
      const from = path.join(EXTENSIONS_ROOT, entry.name)
      if (from === EXTENSION_TARGET) continue
      const to = path.join(EXTENSION_QUARANTINE, entry.name)
      await rm(to, { recursive: true, force: true })
      await rename(from, to)
      displaced.push({ from, to })
    }
  } catch (error) {
    await restoreCompetingExtensions(displaced)
    throw error
  }
  return displaced
}

async function restoreCompetingExtensions(displaced) {
  for (const entry of displaced) {
    if (!existsSync(entry.to)) continue
    await rm(entry.from, { recursive: true, force: true })
    await rename(entry.to, entry.from)
  }
  await rmdir(EXTENSION_QUARANTINE).catch(() => {})
}

describe('Aseprite live texture link', function () {
  this.timeout(240000)
  if (!RUN) {
    it.skip('requires LOWPOLY_ASEPRITE_E2E=1 and a desktop session', () => {})
    return
  }

  let aseprite = null
  let logFd = null
  let displacedExtensions = []

  before(async () => {
    expect(existsSync(ASEPRITE_BINARY)).toBe(true)
    await mkdir(EVIDENCE, { recursive: true })
    await rm(EXTENSION_TARGET, { recursive: true, force: true })
    displacedExtensions = await quarantineCompetingExtensions()
    await cp(EXTENSION_SOURCE, EXTENSION_TARGET, { recursive: true })
  })

  after(async () => {
    if (aseprite && aseprite.exitCode === null) aseprite.kill('SIGTERM')
    if (logFd !== null) closeSync(logFd)
    await rm(EXTENSION_TARGET, { recursive: true, force: true }).catch(() => {})
    await restoreCompetingExtensions(displacedExtensions)
    displacedExtensions = []
  })

  it('seeds a new Aseprite sprite from the Paint page and reports linked', async () => {
    // Eleven boxes allocate 66 shared-atlas faces: the last box spans the
    // 256 x 265 page 1 (64 slots) and page 2, so Paint exposes two pages and
    // every box shares page 1.
    for (let count = 1; count <= 11; count += 1) {
      await clickAdd('Box')
      await waitFor(async () => (await appState()).partCount === count, {
        label: `added box ${count}`,
      })
    }
    await clickButton('Paint')
    await waitFor(async () => (await appState()).mode === 'paint', { label: 'paint mode' })
    await waitFor(async () => (await appState()).textureName !== '', { label: 'texture page' })
    expect((await appState()).pageCount).toBe(2)
    const before = await textureHash()
    expect(before).not.toBeNull()
    const seedViewport = await stableViewportHash('seed')
    expect(seedViewport.hash).not.toBeNull()
    const revisionBefore = (await appState()).revision

    await $('[data-aseprite-action="start"]').click()
    const code = await waitFor(
      async () => (await appState()).code,
      { label: 'connection code' },
    )
    const match = /^LPM1:(\d+):([0-9a-f]+)$/.exec(code)
    expect(match).not.toBeNull()
    const [, port] = match
    await writeFile(
      path.join(EVIDENCE, 'pairing.json'),
      `${JSON.stringify({ protocol: 1, port: Number(port), credentialRecorded: false }, null, 2)}\n`,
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
        // Leave time to capture the seeded 3D and 2D state before the real
        // completed Aseprite stroke is drawn.
        LOWPOLY_MODLER_TEST_STROKE_DELAY_MS: '6000',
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
        `${JSON.stringify(redactEvidenceSecrets(state), null, 2)}\n`,
      )
      throw error
    }
    expect((await appState()).status).toContain('Linked')
    const linkedState = await appState()
    await recordCase('seedAndLink', {
      pass: true,
      textureName: linkedState.textureName,
      textureSize: linkedState.textureSize,
    })

    await clickButton('Paint')
    await waitFor(async () => (await appState()).mode === 'object', { label: 'object mode' })
    await clickButton('Paint')
    await waitFor(async () => (await appState()).mode === 'paint', { label: 'paint mode again' })
    expect((await appState()).linkState).toBe('linked')

    // Both page tabs belong to the selected box; the pin must stay on page 1
    // across tab switches and the unrelated page must keep its bytes.
    const pinnedPageId = linkedState.textureId
    expect(pinnedPageId).not.toBe('')
    const pageOneHash = await textureHash()
    await clickTexturePage(1)
    expect((await appState()).textureId).not.toBe(pinnedPageId)
    const pageTwoHash = await textureHash()
    expect(pageTwoHash).not.toBe(pageOneHash)
    expect((await appState()).linkState).toBe('linked')
    expect((await appState()).pinnedTarget).toBe(pinnedPageId)
    await clickTexturePage(0)
    expect((await appState()).textureId).toBe(pinnedPageId)
    expect(await textureHash()).toBe(pageOneHash)
    await recordCase('multiPageSharedPagePinning', {
      pass: true,
      pages: (await appState()).pageCount,
      pinnedPageId,
      pageOneHash,
      pageTwoHash,
      sharedParts: 11,
      method:
        'Eleven UI boxes allocate 66 faces on the project atlas; the selected part spans page 1 (64 slots) and page 2. Switching tabs while linked left the pin on page 1.',
    })

    // Capture the untouched linked page and viewport while the delayed test
    // stroke is still pending inside the real Aseprite process.
    const seedLinkedTexture = await textureHash()
    expect(seedLinkedTexture).toBe(before)
    const beforeViewport = await stableViewportHash('before-stroke')
    expect(beforeViewport.hash).not.toBeNull()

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
        `${JSON.stringify({ state: redactEvidenceSecrets(state) }, null, 2)}\n`,
      )
      throw error
    }
    const updatedState = updated
    expect(updatedState.changedBytes).toBeGreaterThan(0)
    expect(updatedState.latencyMs).toBeLessThan(250)

    const afterTexture = await textureHash()
    expect(afterTexture).not.toBe(before)
    await clickTexturePage(1)
    const pageTwoAfterStroke = await textureHash()
    expect(pageTwoAfterStroke).toBe(pageTwoHash)
    await clickTexturePage(0)
    expect(await textureHash()).toBe(afterTexture)
    await recordCase('unlinkedPageUnaffected', {
      pass: pageTwoAfterStroke === pageTwoHash,
      pageTwoHash,
      pageTwoAfterStroke,
    })
    const afterViewport = await stableViewportHash('after-stroke')
    expect(afterViewport.hash).not.toBeNull()
    const refreshPass = afterViewport.hash !== beforeViewport.hash
    const revisionAfter = (await appState()).revision
    expect(refreshPass).toBe(true)
    await recordCase('withoutSave3dAnd2dRefresh', {
      pass: refreshPass,
      textureChanged: afterTexture !== before,
      viewportChanged: refreshPass,
      seq: updatedState.seq,
      changedBytes: updatedState.changedBytes,
      latencyMs: updatedState.latencyMs,
      viewportBefore: beforeViewport.hash,
      viewportAfter: afterViewport.hash,
      viewportMethod: {
        elementOnly: beforeViewport.elementOnly,
        width: beforeViewport.width,
        height: beforeViewport.height,
      },
    })
    await writeFile(
      path.join(EVIDENCE, 'stroke-applied.json'),
      `${JSON.stringify(
        {
          seq: updatedState.seq,
          changedBytes: updatedState.changedBytes,
          latencyMs: updatedState.latencyMs,
          viewportChanged: refreshPass,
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
        `${JSON.stringify({ state: redactEvidenceSecrets(state), dom }, null, 2)}\n`,
      )
      throw error
    })
    expect(await textureHash()).toBe(before)
    const undoViewport = await stableViewportHash('after-undo')
    await recordCase('undoRestoresViews', {
      pass: undoViewport.hash === beforeViewport.hash,
      textureRestored: true,
      viewportRestored: undoViewport.hash === beforeViewport.hash,
      viewportBefore: beforeViewport.hash,
      viewportAfterUndo: undoViewport.hash,
    })

    const [width, height] = (await appState()).textureSize
      .split('x')
      .map(Number)
    const textureBytes =
      Number.isFinite(width) && Number.isFinite(height) ? width * height * 4 : 0
    const appliedSteps = Math.max(0, revisionAfter - revisionBefore)
    await recordCase('retainedUndoMemory', {
      pass: textureBytes > 0 && appliedSteps > 0,
      method:
        'Committed revision delta times the exact linked atlas buffer. Documents are immutable and share non-texture data, so each applied or coalesced edit retains one additional full RGBA buffer.',
      textureSize: `${width}x${height}`,
      textureBytes,
      appliedSteps,
      retainedBytes: (appliedSteps + 1) * textureBytes,
    })

    // A competing local Modler stroke on the linked page must pause the link,
    // leaving the local pixels and undo history intact.
    await waitFor(async () => (await appState()).mode === 'paint', {
      label: 'paint mode for local edit',
    })
    // Any visible shared-page face is a valid local paint target; the pin does
    // not follow the hovered or selected part.
    expect((await appState()).pinnedTarget).toBe(pinnedPageId)
    const face = await findHoveredFace()
    await dragAt(
      { x: face.x - 18, y: face.y },
      { x: face.x + 18, y: face.y },
      10,
    )
    let pausedState = null
    try {
      pausedState = await waitFor(
        async () => {
          const snapshot = await appState()
          return snapshot.linkState === 'paused' ? snapshot : null
        },
        { label: 'paused after local edit', timeout: 10000 },
      )
    } catch (error) {
      const snapshot = await appState()
      await recordCase('localEditPause', {
        pass: false,
        limitation: 'local stroke did not pause the link on this host',
        state: snapshot.linkState,
      })
      throw error
    }
    await recordCase('localEditPause', {
      pass: pausedState.linkState === 'paused',
      state: pausedState.linkState,
      faceId: face.faceId,
    })

    // Opening another project is the real replacement boundary. It must end
    // the link before any stale frame could be applied to the new project.
    await clickButton('Open')
    let replacedState
    let openedStatus = ''
    try {
      // 7iz.3 dirty-guard: opening over unsaved work pauses in the
      // DirtyProjectDialog (Save / Discard / Cancel) instead of replacing
      // immediately. Discard the scratch project, then the picked fixture
      // commits; a clean project would skip straight to Opened.
      const discard = $('[data-dirty-project-discard]')
      await waitFor(
        async () =>
          (await appState()).globalStatus.includes('Opened') ||
          ((await discard.isDisplayed().catch(() => false)) &&
            (await discard.isEnabled().catch(() => false))),
        { label: 'dirty replacement dialog or opened project', timeout: 20000 },
      )
      if (!(await appState()).globalStatus.includes('Opened')) {
        await discard.click()
      }
      openedStatus = await waitFor(
        async () => {
          const status = (await appState()).globalStatus
          return status.includes('Opened') ? status : null
        },
        { label: 'opened replacement project', timeout: 20000 },
      )
      await clickButton('Paint')
      await waitFor(async () => (await appState()).mode === 'paint', {
        label: 'paint mode after replacement',
      })
      replacedState = await waitFor(
        async () => {
          const snapshot = await appState()
          return snapshot.linkState === 'idle' ||
            snapshot.linkState === 'disconnected'
            ? snapshot
            : null
        },
        { label: 'project replacement disconnect', timeout: 20000 },
      )
    } catch (error) {
      const snapshot = await appState()
      const dom = await browser.execute(() => ({
        projectError:
          document.querySelector('[data-project-error]')?.textContent?.trim() ?? '',
        buttons: [...document.querySelectorAll('button')]
          .filter((button) => button.textContent?.trim() === 'Open')
          .map((button) => ({
            disabled: button.disabled,
            visible: button.getBoundingClientRect().width > 0,
          })),
      }))
      await recordCase('projectReplacement', {
        pass: false,
        limitation: 'native Open did not replace the linked project',
        state: snapshot,
        dom,
      })
      throw error
    }
    await recordCase('projectReplacement', {
      pass:
        replacedState.linkState === 'idle' ||
        replacedState.linkState === 'disconnected',
      state: replacedState.linkState,
      openedStatus: redactEvidenceText(openedStatus),
    })

    aseprite.kill('SIGTERM')
    await sleep(500)
    // Project replacement already ended the link, so quitting Aseprite has no
    // live transport to disconnect. The link state must remain idle.
    const quitState = await appState()
    await recordCase('asepriteQuitAfterReplacement', {
      pass: quitState.linkState === 'idle',
      state: quitState.linkState,
    })
  })
})
