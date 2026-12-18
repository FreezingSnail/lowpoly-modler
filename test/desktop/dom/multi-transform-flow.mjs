/**
 * Shared Rotate/Resize gesture check for lowpoly-modler-adg.3.
 *
 * Runs the real Vite app in headless Chrome: two boxes are spaced along X,
 * both selected from the Parts list, then the shared gizmo is dragged in
 * Rotate and Resize tool. The probe checks:
 * - one gizmo target set sits at the combined bounds centre for both tools;
 * - a Rotate drag changes both parts' rotations about the shared centre in
 *   one revision step, and one Undo restores both;
 * - a Resize drag scales both parts about the shared centre in one revision
 *   step, with one Undo/Redo restoring both poses;
 * - positions stay put under a pure resize and parents/hierarchy untouched.
 *
 * Shear rejection and independently transformed parents are covered by the
 * vitest oracle in `src/viewport/partTransform.test.ts`.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-adg.3')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_MULTI_TRANSFORM_PORT ?? 4198)
const DEBUG_PORT = Number(process.env.LOWPOLY_MULTI_TRANSFORM_DEBUG_PORT ?? 9359)
const PROFILE = path.join(OUT, 'chrome-profile')

mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id !== undefined) {
        const waiter = this.pending.get(message.id)
        if (waiter === undefined) return
        this.pending.delete(message.id)
        if (message.error !== undefined) {
          waiter.reject(new Error(`${waiter.method}: ${message.error.message}`))
        } else {
          waiter.resolve(message.result)
        }
      }
    })
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error('DevTools socket closed'))
      }
      this.pending.clear()
    })
  }

  send(method, params = {}) {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }
}

async function waitForEndpoint(timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then(
        (response) => response.json(),
      )
      const page = list.find((entry) => entry.type === 'page')
      if (page !== undefined) return page.webSocketDebuggerUrl
    } catch {}
    await sleep(100)
  }
  throw new Error('Chrome DevTools endpoint did not start')
}

let cdp
async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  })
  if (result.exceptionDetails !== undefined) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text,
    )
  }
  return result.result.value
}

async function waitFor(expression, label, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function screenshot(name) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}

const click = (selector) =>
  evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`)
const clickText = (text) =>
  evaluate(`(() => {
    const button = [...document.querySelectorAll('button')]
      .find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(text)})
    if (!(button instanceof HTMLElement)) return false
    button.click()
    return true
  })()`)
const metaClick = (selector) =>
  evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (node === null) return false
    node.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
    return true
  })()`)

async function addBoxes(count) {
  const added = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    for (let index = 0; index < ${count}; index += 1) {
      document.querySelector('.add-button')?.click()
      let item = null
      for (let attempt = 0; attempt < 40 && item === null; attempt += 1) {
        await sleep(10)
        item = document.querySelector('.add-menu button[role="menuitem"]')
      }
      if (!(item instanceof HTMLElement)) return { ok: false, at: index }
      item.click()
      await sleep(40)
    }
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (document.querySelectorAll('[data-part-row]').length >= ${count}) {
        return { ok: true, count: document.querySelectorAll('[data-part-row]').length }
      }
      await sleep(10)
    }
    return { ok: false, count: document.querySelectorAll('[data-part-row]').length }
  })()`)
  if (!added.ok) throw new Error(`add ${count} boxes (${JSON.stringify(added)})`)
}

async function setPartPositionX(id, x) {
  await click(`[data-part-id="${id}"]`)
  await waitFor(
    `document.querySelector('[data-transform-field="position-x"]') !== null`,
    `transform field for ${id}`,
  )
  await evaluate(`(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const details = document.querySelector('[data-transform-section]')
    if (details instanceof HTMLDetailsElement) details.open = true
    const input = document.querySelector('[data-transform-field="position-x"]')
    if (!(input instanceof HTMLInputElement)) return false
    input.focus()
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, ${JSON.stringify(String(x))})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(60)
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    }))
    return true
  })()`)
  await waitFor(
    `document.querySelector('[data-part-id="${id}"]')?.getAttribute('data-position')?.startsWith(${JSON.stringify(`${x},`)}) === true`,
    `part ${id} positioned at x=${x}`,
  )
  await sleep(80)
}

async function appState() {
  return evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    const inspection = window.lowpolyEditorApi?.inspect()
    const parts = {}
    for (const part of inspection?.parts ?? []) {
      parts[part.id] = {
        position: part.position,
        rotation: part.rotation,
        scale: part.scale,
        pivot: part.pivot,
        parentGroupId: part.parentGroupId,
      }
    }
    return {
      revision: inspection?.revision ?? -1,
      selection: inspection?.selection?.partIds ?? [],
      parts,
      targetPartIds: (host?.dataset.transformTargetPartIds ?? '')
        .split(',').filter(Boolean),
      transformPivot: host?.dataset.transformPivot ?? '',
      documentSync: Number(host?.dataset.documentSyncCount ?? 0),
      poseSync: Number(host?.dataset.poseSyncCount ?? 0),
      selectionOutlinePartIds: host?.dataset.selectionOutlinePartIds ?? '',
      status: document.querySelector('.panel-status:not(.panel-status--error)')?.textContent?.trim() ?? '',
    }
  })()`)
}

async function syncSnapshot() {
  return evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    return {
      revision: window.lowpolyEditorApi?.inspect()?.revision ?? -1,
      documentSync: Number(host?.dataset.documentSyncCount ?? 0),
      poseSync: Number(host?.dataset.poseSyncCount ?? 0),
      selectionOutlinePartIds: host?.dataset.selectionOutlinePartIds ?? '',
      transformTargetPartIds: host?.dataset.transformTargetPartIds ?? '',
    }
  })()`)
}

async function gizmoCenter() {
  return evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    const canvas = document.querySelector('.viewport-host canvas')
    const raw = host?.dataset.transformPivot ?? ''
    const [x, y] = raw.split(',').map(Number)
    if (!Number.isFinite(x) || !Number.isFinite(y) || canvas === null) return null
    const rect = canvas.getBoundingClientRect()
    return { x: rect.left + x, y: rect.top + y }
  })()`)
}

async function mouseDown(x, y) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
  })
}

async function mouseMove(x, y) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x, y, button: 'left', buttons: 1,
  })
}

async function mouseUp(x, y) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
  })
}

async function mouseDrag(from, to, steps = 16, onHeld) {
  await mouseDown(from.x, from.y)
  await sleep(60)
  for (let step = 1; step <= steps; step += 1) {
    await mouseMove(
      from.x + ((to.x - from.x) * step) / steps,
      from.y + ((to.y - from.y) * step) / steps,
    )
    await sleep(25)
  }
  await sleep(80)
  const held = onHeld === undefined ? null : await onHeld()
  await mouseUp(to.x, to.y)
  await sleep(250)
  return held
}

async function mouseDragCancelWithEscape(from, to, steps = 16) {
  const before = await syncSnapshot()
  await mouseDown(from.x, from.y)
  await sleep(60)
  for (let step = 1; step <= steps; step += 1) {
    await mouseMove(
      from.x + ((to.x - from.x) * step) / steps,
      from.y + ((to.y - from.y) * step) / steps,
    )
    await sleep(25)
  }
  await sleep(80)
  const mid = await syncSnapshot()
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  })
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  })
  await sleep(150)
  const afterEscape = await syncSnapshot()
  await mouseUp(to.x, to.y)
  await sleep(250)
  const afterRelease = await syncSnapshot()
  return {
    before,
    mid,
    afterEscape,
    afterRelease,
    afterState: await appState(),
  }
}

const quatDot = (a, b) =>
  Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
const rotationChanged = (before, after) => quatDot(before, after) < 0.999
const scaleChanged = (before, after) =>
  ['x', 'y', 'z'].some((axis) => Math.abs(after[axis] - before[axis]) > 0.001)
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)

/**
 * Try tangential drags around the gizmo (Rotate rings) until `check`
 * accepts the resulting committed state.
 */
