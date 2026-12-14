/**
 * Socket docking UI flow for lowpoly-modler-2qk.2.
 *
 * Runs the real Vite app in headless Chrome. Seeds a base assembly with two
 * overlapping target sockets and a nested ship/bay assembly through the public
 * live editor API, then uses the normal editor UI to:
 * - reject a plain-group selection as a stale docking target;
 * - seed moving assembly/socket pickers from the selected socket;
 * - mark a hidden part that still rides along without blocking the sockets;
 * - choose between overlapping target guides;
 * - preview the transient pose and cross-check the readout against the shared
 *   `socket-fit` MCP query;
 * - cancel with Escape and restore the committed pose;
 * - dock a nested outer assembly, compare the preview pose with the committed
 *   pose, and undo with one step;
 * - refuse a locked moving assembly and keep the committed pose;
 * - cancel a preview by selecting a different node.
 *
 * Evidence lands under `evidence/lowpoly-modler-2qk.2/`.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
)
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-2qk.2')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_2QK2_PORT ?? 4197)
const DEBUG_PORT = 9357
const PROFILE = path.join(OUT, 'chrome-profile-socket-dock')
const URL = `http://127.0.0.1:${PORT}/`

mkdirSync(OUT, { recursive: true })
rmSync(PROFILE, { recursive: true, force: true })
mkdirSync(PROFILE, { recursive: true })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const vite = await createServer({
  root: ROOT,
  server: { host: '127.0.0.1', port: PORT, strictPort: true },
  logLevel: 'error',
})
await vite.listen()

const chrome = spawn(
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

async function waitForEndpoint() {
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    try {
      const list = await fetch(
        `http://127.0.0.1:${DEBUG_PORT}/json/list`,
      ).then((r) => r.json())
      const page = list.find((entry) => entry.type === 'page')
      if (page !== undefined) return page.webSocketDebuggerUrl
    } catch {}
    await sleep(100)
  }
  throw new Error('Chrome DevTools endpoint did not start')
}

const socket = new WebSocket(await waitForEndpoint())
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', reject, { once: true })
})

let sequence = 0
const pending = new Map()
socket.addEventListener('message', (event) => {
  const message = JSON.parse(String(event.data))
  if (message.id === undefined) {
    if (message.method === 'Runtime.exceptionThrown') {
      console.error('PAGE EXCEPTION', JSON.stringify(message.params, null, 2))
    }
    return
  }
  const waiter = pending.get(message.id)
  if (waiter === undefined) return
  pending.delete(message.id)
  if (message.error !== undefined) {
    waiter.reject(new Error(`${message.error.message} (${waiter.method})`))
  } else {
    waiter.resolve(message.result)
  }
})
function send(method, params = {}) {
  sequence += 1
  const id = sequence
  socket.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve, reject) =>
    pending.set(id, { resolve, reject, method }),
  )
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  })
  if (result.exceptionDetails !== undefined) {
    const detail = result.exceptionDetails.exception?.description ?? ''
    throw new Error(`${result.exceptionDetails.text} ${detail}`.trim())
  }
  return result.result.value
}
async function waitFor(expression, label, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return
    await sleep(80)
  }
  throw new Error(`timeout waiting for ${label}`)
}
async function screenshot(name) {
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(path.join(OUT, name), Buffer.from(shot.data, 'base64'))
}
const click = (selector) =>
  evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    if (node === null) return false
    node.click()
    return true
  })()`)
async function pressKey(key, modifiers = 0) {
  const vk =
    key === 'Enter' ? 13 : key === 'Escape' ? 27 : key.toUpperCase().charCodeAt(0)
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key,
    code: key === 'Enter' ? 'Enter' : key === 'Escape' ? 'Escape' : key,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    ...(key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}),
    modifiers,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code: key === 'Enter' ? 'Enter' : key === 'Escape' ? 'Escape' : key,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
  })
}
async function setSelect(selector, value) {
  const changed = await evaluate(`(() => {
    const select = document.querySelector(${JSON.stringify(selector)})
    if (!(select instanceof HTMLSelectElement)) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
    select.focus()
    setter.call(select, ${JSON.stringify(value)})
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  if (!changed) throw new Error(`missing select ${selector}`)
  await sleep(120)
}
async function executeBatch(commands) {
  const result = await evaluate(`window.lowpolyEditorApi.execute({
    dslVersion: 1,
    baseRevision: window.lowpolyEditorApi.inspect().revision,
    commands: ${JSON.stringify(commands)},
  })`)
  if (result?.ok !== true) {
    throw new Error(`seed batch failed: ${JSON.stringify(result)}`)
  }
  return result
}
const poseOf = (id) =>
  evaluate(`(() => {
    const node = document.querySelector('[data-group-id="' + ${JSON.stringify(id)} + '"]')
    if (node === null) return null
    return {
      position: node.dataset.position ?? null,
      rotation: node.dataset.rotation ?? null,
      scale: node.dataset.scale ?? null,
    }
  })()`)
const feedback = () =>
  evaluate(`(() => {
    const node = document.querySelector('[data-socket-fit]')
    return node === null ? null : {
      kind: node.getAttribute('data-socket-fit'),
      code: node.getAttribute('data-socket-code'),
      field: node.getAttribute('data-socket-field'),
      text: node.textContent ?? '',
      distance: document.querySelector('[data-socket-distance]')?.textContent ?? null,
      angle: document.querySelector('[data-socket-angle]')?.textContent ?? null,
      span: document.querySelector('[data-socket-span]')?.textContent ?? null,
      residual: document.querySelector('[data-socket-residual]')?.textContent ?? null,
    }
  })()`)
const panelState = () =>
  evaluate(`(() => {
    const panel = document.querySelector('[data-socket-dock-panel]')
    if (panel === null) return null
    return {
      status: panel.getAttribute('data-socket-dock-status'),
      movingRoot: panel.getAttribute('data-socket-moving-root'),
      movingSocket: panel.getAttribute('data-socket-moving-socket'),
      targetSocket: panel.getAttribute('data-socket-target-socket'),
      stale: document.querySelector('[data-socket-stale]')?.textContent ?? null,
      empty: document.querySelector('[data-socket-empty]')?.textContent ?? null,
      viewState: document.querySelector('[data-socket-view-state]')?.textContent ?? null,
      applyDisabled:
        document.querySelector('[data-socket-apply]')?.disabled ?? null,
    }
  })()`)
const currentRevision = () =>
  evaluate(`window.lowpolyEditorApi.inspect().revision`)

async function main() {
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.navigate', { url: URL })
  await waitFor(`document.querySelector('.app') !== null`, 'app load')
  await waitFor(
    `typeof window.lowpolyEditorApi?.execute === 'function'`,
    'live editor API',
  )

  const identity = { x: 0, y: 0, z: 0, w: 1 }
  // Base assembly with two overlapping target sockets.
  await executeBatch([
    {
      type: 'create-group',
      groupId: 'ui-dock-base',
      name: 'UI Base',
      position: { x: 0, y: 0, z: 0 },
    },
  ])
  await executeBatch([
    {
      type: 'create-socket',
      parentGroupId: 'ui-dock-base',
      groupId: 'ui-port-a',
      name: 'UI Port A',
      role: 'mount',
      position: { x: 0, y: 1, z: 0 },
      rotation: identity,
      spanM: 0.2,
    },
    {
      type: 'create-socket',
      parentGroupId: 'ui-dock-base',
      groupId: 'ui-port-b',
      name: 'UI Port B',
      role: 'mount',
      position: { x: 0, y: 1, z: 0 },
      rotation: identity,
      spanM: 0.2,
    },
  ])
  // Nested ship -> bay assembly, with one part riding along.
  await executeBatch([
    {
      type: 'create-group',
      groupId: 'ui-dock-ship',
      name: 'UI Ship',
      position: { x: -3, y: 0, z: 2 },
      rotation: {
        x: 0,
        y: 0.25881904510252074,
        z: 0,
        w: 0.9659258262890683,
      },
    },
    {
      type: 'create-group',
      groupId: 'ui-dock-bay',
      name: 'UI Bay',
      parentGroupId: 'ui-dock-ship',
      position: { x: 0.2, y: 0.3, z: 0.1 },
    },
    {
      type: 'add-part',
      primitive: 'box',
      name: 'UI Hull',
      position: { x: 0, y: 0, z: 0 },
      parentGroupId: 'ui-dock-bay',
    },
  ])
  await executeBatch([
    {
      type: 'create-socket',
      parentGroupId: 'ui-dock-bay',
      groupId: 'ui-hitch',
      name: 'UI Hitch',
      role: 'hitch',
      position: { x: 0, y: 0.5, z: 0 },
      rotation: identity,
      spanM: 0.25,
    },
  ])
  // A socket-free group for the stale/invalid selection branch.
  await executeBatch([
    {
      type: 'create-group',
      groupId: 'ui-plain',
      name: 'UI Plain',
      position: { x: 5, y: 5, z: 0 },
    },
  ])

  await waitFor(
    `document.querySelector('[data-socket-dock-panel]') !== null`,
    'socket docking panel',
  )
  const hullId = await evaluate(`(() => {
    const inspection = window.lowpolyEditorApi.inspect()
    return inspection.parts.find((part) => part.name === 'UI Hull')?.id ?? null
  })()`)
  if (hullId === null) throw new Error('hull part was not created')

  // With no usable selection the panel starts empty and Apply stays disabled.
  const seeded = await panelState()
  if (seeded === null || seeded.applyDisabled !== true) {
    throw new Error(`unexpected initial panel: ${JSON.stringify(seeded)}`)
  }
  await screenshot('01-initial-panel.png')

  // A socket-free group is a stale docking target, never a silent preview.
  await click('[data-group-id="ui-plain"]')
  await waitFor(
    `document.querySelector('[data-socket-dock-status]')?.getAttribute('data-socket-dock-status') === 'stale'`,
    'stale plain-group selection',
  )
  const stale = await panelState()
  if (stale?.stale?.includes('no sockets') !== true) {
    throw new Error(`missing stale notice: ${JSON.stringify(stale)}`)
  }
  if ((await feedback()) !== null) {
    throw new Error('stale selection kept a fit readout')
  }
  await screenshot('02-stale-selection.png')

  // Selecting the hitch socket seeds its nearest nested assembly.
  await click('[data-group-id="ui-hitch"]')
  await waitFor(
    `document.querySelector('[data-socket-dock-panel]')?.getAttribute('data-socket-moving-root') === 'ui-dock-bay'`,
    'socket selection seeds the bay',
  )
  const bayCommitted = await poseOf('ui-dock-bay')
  const shipCommitted = await poseOf('ui-dock-ship')
  if (bayCommitted?.position == null || shipCommitted?.position == null) {
    throw new Error('nested assembly rows missing')
  }
  const seededFromSocket = await panelState()
  if (
    seededFromSocket?.movingSocket !== 'ui-hitch' ||
    seededFromSocket?.targetSocket !== 'ui-port-a' ||
    seededFromSocket?.applyDisabled !== true
  ) {
    throw new Error(
      `unexpected socket-seeded panel: ${JSON.stringify(seededFromSocket)}`,
    )
  }
  await screenshot('03-socket-seeded.png')

  // Hiding a part keeps the socket usable and calls out that it still moves.
  await click(`[data-part-toggle-hidden="${hullId}"]`)
  await waitFor(
    `document.querySelector('[data-socket-view-state]') !== null`,
    'hidden part note',
  )
  const hiddenNote = (await panelState())?.viewState ?? ''
  if (!hiddenNote.includes('hidden part')) {
    throw new Error(`missing hidden note: ${hiddenNote}`)
  }
  await screenshot('04-hidden-part.png')

  // Overlapping guides: both targets are offered and selectable.
  const targetOptions = await evaluate(`(() => {
    const select = document.querySelector('select[data-socket-target-socket]')
    return select instanceof HTMLSelectElement
      ? [...select.options].map((option) => option.value)
      : []
  })()`)
  if (
    !targetOptions.includes('ui-port-a') ||
    !targetOptions.includes('ui-port-b')
  ) {
    throw new Error(`overlapping targets missing: ${JSON.stringify(targetOptions)}`)
  }
  await setSelect('select[data-socket-target-socket]', 'ui-port-b')
  await waitFor(
    `document.querySelector('[data-socket-dock-panel]')?.getAttribute('data-socket-target-socket') === 'ui-port-b'`,
    'overlap target selection',
  )

  // Preview: the transient pose differs while the committed pose is pinned.
  await click('[data-socket-preview]')
  await waitFor(
    `document.querySelector('[data-socket-fit]')?.getAttribute('data-socket-fit') === 'ok'`,
    'preview fit readout',
  )
  const previewState = await feedback()
  const bayPreview = await poseOf('ui-dock-bay')
  if (bayPreview?.position === bayCommitted.position) {
    throw new Error('preview did not move the bay')
  }
  if ((await poseOf('ui-dock-ship'))?.position !== shipCommitted.position) {
    throw new Error('preview moved an assembly outside the moving root')
  }
  // The readout comes from the same revision-pinned MCP query.
  const fit = await evaluate(`window.lowpolyEditorApi.inspectDetails({
    kind: 'socket-fit',
    movingRootId: 'ui-dock-bay',
    movingSocketId: 'ui-hitch',
    targetSocketId: 'ui-port-b',
    rollDegrees: 0,
    offset: { x: 0, y: 0, z: 0 },
  })`)
  if (fit?.ok !== true) throw new Error(`socket-fit query failed: ${JSON.stringify(fit)}`)
  if (previewState?.distance !== `${fit.distanceM.toFixed(3)} m`) {
    throw new Error(
      `readout distance ${previewState?.distance} != query ${fit.distanceM}`,
    )
  }
  if (!previewState?.angle?.startsWith(fit.angleDegrees.toFixed(1))) {
    throw new Error(
      `readout angle ${previewState?.angle} != query ${fit.angleDegrees}`,
    )
  }
  if ((await panelState())?.applyDisabled !== false) {
    throw new Error('Apply stayed disabled after a successful preview')
  }
  await screenshot('05-preview-bay.png')

  // Escape cancels the transient pose and clears the readout.
  await pressKey('Escape')
  await waitFor(
    `document.querySelector('[data-socket-fit]') === null`,
    'Escape cleared fit readout',
  )
  if ((await poseOf('ui-dock-bay'))?.position !== bayCommitted.position) {
    throw new Error('cancel did not restore the committed bay pose')
  }
  await screenshot('06-cancelled.png')

  // Nested outer assembly: pick the parent root, preview, then Apply once.
  await setSelect('select[data-socket-moving-root]', 'ui-dock-ship')
  await waitFor(
    `document.querySelector('[data-socket-dock-panel]')?.getAttribute('data-socket-moving-root') === 'ui-dock-ship'`,
    'outer nested assembly selection',
  )
  if ((await panelState())?.movingSocket !== 'ui-hitch') {
    throw new Error('outer assembly lost the moving socket')
  }
  await click('[data-socket-preview]')
  await waitFor(
    `document.querySelector('[data-socket-fit]')?.getAttribute('data-socket-fit') === 'ok'`,
    'outer preview',
  )
  const shipPreview = await poseOf('ui-dock-ship')
  if (shipPreview?.position === shipCommitted.position) {
    throw new Error('outer preview did not move the ship')
  }
  const revisionBeforeApply = await currentRevision()
  const applied = await click('[data-socket-apply]')
  if (!applied) throw new Error('missing Apply button')
  await waitFor(
    `document.querySelector('[data-socket-fit]')?.textContent?.includes('Applied') === true`,
    'apply feedback',
  )
  const shipCommittedAfter = await poseOf('ui-dock-ship')
  if (shipCommittedAfter?.position !== shipPreview.position) {
    throw new Error(
      `committed pose ${JSON.stringify(shipCommittedAfter)} != preview ${JSON.stringify(shipPreview)}`,
    )
  }
  if (shipCommittedAfter.rotation !== shipPreview.rotation) {
    throw new Error('committed rotation does not match the preview')
  }
  if ((await currentRevision()) !== revisionBeforeApply + 1) {
    throw new Error('apply did not advance exactly one revision')
  }
  await screenshot('07-applied.png')

  // One undo restores the original committed pose.
  await evaluate(
    `document.activeElement instanceof HTMLElement && document.activeElement.blur()`,
  )
  await pressKey('z', 4)
  await waitFor(
    `document.querySelector('[data-group-id="ui-dock-ship"]')?.dataset.position === ${JSON.stringify(shipCommitted.position)}`,
    'single undo restored the ship',
  )
  await screenshot('08-undone.png')

  // Locked geometry refuses the fit and keeps the committed pose.
  await click(`[data-part-toggle-lock="${hullId}"]`)
  await waitFor(
    `document.querySelector('[data-part-toggle-lock="${hullId}"]')?.getAttribute('aria-pressed') === 'true'`,
    'hull locked',
  )
  await click('[data-socket-preview]')
  await waitFor(
    `document.querySelector('[data-socket-fit]')?.getAttribute('data-socket-code') === 'part-locked'`,
    'locked fit refusal',
  )
  if ((await poseOf('ui-dock-ship'))?.position !== shipCommitted.position) {
    throw new Error('locked refusal changed the committed pose')
  }
  await screenshot('09-locked.png')
  await click(`[data-part-toggle-lock="${hullId}"]`)
  await waitFor(
    `document.querySelector('[data-part-toggle-lock="${hullId}"]')?.getAttribute('aria-pressed') === 'false'`,
    'hull unlocked',
  )

  // A stale selection during a preview cancels the transient pose.
  await click('[data-socket-preview]')
  await waitFor(
    `document.querySelector('[data-socket-fit]')?.getAttribute('data-socket-fit') === 'ok'`,
    'preview before selection change',
  )
  await click('[data-group-id="ui-plain"]')
  await waitFor(
    `document.querySelector('[data-socket-dock-status]')?.getAttribute('data-socket-dock-status') === 'stale'`,
    'panel stale after selection change',
  )
  if ((await poseOf('ui-dock-ship'))?.position !== shipCommitted.position) {
    throw new Error('selection-change cancel did not restore the ship')
  }
  await screenshot('10-selection-cancel.png')

  const summary = await evaluate(`(() => {
    const inspection = window.lowpolyEditorApi.inspect()
    return {
      revision: inspection.revision,
      parts: inspection.parts.length,
      groups: inspection.groups.length,
      sockets: ['ui-port-a', 'ui-port-b', 'ui-hitch'].filter((id) =>
        inspection.groups.some((group) => group.id === id),
      ).length,
      panel: document.querySelector('[data-socket-dock-panel]')?.getAttribute('data-socket-dock-status') ?? null,
    }
  })()`)
  if (summary.sockets !== 3) {
    throw new Error(`expected three sockets, got ${summary.sockets}`)
  }
  writeFileSync(
    path.join(OUT, 'socket-dock-flow.json'),
    `${JSON.stringify(
      {
        seededFromSocket,
        preview: previewState,
        shipCommitted,
        shipPreview,
        shipCommittedAfter,
        summary,
      },
      null,
      2,
    )}\n`,
  )
  console.log(
    JSON.stringify(
      { ok: true, seededFromSocket, preview: previewState, summary },
      null,
      2,
    ),
  )
}

try {
  await main()
} finally {
  socket.close()
  chrome.kill('SIGTERM')
  await vite.close()
}
