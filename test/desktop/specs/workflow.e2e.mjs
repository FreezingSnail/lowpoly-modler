import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { strFromU8, unzipSync } from 'fflate'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..')
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-300.6', 'wdio')
const MODE = process.env.LOWPOLY_WDIO_FILE_MODE ?? 'success'
const SAVE_PATH = process.env.LOWPOLY_WDIO_SAVE_PATH ?? path.join(EVIDENCE, 'saved-project.lowpoly')
const GLB_PATH = process.env.LOWPOLY_WDIO_GLB_PATH ?? path.join(EVIDENCE, 'exported.glb')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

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

async function appSnapshot() {
  return browser.execute(() => {
    const app = document.querySelector('.app')
    const viewport = document.querySelector('.viewport-host')
    return {
      partCount: Number(app?.dataset.partCount ?? 0),
      textureCount: Number(app?.dataset.textureCount ?? 0),
      mode: app?.dataset.editorMode ?? '',
      status: document.querySelector('.panel-status:not(.panel-status--error)')?.textContent?.trim() ?? '',
      projectError: document.querySelector('[data-project-error]')?.textContent?.trim() ?? '',
      exportError: document.querySelector('[data-export-error]')?.textContent?.trim() ?? '',
      selectedFaceId: viewport?.dataset.selectedFaceId ?? '',
      selectedFaceCount: Number(viewport?.dataset.selectedFaceCount ?? 0),
      selectedCornerCount: Number(viewport?.dataset.selectedCornerCount ?? 0),
      highlightFaceId: viewport?.dataset.highlightFaceId ?? '',
      frame: Number(app?.dataset.animationFrame ?? 0),
      animationPlaying: app?.dataset.animationPlaying === 'true',
      animationTool: app?.dataset.animationTool ?? '',
      animationStaged: app?.dataset.animationStaged === 'true',
      animationTargetScale: app?.dataset.animationTargetScale ?? '',
      activeClipId: app?.dataset.animationActiveClipId ?? '',
    }
  })
}

async function inspect() {
  return browser.execute(() => window.lowpolyEditorApi.inspect())
}

async function clickButton(label) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const buttons = await $$('button')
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

async function openRenderWorkspace() {
  await clickButton('Render')
  await waitFor(
    async () =>
      browser.execute(
        () =>
          document
            .querySelector('[data-workspace-bar]')
            ?.getAttribute('data-active-workspace') === 'render',
      ),
    { label: 'render workspace' },
  )
}

async function ensureVisibleFrameClock() {
  const hidden = await browser.execute(
    () => document.visibilityState === 'hidden',
  )
  if (!hidden) return false
  // WKWebView pauses requestAnimationFrame while the window is occluded or
  // the display is locked. Use a timer-backed clock, then recreate the live
  // Viewport runtime once (presentation antialias toggle in Render) so its
  // frame scheduler picks up the shim; Open discards the blank dirty project.
  await browser.execute(() => {
    const callbacks = new Map()
    let nextId = 1
    window.requestAnimationFrame = (callback) => {
      const id = nextId++
      const timer = setTimeout(() => {
        const entry = callbacks.get(id)
        if (entry === undefined) return
        callbacks.delete(id)
        entry.callback(performance.now())
      }, 16)
      callbacks.set(id, { callback, timer })
      return id
    }
    window.cancelAnimationFrame = (id) => {
      const entry = callbacks.get(id)
      if (entry === undefined) return
      clearTimeout(entry.timer)
      callbacks.delete(id)
    }
  })
  await openRenderWorkspace()
  const antialias = await $('[data-antialias-toggle]')
  await waitFor(
    async () => (await antialias.isDisplayed()) && (await antialias.isEnabled()),
    { label: 'antialias toggle' },
  )
  await antialias.click()
  await sleep(150)
  return true
}

async function clickAdd(label) {
  await $('.add-button').click()
  await waitFor(async () => (await $$('.add-menu button')).length > 0, { label: 'add menu' })
  const items = await $$('.add-menu button')
  for (const item of items) {
    if ((await item.getText()).trim() === label) {
      await item.click()
      return
    }
  }
  throw new Error(`add menu item not found: ${label}`)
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
  await sleep(60)
}

async function clickAt(x, y) {
  await browser.performActions([
    {
      type: 'pointer',
      id: 'mouse',
      parameters: { pointerType: 'mouse' },
      actions: [
        { type: 'pointerMove', origin: 'viewport', x: Math.round(x), y: Math.round(y), duration: 0 },
        { type: 'pointerDown', button: 0 },
        { type: 'pointerUp', button: 0 },
      ],
    },
  ])
  await browser.releaseActions()
  await sleep(250)
}