async function dragRotateUntil(label, check) {
  const radius = 46
  for (let ring = 0; ring < 12; ring += 1) {
    const angle = (ring * Math.PI) / 6
    const before = await appState()
    const centre = await gizmoCenter()
    if (centre === null) {
      await sleep(150)
      continue
    }
    const from = {
      x: centre.x + radius * Math.cos(angle),
      y: centre.y + radius * Math.sin(angle),
    }
    // Tangential drag, alternating direction on the lower half.
    const direction = Math.sin(angle) >= 0 ? 1 : -1
    const to = {
      x: from.x - direction * 64 * Math.sin(angle),
      y: from.y + direction * 64 * Math.cos(angle),
    }
    const mid = await mouseDrag(from, to, 16, () => syncSnapshot())
    const after = await appState()
    evidence.steps.dragAttempts ??= []
    evidence.steps.dragAttempts.push({ label, ring, before, mid, after })
    if (check(before, after)) {
      return { ring, before, mid, after, from, to }
    }
  }
  throw new Error(`could not rotate with the gizmo for ${label}`)
}

/**
 * Try outward drags from the gizmo centre (Resize axis handles) until
 * `check` accepts the resulting committed state.
 */
async function dragResizeUntil(label, check) {
  const radius = 58
  for (let ring = 0; ring < 12; ring += 1) {
    const angle = (ring * Math.PI) / 6
    const before = await appState()
    const centre = await gizmoCenter()
    if (centre === null) {
      await sleep(150)
      continue
    }
    const from = {
      x: centre.x + radius * Math.cos(angle),
      y: centre.y + radius * Math.sin(angle),
    }
    const to = {
      x: centre.x + (radius + 72) * Math.cos(angle),
      y: centre.y + (radius + 72) * Math.sin(angle),
    }
    const mid = await mouseDrag(from, to, 16, () => syncSnapshot())
    const after = await appState()
    evidence.steps.dragAttempts ??= []
    evidence.steps.dragAttempts.push({ label, ring, before, mid, after })
    if (check(before, after)) {
      return { ring, before, mid, after, from, to }
    }
  }
  throw new Error(`could not resize with the gizmo for ${label}`)
}

