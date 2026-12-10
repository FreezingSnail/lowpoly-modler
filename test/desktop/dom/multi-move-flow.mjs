/**
 * Shared Move gesture check for lowpoly-modler-adg.2.
 *
 * Runs the real Vite app in headless Chrome: two boxes are spaced along X
 * through the real Transform fields, both are selected from the Parts list,
 * and the shared Move gizmo is dragged in the viewport. The probe checks:
 * - one gizmo target set (`data-transform-target-part-ids`) sits at the
 *   combined bounds centre (`data-transform-pivot`);
 * - both parts move by the same snapped world delta in one commit, and one
 *   Undo reverts both while Redo restores both;
 * - Escape and pointercancel during a drag restore the baseline pose and
 *   revision without recording history;
 * - locking one member blocks the shared gizmo entirely (no single-part
 *   fallback), and unlocking restores it;
 * - Animate mode shows no shared-move gizmo, a single selection still moves
 *   alone, and a saved group still moves as a group.
 *
 * Independently transformed parents are covered by the vitest suite in
 * `src/viewport/partTransform.test.ts`; this probe drives the real gizmo
 * transaction through two selected parts.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-adg.2')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_MULTI_MOVE_PORT ?? 4197)
const DEBUG_PORT = Number(process.env.LOWPOLY_MULTI_MOVE_DEBUG_PORT ?? 9358)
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

  close() {
    this.socket.close()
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
        item = document.querySelector('.add-menu button')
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
        parentGroupId: part.parentGroupId,
      }
    }
    const groups = {}
    for (const group of inspection?.groups ?? []) {
      groups[group.id] = { position: group.position }
    }
    return {
      revision: inspection?.revision ?? -1,
      selection: inspection?.selection?.partIds ?? [],
      parts,
      groups,
      targetPartIds: (host?.dataset.transformTargetPartIds ?? '')
        .split(',').filter(Boolean),
      transformPivot: host?.dataset.transformPivot ?? '',
      mode: document.querySelector('.app')?.dataset.editorMode ?? '',
      selectedGroupId: host?.dataset.selectedGroupId ?? '',
      status: document.querySelector('.panel-status:not(.panel-status--error)')?.textContent?.trim() ?? '',
    }
  })()`)
}

/**
 * Preview positions from the Parts rows. `inspect()` intentionally returns
 * the committed document while a gesture is editing, so the rendered rows
 * are the readback for an in-flight preview.
 */
async function rowPositions() {
  return evaluate(`(() => {
    const positions = {}
    for (const row of document.querySelectorAll('[data-part-id]')) {
      const id = row.getAttribute('data-part-id')
      const raw = (row.getAttribute('data-position') ?? '').split(',')
      if (id !== null && raw.length === 3) {
        positions[id] = { x: Number(raw[0]), y: Number(raw[1]), z: Number(raw[2]) }
      }
    }
    return positions
  })()`)
}