async function dragAt(from, to, steps = 12) {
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

async function transformPivot() {
  return browser.execute(() => {
    const host = document.querySelector('.viewport-host')
    const raw = host?.dataset.transformPivot ?? ''
    const [x, y] = raw.split(',').map(Number)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    return { x, y }
  })
}

async function dragScaleHandle(rect) {
  const offsets = [
    [0, 0],
    [6, 0],
    [-6, 0],
    [0, 6],
    [0, -6],
    [10, 10],
    [-10, -10],
  ]
  for (const [dx, dy] of offsets) {
    const pivot = await transformPivot()
    if (pivot === null) {
      await sleep(100)
      continue
    }
    const from = { x: rect.x + pivot.x + dx, y: rect.y + pivot.y + dy }
    await dragAt(from, { x: from.x + 48, y: from.y + 48 }, 14)
    const snapshot = await appSnapshot()
    if (snapshot.animationStaged) {
      return snapshot
    }
  }
  throw new Error('could not grab the Animate scale handle')
}

async function findHoveredFace() {
  const rect = await viewportRect()
  if (rect === null) throw new Error('viewport canvas missing')
  for (let row = 2; row <= 8; row += 1) {
    for (let column = 2; column <= 8; column += 1) {
      const x = rect.x + (rect.width * column) / 10
      const y = rect.y + (rect.height * row) / 10
      const overViewport = await browser.execute(
        (clientX, clientY) =>
          document.elementFromPoint(clientX, clientY) ===
          document.querySelector('.viewport-host canvas'),
        x,
        y,
      )
      if (!overViewport) continue
      await hoverAt(x, y)
      const snapshot = await appSnapshot()
      if (snapshot.highlightFaceId !== '') {
        return { x, y, faceId: snapshot.highlightFaceId, rect }
      }
    }
  }
  throw new Error('no hovered face found in viewport scan')
}

async function textureHash() {
  return browser.execute(() => {
    const canvas = document.querySelector('.texture-canvas-image')
    if (!(canvas instanceof HTMLCanvasElement)) return null
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
    let hash = 0x811c9dc5
    for (let i = 0; i < data.length; i += 1) {
      hash ^= data[i]
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return { width: canvas.width, height: canvas.height, hash: hash >>> 0 }
  })
}

async function screenshot(name) {
  const file = path.join(EVIDENCE, `${MODE}-${name}.png`)
  await browser.saveScreenshot(file)
  return { file, sha256: sha256(readFileSync(file)) }
}

function parseGlb(bytes) {
  const buffer = Buffer.from(bytes)
  if (buffer.toString('ascii', 0, 4) !== 'glTF') throw new Error('missing glTF magic')
  const version = buffer.readUInt32LE(4)
  const length = buffer.readUInt32LE(8)
  if (version !== 2 || length !== buffer.length) {
    throw new Error(`bad GLB header version=${version} length=${length}`)
  }
  const jsonLength = buffer.readUInt32LE(12)
  const jsonType = buffer.toString('ascii', 16, 20)
  if (jsonType !== 'JSON') throw new Error(`bad GLB JSON chunk: ${jsonType}`)
  const json = JSON.parse(strFromU8(buffer.subarray(20, 20 + jsonLength)))
  return { version, length, json }
}

describe(`packaged Tauri WKWebView smoke (${MODE})`, () => {
  it('loads the bundled editor in the packaged webview', async () => {
    await waitFor(async () => (await $('.app')).isExisting(), { label: 'editor app root' })
    const discardRecovery = await $('[data-unsaved-recovery-discard]')
    if (await discardRecovery.isExisting()) {
      await discardRecovery.click()
      await waitFor(
        async () =>
          browser.execute(() => {
            const save = document.querySelector('[data-project-save]')
            return (
              document.querySelector('[data-unsaved-recovery-discard]') === null &&
              save?.dataset.projectDirty === 'false'
            )
          }),
        { label: 'recovered session discarded clean' },
      )
    }
    const root = await $('.app')
    expect(await root.getAttribute('data-app-id')).toBe('lowpoly-modler')
    expect(await $('.viewport-host canvas').isExisting()).toBe(true)
    const webgl = await browser.execute(() => {
      const canvas = document.querySelector('.viewport-host canvas')
      if (!(canvas instanceof HTMLCanvasElement)) return null
      const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl')
      return {
        width: canvas.width,
        height: canvas.height,
        context: gl !== null,
        version: gl?.getParameter(gl.VERSION) ?? '',
      }
    })
    expect(webgl?.context).toBe(true)
    expect(webgl?.width).toBeGreaterThan(0)
    expect(webgl?.height).toBeGreaterThan(0)
    expect(await $('[data-bridge-status]').isExisting()).toBe(false)
    const snapshot = await appSnapshot()
    expect(snapshot.status === '' || snapshot.mode === 'object').toBe(true)
    await screenshot('01-loaded')
  })

  if (MODE === 'success') {
    it('opens the fixture through native I/O and draws the scene', async () => {
      const shimmed = await ensureVisibleFrameClock()
      await clickButton('Open')
      if (shimmed) {
        await waitFor(
          async () => {
            const discard = await $('[data-dirty-project-discard]')
            return (await discard.isExisting()) && (await discard.isDisplayed())
          },
          { label: 'dirty confirmation before fixture' },
        )
        await $('[data-dirty-project-discard]').click()
      }
      await waitFor(async () => (await appSnapshot()).status.includes('Opened'), { label: 'open fixture' })
      const snapshot = await appSnapshot()
      expect(snapshot.partCount).toBeGreaterThan(0)
      expect(snapshot.textureCount).toBeGreaterThan(0)
      expect(snapshot.projectError).toBe('')
      const before = await screenshot('02-opened')
      await clickButton('Front')
      await sleep(400)
      const after = await screenshot('03-front-view')
      expect(after.sha256).not.toBe(before.sha256)
      await clickButton('3D')
      const revision = (await inspect()).revision
      expect(revision).toBeGreaterThan(0)
    })

    it('picks a part in the viewport and performs a shape pull', async () => {
      const row = await $('.part-row[data-part-id]')
      await waitFor(async () => (await row.isExisting()) && (await row.isDisplayed()), { label: 'part row' })
      await row.click()
      await clickButton('Shape')
      await waitFor(async () => (await appSnapshot()).mode === 'shape', { label: 'shape mode' })
      const face = await findHoveredFace()
      await clickAt(face.x, face.y)
      const selected = await appSnapshot()
      expect(selected.selectedFaceId).toBe(face.faceId)
      const before = await inspect()
      const faceCountBefore = before.faces.length

      const pull = await $('.shape-pull-handle')
      await waitFor(async () => (await pull.isExisting()) && (await pull.isDisplayed()), { label: 'pull handle' })
      const dx = Number(await pull.getAttribute('data-screen-dx'))
      const dy = Number(await pull.getAttribute('data-screen-dy'))
      const action = browser.action('pointer', { parameters: { pointerType: 'mouse' } })
        .move({ origin: pull, x: 0, y: 0 })
        .down()
      for (let step = 1; step <= 18; step += 1) {
        action.move({
          origin: 'pointer',
          x: Math.round((dx * 120 * step) / 18),
          y: Math.round((dy * 120 * step) / 18),
          duration: 20,
        })
      }
      await action.up().perform()
      await sleep(400)
      await waitFor(async () => (await appSnapshot()).status.includes('Pulled whole face'), { label: 'pull status' })
      const after = await inspect()
      const faceCountAfter = after.faces.length
      expect(faceCountAfter).toBeGreaterThan(faceCountBefore)
      await screenshot('04-shape-pulled')

      await clickButton('Undo')
      await waitFor(
        async () => (await inspect()).faces.length === faceCountBefore,
        { label: 'shape undo' },
      )
      const undone = await inspect()
      const faceCountUndone = undone.faces.length
      expect(faceCountUndone).toBe(faceCountBefore)
      await clickButton('Move')
      await waitFor(async () => (await appSnapshot()).mode === 'object', { label: 'object mode after shape' })
    })

    it('paints in 3D and restores the texture with one undo', async () => {
      await clickButton('Paint')
      await waitFor(async () => (await appSnapshot()).mode === 'paint', { label: 'paint mode' })
      await waitFor(async () => (await textureHash()) !== null, { label: 'texture canvas' })
      const before = await textureHash()
      const face = await findHoveredFace()
      await dragAt({ x: face.x, y: face.y }, { x: face.x + 16, y: face.y }, 8)
      const painted = await waitFor(
        async () => {
          const current = await textureHash()
          return current !== null && current.hash !== before.hash ? current : null
        },
        { label: 'painted texture hash' },
      )
      expect(painted.hash).not.toBe(before.hash)
      await screenshot('05-painted')
      await clickButton('Undo')
      await waitFor(
        async () => {
          const current = await textureHash()
          return current !== null && current.hash === before.hash
        },
        { label: 'paint undo hash' },
      )
      await clickButton('Object')
    })

    it('scrubs an animation clip and shows a changed pose', async () => {
      await clickButton('Animate')
      await waitFor(async () => (await appSnapshot()).mode === 'animate', { label: 'animate mode' })
      const picker = await $('[data-animation-clip-picker]')
      await waitFor(async () => (await picker.isExisting()) && (await picker.isDisplayed()), { label: 'clip picker' })
      const options = await picker.$$('option')
      expect(options.length).toBeGreaterThan(0)
      await picker.selectByIndex(1)
      const scrub = await $('[data-animation-scrub]')
      await waitFor(async () => (await scrub.isExisting()) && (await scrub.isDisplayed()), { label: 'scrub control' })
      const location = await scrub.getLocation()
      const size = await scrub.getSize()
      await clickAt(location.x + size.width * 0.65, location.y + size.height / 2)
      const frame = await waitFor(
        async () => {
          const snapshot = await appSnapshot()
          return snapshot.frame > 0 ? snapshot.frame : null
        },
        { label: 'animation scrub frame' },
      )
      expect(frame).toBeGreaterThan(0)
      await screenshot('06-animation-scrub')
    })

    it('stages a squash and stretch scale, Sets Key, scrubs and sees the same pose', async () => {
      const row = await $('.part-row[data-part-id]')
      await row.click()
      await sleep(400)
      await waitFor(async () => (await transformPivot()) !== null, {
        label: 'selected part rig handle',
      })
      await clickButton('Resize')
      await waitFor(
        async () => (await appSnapshot()).animationTool === 'resize',
        { label: 'animate resize tool' },
      )
      const frameInput = await $('[data-animation-frame-input]')
      await frameInput.setValue('12')
      await waitFor(async () => (await appSnapshot()).frame === 12, {
        label: 'authoring frame 12',
      })
      await waitFor(async () => (await transformPivot()) !== null, {
        label: 'scale handle pivot',
      })

      const rect = await viewportRect()
      if (rect === null) throw new Error('viewport canvas missing')
      const staged = await dragScaleHandle(rect)
      expect(staged.animationTargetScale).not.toBe('')
      expect(staged.animationTargetScale).not.toBe('1,1,1')

      const beforeKey = await inspect()
      await clickButton('Add Keyframe')
      await waitFor(async () => (await appSnapshot()).status.includes('Key set'), {
        label: 'scale key status',
      })
      const afterKey = await inspect()
      expect(afterKey.revision).toBe(beforeKey.revision + 1)
      const details = await browser.execute((clipId) => {
        return window.lowpolyEditorApi.inspectDetails({
          kind: 'keys',
          clipId,
        })
      }, staged.activeClipId)
      const keys = details?.items ?? []
      const key = keys.find((candidate) => candidate.frame === 12)
      expect(key).toBeDefined()

      const scrub = await $('[data-animation-scrub]')
      await waitFor(async () => (await scrub.isExisting()) && (await scrub.isDisplayed()), { label: 'scrub control' })
      const scrubMax = Number(await scrub.getAttribute('max'))
      const location = await scrub.getLocation()
      const size = await scrub.getSize()
      const leftOffset = Math.max(2, Math.min(8, size.width * 0.05))
      await clickAt(location.x + leftOffset, location.y + size.height / 2)
      const scrubbed = await waitFor(
        async () => {
          const snapshot = await appSnapshot()
          return snapshot.frame !== 12 &&
            snapshot.frame >= 0 &&
            snapshot.frame <= scrubMax
            ? snapshot
            : null
        },
        { label: 'scrubbed away from the scale key' },
      )
      expect(scrubbed.frame).not.toBe(12)
      expect(scrubbed.frame).toBeGreaterThanOrEqual(0)
      expect(scrubbed.frame).toBeLessThanOrEqual(scrubMax)
      await frameInput.setValue('12')
      const returned = await waitFor(
        async () => {
          const snapshot = await appSnapshot()
          return snapshot.frame === 12 &&
            snapshot.animationTargetScale === staged.animationTargetScale
            ? snapshot
            : null
        },
        { label: 'same scale pose after scrub' },
      )
      expect(returned.animationTargetScale).toBe(staged.animationTargetScale)
      await screenshot('06b-animation-scale-key')
    })

    it('saves, reopens the saved bytes, and exports GLB through native I/O', async () => {
      const beforeSave = await appSnapshot()
      await clickButton('Save')
      await waitFor(async () => (await appSnapshot()).status.includes('Saved'), { label: 'save status' })
      expect(existsSync(SAVE_PATH)).toBe(true)
      const savedBytes = readFileSync(SAVE_PATH)
      const archive = unzipSync(new Uint8Array(savedBytes))
      expect(archive['project.json']).toBeDefined()
      const manifest = JSON.parse(strFromU8(archive['project.json']))
      expect(manifest.format).toBe('lowpoly-project')
      expect(Array.isArray(manifest.parts)).toBe(true)
      expect(Object.keys(archive).some((name) => name.startsWith('textures/'))).toBe(true)

      await clickAdd('Box')
      await waitFor(async () => (await appSnapshot()).partCount === beforeSave.partCount + 1, { label: 'added box' })
      await clickButton('Open')
      await waitFor(
        async () => {
          const discard = await $('[data-dirty-project-discard]')
          return (await discard.isExisting()) && (await discard.isDisplayed())
        },
        { label: 'dirty replacement confirmation' },
      )
      await $('[data-dirty-project-discard]').click()
      await waitFor(async () => {
        const snapshot = await appSnapshot()
        return snapshot.status.includes('Opened') && snapshot.partCount === beforeSave.partCount
      }, { label: 'reopen saved project' })
      expect((await appSnapshot()).projectError).toBe('')
      await screenshot('07-reopened')

      await openRenderWorkspace()
      await clickButton('Export GLB')
      await $('[data-glb-export-confirm]').click()
      await waitFor(async () => (await appSnapshot()).status.includes('Exported'), { label: 'export status' })
      expect(existsSync(GLB_PATH)).toBe(true)
      const glb = parseGlb(readFileSync(GLB_PATH))
      expect(glb.version).toBe(2)
      expect(glb.json.asset.version).toBe('2.0')
      await screenshot('08-exported')
    })
  } else if (MODE === 'invalid') {
    it('keeps the active project when the selected bytes are not a project', async () => {
      await clickAdd('Box')
      await waitFor(async () => (await appSnapshot()).partCount === 1, { label: 'baseline box' })
      const before = await inspect()
      await clickButton('Open')
      await waitFor(
        async () => (await appSnapshot()).status === 'Open failed · current project preserved',
        { label: 'invalid project status' },
      )
      const after = await appSnapshot()
      const afterInspect = await inspect()
      expect(after.projectError.length).toBeGreaterThan(0)
      expect(after.partCount).toBe(1)
      expect(afterInspect.revision).toBe(before.revision)
      expect(afterInspect.parts.map((part) => part.name)).toEqual(
        before.parts.map((part) => part.name),
      )
      await screenshot('12-invalid-project')
    })
  } else {
    it(`keeps the active project on ${MODE} native open/save/export`, async () => {
      await clickAdd('Box')
      await waitFor(async () => (await appSnapshot()).partCount === 1, { label: 'baseline box' })
      const before = await appSnapshot()

      await clickButton('Open')
      await sleep(500)
      const afterOpen = await appSnapshot()
      if (MODE === 'cancel') {
        expect(afterOpen.status).toBe(before.status)
        expect(afterOpen.projectError).toBe('')
        expect(afterOpen.partCount).toBe(before.partCount)
      } else {
        expect(afterOpen.status).toBe('Open failed · current project preserved')
        expect(afterOpen.projectError).toContain('Injected WDIO open failure')
        expect(afterOpen.partCount).toBe(before.partCount)
      }
      await screenshot('09-open-negative')

      await clickButton('Save')
      await sleep(500)
      const afterSave = await appSnapshot()
      if (MODE === 'cancel') {
        expect(afterSave.status).toBe(before.status)
        expect(afterSave.projectError).toBe('')
      } else {
        expect(afterSave.status).toBe('Save failed · project preserved')
        expect(afterSave.projectError).toContain('Injected WDIO lowpoly save failure')
      }
      expect(afterSave.partCount).toBe(before.partCount)
      await screenshot('10-save-negative')

      await openRenderWorkspace()
      await clickButton('Export GLB')
      await $('[data-glb-export-confirm]').click()
      await sleep(500)
      const afterExport = await appSnapshot()
      if (MODE === 'cancel') {
        expect(afterExport.status).toBe(before.status)
        expect(afterExport.exportError).toBe('')
      } else {
        expect(afterExport.status).toBe('Export failed · project preserved')
        expect(afterExport.exportError).toContain('Injected WDIO glb save failure')
      }
      expect(afterExport.partCount).toBe(before.partCount)
      await screenshot('11-export-negative')
    })
  }
})