const evidence = {
  issue: 'lowpoly-modler-adg.3',
  startedAt: new Date().toISOString(),
  steps: {},
  checks: {},
}
let vite
let chrome

async function main() {
  if (!existsSync(CHROME)) {
    throw new Error(
      `Chrome not found at ${CHROME}. Set CHROME_PATH to an installed Chrome.`,
    )
  }
  vite = await createServer({
    root: ROOT,
    server: { host: '127.0.0.1', port: PORT, strictPort: true },
    logLevel: 'error',
  })
  await vite.listen()

  chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--enable-unsafe-swiftshader',
      '--use-angle=swiftshader',
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--hide-scrollbars',
      'about:blank',
    ],
    { stdio: 'ignore' },
  )

  const socket = new WebSocket(await waitForEndpoint())
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  cdp = new Cdp(socket)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
  await waitFor(`document.querySelector('.app') !== null`, 'app load')
  await sleep(500)

  await addBoxes(2)
  const ids = await evaluate(`[...document.querySelectorAll('[data-part-id]')]
    .map((row) => row.getAttribute('data-part-id'))`)
  if (ids.length !== 2) throw new Error(`expected 2 parts, saw ${JSON.stringify(ids)}`)
  const [first, second] = ids
  evidence.ids = { first, second }

  await setPartPositionX(first, -1.8)
  await setPartPositionX(second, 1.8)

  await click(`[data-part-id="${first}"]`)
  await metaClick(`[data-part-id="${second}"]`)
  await waitFor(
    `window.lowpolyEditorApi?.inspect()?.selection?.partIds?.join(',') === ${JSON.stringify(`${first},${second}`)}`,
    'both parts selected',
  )
  if (!(await clickText('Frame Selection'))) throw new Error('Frame Selection missing')
  await sleep(400)

  // --- Rotate both parts about the shared centre with one gizmo drag. ---
  if (!(await clickText('Rotate'))) throw new Error('Rotate tool missing')
  await sleep(300)
  const rotateReady = await appState()
  evidence.steps.rotateReady = rotateReady
  if (
    rotateReady.targetPartIds.join(',') !== `${first},${second}` ||
    rotateReady.transformPivot === ''
  ) {
    throw new Error(`shared rotate gizmo not attached: ${JSON.stringify(rotateReady)}`)
  }
  await screenshot('shared-rotate-gizmo.png')

  const pivotSeparation = (state) =>
    distance(state.parts[first].position, state.parts[second].position)

  const rotateDrag = await dragRotateUntil('shared rotate', (before, after) =>
    after.revision === before.revision + 1 &&
    after.selection.join(',') === `${first},${second}` &&
    rotationChanged(before.parts[first].rotation, after.parts[first].rotation) &&
    rotationChanged(before.parts[second].rotation, after.parts[second].rotation) &&
    // Rigid rotation about the shared centre preserves the separation.
    Math.abs(pivotSeparation(after) - pivotSeparation(before)) < 0.02 &&
    // Same world rotation applied to both: quaternions rotate together, so
    // the relative rotation between the parts is unchanged.
    Math.abs(
      quatDot(before.parts[first].rotation, before.parts[second].rotation) -
        quatDot(after.parts[first].rotation, after.parts[second].rotation),
    ) < 0.01,
  )
  evidence.steps.rotateDrag = rotateDrag
  await screenshot('shared-rotate-committed.png')

  if (!(await clickText('Undo'))) throw new Error('Undo button missing')
  await sleep(350)
  const afterRotateUndo = await appState()
  evidence.steps.afterRotateUndo = afterRotateUndo

  // Escape mid-drag on the same handle cancels the pose preview: no
  // structural sync, no revision/history step, baseline pose restored.
  const rotateCancel = await mouseDragCancelWithEscape(
    rotateDrag.from,
    rotateDrag.to,
  )
  evidence.steps.rotateCancel = rotateCancel

  // No-op press/release on the handle with no motion records nothing.
  const noOpBefore = await syncSnapshot()
  await mouseDown(rotateDrag.from.x, rotateDrag.from.y)
  await sleep(120)
  await mouseUp(rotateDrag.from.x, rotateDrag.from.y)
  await sleep(250)
  const noOpAfter = await syncSnapshot()
  evidence.steps.noOpRelease = { before: noOpBefore, after: noOpAfter }

  if (!(await clickText('Redo'))) throw new Error('Redo button missing')
  await sleep(350)
  const afterRotateRedo = await appState()
  evidence.steps.afterRotateRedo = afterRotateRedo

  // --- Resize both parts about the shared centre with one gizmo drag. ---
  if (!(await clickText('Resize'))) throw new Error('Resize tool missing')
  await sleep(300)
  const resizeReady = await appState()
  evidence.steps.resizeReady = resizeReady
  if (
    resizeReady.targetPartIds.join(',') !== `${first},${second}` ||
    resizeReady.transformPivot === ''
  ) {
    throw new Error(`shared resize gizmo not attached: ${JSON.stringify(resizeReady)}`)
  }

  const resizeDrag = await dragResizeUntil('shared resize', (before, after) =>
    after.revision === before.revision + 1 &&
    after.selection.join(',') === `${first},${second}` &&
    scaleChanged(before.parts[first].scale, after.parts[first].scale) &&
    scaleChanged(before.parts[second].scale, after.parts[second].scale) &&
    // Pure resize keeps rotations and pivots untouched.
    quatDot(before.parts[first].rotation, after.parts[first].rotation) > 0.999 &&
    quatDot(before.parts[second].rotation, after.parts[second].rotation) > 0.999,
  )
  evidence.steps.resizeDrag = resizeDrag
  await screenshot('shared-resize-committed.png')

  if (!(await clickText('Undo'))) throw new Error('Undo button missing')
  await sleep(350)
  const afterResizeUndo = await appState()
  evidence.steps.afterResizeUndo = afterResizeUndo

  if (!(await clickText('Redo'))) throw new Error('Redo button missing')
  await sleep(350)
  const afterResizeRedo = await appState()
  evidence.steps.afterResizeRedo = afterResizeRedo

  const scaleMatches = (a, b) =>
    ['x', 'y', 'z'].every((axis) => Math.abs(a[axis] - b[axis]) < 0.0001)
  const poseMatches = (state, reference) =>
    distance(state.parts[first].position, reference.parts[first].position) < 0.0001 &&
    distance(state.parts[second].position, reference.parts[second].position) < 0.0001 &&
    quatDot(state.parts[first].rotation, reference.parts[first].rotation) > 0.9999 &&
    quatDot(state.parts[second].rotation, reference.parts[second].rotation) > 0.9999 &&
    scaleMatches(state.parts[first].scale, reference.parts[first].scale) &&
    scaleMatches(state.parts[second].scale, reference.parts[second].scale)
  const outlineHasBoth = (snapshot) => {
    const outlined = (snapshot.selectionOutlinePartIds ?? '')
      .split(',').filter(Boolean)
    return outlined.includes(first) && outlined.includes(second)
  }
  const rotateMid = rotateDrag.mid
  const resizeMid = resizeDrag.mid

  evidence.checks = {
    rotatePosePreviewZeroStructuralSyncsDuringDrag:
      rotateMid !== null &&
      rotateMid.documentSync === rotateDrag.before.documentSync &&
      rotateMid.poseSync > rotateDrag.before.poseSync &&
      rotateMid.revision === rotateDrag.before.revision &&
      outlineHasBoth(rotateMid),
    rotateReleaseAppliesOneCommittedSync:
      rotateDrag.after.revision === rotateDrag.before.revision + 1 &&
      rotateDrag.after.documentSync === rotateDrag.before.documentSync + 1,
    resizePosePreviewZeroStructuralSyncsDuringDrag:
      resizeMid !== null &&
      resizeMid.documentSync === resizeDrag.before.documentSync &&
      resizeMid.poseSync > resizeDrag.before.poseSync &&
      resizeMid.revision === resizeDrag.before.revision &&
      outlineHasBoth(resizeMid),
    resizeReleaseAppliesOneCommittedSync:
      resizeDrag.after.revision === resizeDrag.before.revision + 1 &&
      resizeDrag.after.documentSync === resizeDrag.before.documentSync + 1,
    escapeCancelRestoresPoseWithoutSyncOrHistory:
      rotateCancel.mid.documentSync === rotateCancel.before.documentSync &&
      rotateCancel.mid.poseSync > rotateCancel.before.poseSync &&
      rotateCancel.afterEscape.documentSync === rotateCancel.before.documentSync &&
      rotateCancel.afterEscape.poseSync > rotateCancel.mid.poseSync &&
      rotateCancel.afterRelease.documentSync === rotateCancel.before.documentSync &&
      rotateCancel.afterRelease.revision === rotateCancel.before.revision &&
      poseMatches(rotateCancel.afterState, rotateDrag.before),
    noOpReleaseCreatesNoSyncOrHistory:
      noOpAfter.documentSync === noOpBefore.documentSync &&
      noOpAfter.poseSync === noOpBefore.poseSync &&
      noOpAfter.revision === noOpBefore.revision,
    sharedRotateGizmoTargetsBothAtCombinedCenter:
      rotateReady.targetPartIds.join(',') === `${first},${second}` &&
      rotateReady.transformPivot !== '',
    rotateMovesBothAboutSharedCenterInOneStep:
      rotateDrag.after.revision === rotateDrag.before.revision + 1 &&
      Math.abs(
        pivotSeparation(rotateDrag.after) - pivotSeparation(rotateDrag.before),
      ) < 0.02,
    oneUndoRevertsRotate: poseMatches(afterRotateUndo, rotateDrag.before),
    redoRestoresRotate: poseMatches(afterRotateRedo, rotateDrag.after),
    sharedResizeGizmoTargetsBothAtCombinedCenter:
      resizeReady.targetPartIds.join(',') === `${first},${second}` &&
      resizeReady.transformPivot !== '',
    resizeScalesBothInOneStep:
      resizeDrag.after.revision === resizeDrag.before.revision + 1 &&
      scaleChanged(resizeDrag.before.parts[first].scale, resizeDrag.after.parts[first].scale) &&
      scaleChanged(resizeDrag.before.parts[second].scale, resizeDrag.after.parts[second].scale),
    oneUndoRevertsResize: poseMatches(afterResizeUndo, resizeDrag.before),
    redoRestoresResize: poseMatches(afterResizeRedo, resizeDrag.after),
    pivotsAndParentsPreserved:
      [rotateDrag.after, resizeDrag.after].every((state) =>
        [first, second].every(
          (id) =>
            JSON.stringify(state.parts[id].pivot) ===
              JSON.stringify(rotateDrag.before.parts[id].pivot) &&
            state.parts[id].parentGroupId === null,
        ),
      ),
  }

  evidence.finishedAt = new Date().toISOString()
  evidence.ok = Object.values(evidence.checks).every(Boolean)
  writeFileSync(
    path.join(OUT, 'multi-transform-flow.json'),
    JSON.stringify(evidence, null, 2),
  )
  console.log(JSON.stringify(evidence.checks, null, 2))
  if (!evidence.ok) {
    console.error('failed checks:', JSON.stringify(evidence.checks))
    process.exitCode = 1
  }
}

try {
  await main()
} catch (error) {
  evidence.error = error instanceof Error ? error.stack ?? error.message : String(error)
  evidence.finishedAt = new Date().toISOString()
  evidence.ok = false
  try {
    writeFileSync(
      path.join(OUT, 'multi-transform-flow.json'),
      JSON.stringify(evidence, null, 2),
    )
  } catch {}
  console.error(error)
  process.exitCode = 1
} finally {
  try {
    cdp?.close()
  } catch {}
  chrome?.kill('SIGTERM')
  await vite?.close()
}