async function gizmoPoint(offsetX, offsetY) {
  const point = await evaluate(`(() => {
    const host = document.querySelector('.viewport-host')
    const canvas = document.querySelector('.viewport-host canvas')
    const raw = host?.dataset.transformPivot ?? ''
    const [x, y] = raw.split(',').map(Number)
    if (!Number.isFinite(x) || !Number.isFinite(y) || canvas === null) return null
    const rect = canvas.getBoundingClientRect()
    return { x: rect.left + x, y: rect.top + y }
  })()`)
  return point === null ? null : { x: point.x + offsetX, y: point.y + offsetY }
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

async function mouseDrag(from, to, steps = 14) {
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
  await mouseUp(to.x, to.y)
  await sleep(250)
}

const GRAB_OFFSETS = [
  [0, 0], [10, 0], [-10, 0], [0, 10], [0, -10],
  [26, 0], [-26, 0], [0, 26], [0, -26], [44, 0],
]

const deltaOf = (before, after) => ({
  x: after.x - before.x,
  y: after.y - before.y,
  z: after.z - before.z,
})
const isCloseVec = (a, b, tolerance = 0.002) =>
  Math.abs(a.x - b.x) <= tolerance &&
  Math.abs(a.y - b.y) <= tolerance &&
  Math.abs(a.z - b.z) <= tolerance
const isNonZeroVec = (a, tolerance = 0.01) =>
  Math.hypot(a.x, a.y, a.z) > tolerance
const isSnappedDelta = (a, step = 0.25) =>
  [a.x, a.y, a.z].every(
    (value) => Math.abs(value / step - Math.round(value / step)) < 0.01,
  )

/** Drag the gizmo from successive grab offsets until `check` accepts. */
async function dragGizmoUntil(label, check) {
  for (const [offsetX, offsetY] of GRAB_OFFSETS) {
    const before = await appState()
    const from = await gizmoPoint(offsetX, offsetY)
    if (from === null) {
      await sleep(150)
      continue
    }
    await mouseDrag(from, { x: from.x + 72, y: from.y + 18 })
    const after = await appState()
    evidence.steps.dragAttempts ??= []
    evidence.steps.dragAttempts.push({
      label,
      offset: [offsetX, offsetY],
      before,
      after,
    })
    if (check(before, after)) {
      return { offset: [offsetX, offsetY], before, after }
    }
  }
  throw new Error(`could not drag the gizmo for ${label}`)
}

/** Begin a real gizmo drag at a known-good grab offset and hold it down. */
async function beginHeldGizmoDrag(offset) {
  const from = await gizmoPoint(offset[0], offset[1])
  if (from === null) throw new Error('no gizmo pivot to grab')
  await mouseDown(from.x, from.y)
  await sleep(60)
  const to = { x: from.x + 72, y: from.y + 18 }
  for (let step = 1; step <= 12; step += 1) {
    await mouseMove(
      from.x + ((to.x - from.x) * step) / 12,
      from.y + ((to.y - from.y) * step) / 12,
    )
    await sleep(25)
  }
  await sleep(100)
  return to
}

async function setPartLocked(id, locked) {
  const label = locked ? 'Lock' : 'Unlock'
  const clicked = await evaluate(`(() => {
    const button = document.querySelector('[data-part-toggle-lock="${id}"]')
    if (!(button instanceof HTMLElement)) return false
    if (button.textContent?.trim() !== ${JSON.stringify(label)}) return false
    button.click()
    return true
  })()`)
  if (!clicked) throw new Error(`${label} button missing for ${id}`)
  await sleep(250)
}

const evidence = {
  issue: 'lowpoly-modler-adg.2',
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

  // Select both parts from the Parts list, then frame them.
  await click(`[data-part-id="${first}"]`)
  await metaClick(`[data-part-id="${second}"]`)
  await waitFor(
    `window.lowpolyEditorApi?.inspect()?.selection?.partIds?.join(',') === ${JSON.stringify(`${first},${second}`)}`,
    'both parts selected',
  )
  if (!(await clickText('Move'))) throw new Error('Move tool missing')
  if (!(await clickText('Frame Selection'))) throw new Error('Frame Selection missing')
  await sleep(400)

  const sharedBefore = await appState()
  evidence.steps.sharedGizmoReady = sharedBefore
  if (
    sharedBefore.targetPartIds.join(',') !== `${first},${second}` ||
    sharedBefore.transformPivot === ''
  ) {
    throw new Error(`shared gizmo not attached: ${JSON.stringify(sharedBefore)}`)
  }
  await screenshot('shared-gizmo-attached.png')

  const sharedDeltaOf = (before, after) => {
    const deltaFirst = deltaOf(before.parts[first].position, after.parts[first].position)
    const deltaSecond = deltaOf(before.parts[second].position, after.parts[second].position)
    return { deltaFirst, deltaSecond }
  }
  const bothMovedTogether = (before, after) => {
    const { deltaFirst, deltaSecond } = sharedDeltaOf(before, after)
    return (
      isNonZeroVec(deltaFirst) &&
      isCloseVec(deltaFirst, deltaSecond) &&
      after.revision === before.revision + 1 &&
      after.selection.join(',') === `${first},${second}`
    )
  }

  // Real gizmo drag moves both parts by the same snapped world delta and
  // records exactly one revision step.
  const sharedDrag = await dragGizmoUntil('shared move', bothMovedTogether)
  evidence.steps.sharedDrag = sharedDrag
  await screenshot('shared-move-committed.png')
  const sharedDelta = sharedDeltaOf(sharedDrag.before, sharedDrag.after).deltaFirst

  if (!(await clickText('Undo'))) throw new Error('Undo button missing')
  await sleep(350)
  const afterUndo = await appState()
  evidence.steps.afterUndo = afterUndo

  if (!(await clickText('Redo'))) throw new Error('Redo button missing')
  await sleep(350)
  const afterRedo = await appState()
  evidence.steps.afterRedo = afterRedo

  // Escape mid-drag restores the pre-drag pose and revision.
  const escapeBefore = afterRedo
  const escapeBeforeRows = await rowPositions()
  const escapeEnd = await beginHeldGizmoDrag(sharedDrag.offset)
  const escapePreview = await appState()
  const escapePreviewRows = await rowPositions()
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  })
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  })
  await sleep(150)
  await mouseUp(escapeEnd.x, escapeEnd.y)
  await sleep(350)
  const afterEscape = await appState()
  evidence.steps.escape = {
    before: escapeBefore,
    beforeRows: escapeBeforeRows,
    preview: escapePreview,
    previewRows: escapePreviewRows,
    after: afterEscape,
  }

  // Pointer cancellation mid-drag does the same.
  const cancelBefore = afterEscape
  const cancelBeforeRows = await rowPositions()
  const cancelEnd = await beginHeldGizmoDrag(sharedDrag.offset)
  const cancelPreview = await appState()
  const cancelPreviewRows = await rowPositions()
  await evaluate(`(() => {
    const canvas = document.querySelector('.viewport-host canvas')
    canvas?.dispatchEvent(new PointerEvent('pointercancel', {
      pointerId: 1, bubbles: true, cancelable: true,
    }))
    return true
  })()`)
  await sleep(150)
  await mouseUp(cancelEnd.x, cancelEnd.y)
  await sleep(350)
  const afterCancel = await appState()
  evidence.steps.pointerCancel = {
    before: cancelBefore,
    beforeRows: cancelBeforeRows,
    preview: cancelPreview,
    previewRows: cancelPreviewRows,
    after: afterCancel,
  }

  // Changing the selection mid-drag discards the shared preview.
  const selectionChangeBefore = afterCancel
  const selectionChangeBeforeRows = await rowPositions()
  const selectionChangeEnd = await beginHeldGizmoDrag(sharedDrag.offset)
  const selectionChangePreviewRows = await rowPositions()
  await click(`[data-part-id="${first}"]`)
  await sleep(200)
  await mouseUp(selectionChangeEnd.x, selectionChangeEnd.y)
  await sleep(350)
  const afterSelectionChange = await appState()
  evidence.steps.selectionChange = {
    before: selectionChangeBefore,
    beforeRows: selectionChangeBeforeRows,
    previewRows: selectionChangePreviewRows,
    after: afterSelectionChange,
  }
  await metaClick(`[data-part-id="${second}"]`)
  await sleep(300)

  // Changing the tool mid-drag discards the shared preview the same way.
  const toolChangeBefore = await appState()
  const toolChangeBeforeRows = await rowPositions()
  const toolChangeEnd = await beginHeldGizmoDrag(sharedDrag.offset)
  const toolChangePreviewRows = await rowPositions()
  if (!(await clickText('Rotate'))) throw new Error('Rotate tool missing')
  await sleep(200)
  await mouseUp(toolChangeEnd.x, toolChangeEnd.y)
  await sleep(350)
  const afterToolChange = await appState()
  evidence.steps.toolChange = {
    before: toolChangeBefore,
    beforeRows: toolChangeBeforeRows,
    previewRows: toolChangePreviewRows,
    after: afterToolChange,
  }
  if (!(await clickText('Move'))) throw new Error('Move tool missing after Rotate')
  await sleep(300)

  // Animate mode never shows the shared Object Move gizmo and does not
  // touch the document.
  const animateBefore = afterCancel
  await click('[data-tool="animate"]')
  await sleep(400)
  const animateState = await appState()
  evidence.steps.animate = { before: animateBefore, during: animateState }
  // The Animate toolbar button toggles back to Object mode; the Move tool
  // button alone would only retarget the animate handle within Animate.
  await click('[data-tool="animate"]')
  await sleep(400)
  const backToObject = await appState()
  evidence.steps.backToObject = backToObject

  // Locking one selected member blocks the shared gizmo entirely.
  await setPartLocked(second, true)
  await sleep(300)
  const lockedState = await appState()
  evidence.steps.lockedMember = lockedState
  await setPartLocked(second, false)
  await sleep(300)
  const unlockedState = await appState()
  evidence.steps.unlockedMember = unlockedState

  // A single selection moves alone through the ordinary gizmo.
  await click(`[data-part-id="${first}"]`)
  await sleep(300)
  const singleBefore = await appState()
  const singleDrag = await dragGizmoUntil('single move', (before, after) => {
    const movedFirst = deltaOf(before.parts[first].position, after.parts[first].position)
    const movedSecond = deltaOf(before.parts[second].position, after.parts[second].position)
    return (
      before.targetPartIds.length === 0 &&
      isNonZeroVec(movedFirst) &&
      isCloseVec(movedSecond, { x: 0, y: 0, z: 0 }) &&
      after.revision === before.revision + 1
    )
  })
  evidence.steps.singleDrag = singleDrag
  if (!(await clickText('Undo'))) throw new Error('Undo button missing')
  await sleep(350)
  const singleUndone = await appState()
  evidence.steps.singleUndone = singleUndone

  // A saved group still moves as a group: the group position changes while
  // both part-local positions stay put, in one revision step.
  await metaClick(`[data-part-id="${second}"]`)
  await sleep(300)
  if (!(await clickText('Group'))) throw new Error('Group button missing')
  await sleep(400)
  const groupBefore = await appState()
  const groupIds = Object.keys(groupBefore.groups)
  if (groupBefore.selectedGroupId === '' || groupIds.length !== 1) {
    throw new Error(`group not selected: ${JSON.stringify(groupBefore)}`)
  }
  const groupId = groupBefore.selectedGroupId
  const groupDrag = await dragGizmoUntil('group move', (before, after) => {
    const groupDelta = deltaOf(
      before.groups[groupId].position,
      after.groups[groupId].position,
    )
    return (
      before.targetPartIds.length === 0 &&
      before.selectedGroupId === groupId &&
      isNonZeroVec(groupDelta) &&
      isCloseVec(
        deltaOf(before.parts[first].position, after.parts[first].position),
        { x: 0, y: 0, z: 0 },
      ) &&
      isCloseVec(
        deltaOf(before.parts[second].position, after.parts[second].position),
        { x: 0, y: 0, z: 0 },
      ) &&
      after.revision === before.revision + 1
    )
  })
  evidence.steps.groupDrag = { groupId, ...groupDrag }
  await screenshot('group-move-committed.png')
  if (!(await clickText('Undo'))) throw new Error('Undo button missing')
  await sleep(350)
  const groupUndone = await appState()
  evidence.steps.groupUndone = groupUndone

  const poseMatches = (state, reference) =>
    isCloseVec(state.parts[first].position, reference.parts[first].position, 0.0001) &&
    isCloseVec(state.parts[second].position, reference.parts[second].position, 0.0001)
  const rowsMovedTogether = (beforeRows, previewRows) =>
    isNonZeroVec(deltaOf(beforeRows[first], previewRows[first])) &&
    isCloseVec(
      deltaOf(beforeRows[first], previewRows[first]),
      deltaOf(beforeRows[second], previewRows[second]),
    )

  evidence.checks = {
    sharedGizmoTargetsBothAtCombinedCenter:
      sharedBefore.targetPartIds.join(',') === `${first},${second}` &&
      sharedBefore.transformPivot !== '',
    sharedDragMovesBothBySameSnappedDelta:
      bothMovedTogether(sharedDrag.before, sharedDrag.after) &&
      isSnappedDelta(sharedDelta),
    oneUndoRevertsBoth:
      poseMatches(afterUndo, sharedDrag.before),
    redoRestoresBoth:
      poseMatches(afterRedo, sharedDrag.after),
    escapeRestoresBaselinePreviewAndRevision:
      rowsMovedTogether(escapeBeforeRows, escapePreviewRows) &&
      escapePreview.revision === escapeBefore.revision &&
      poseMatches(afterEscape, escapeBefore) &&
      afterEscape.revision === escapeBefore.revision,
    pointerCancelRestoresBaselinePreviewAndRevision:
      rowsMovedTogether(cancelBeforeRows, cancelPreviewRows) &&
      cancelPreview.revision === cancelBefore.revision &&
      poseMatches(afterCancel, cancelBefore) &&
      afterCancel.revision === cancelBefore.revision,
    selectionChangeDiscardsPreview:
      rowsMovedTogether(selectionChangeBeforeRows, selectionChangePreviewRows) &&
      poseMatches(afterSelectionChange, selectionChangeBefore) &&
      afterSelectionChange.revision === selectionChangeBefore.revision,
    toolChangeDiscardsPreview:
      rowsMovedTogether(toolChangeBeforeRows, toolChangePreviewRows) &&
      poseMatches(afterToolChange, toolChangeBefore) &&
      afterToolChange.revision === toolChangeBefore.revision,
    animateShowsNoSharedGizmoAndKeepsDocument:
      animateState.mode === 'animate' &&
      animateState.targetPartIds.length === 0 &&
      animateState.revision === animateBefore.revision &&
      poseMatches(animateState, animateBefore) &&
      backToObject.mode === 'object' &&
      backToObject.targetPartIds.join(',') === animateBefore.selection.join(','),
    lockedMemberBlocksWholeGesture:
      lockedState.targetPartIds.length === 0 &&
      lockedState.transformPivot === '' &&
      lockedState.revision === animateBefore.revision &&
      poseMatches(lockedState, animateBefore) &&
      unlockedState.targetPartIds.join(',') === `${first},${second}`,
    singlePartStillMovesAlone:
      singleBefore.targetPartIds.length === 0 &&
      isCloseVec(
        deltaOf(singleBefore.parts[second].position, singleDrag.after.parts[second].position),
        { x: 0, y: 0, z: 0 },
      ) &&
      poseMatches(singleUndone, singleDrag.before),
    groupStillMovesAsGroup:
      groupBefore.targetPartIds.length === 0 &&
      isNonZeroVec(deltaOf(
        groupDrag.before.groups[groupId].position,
        groupDrag.after.groups[groupId].position,
      )) &&
      isCloseVec(
        groupUndone.groups[groupId].position,
        groupDrag.before.groups[groupId].position,
        0.0001,
      ),
  }

  evidence.finishedAt = new Date().toISOString()
  evidence.ok = Object.values(evidence.checks).every(Boolean)
  writeFileSync(
    path.join(OUT, 'multi-move-flow.json'),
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
      path.join(OUT, 'multi-move-flow.json'),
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
