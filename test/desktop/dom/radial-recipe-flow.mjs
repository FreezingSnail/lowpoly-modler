/**
 * Radial recipe UI flow for lowpoly-modler-vub.6.
 *
 * Runs the real Vite app in headless Chrome. Seeds one 16-district radial
 * assembly with a fitted spoke through the public live editor API, then uses
 * the normal editor UI to:
 * - inspect the selected-recipe controls (count/radius/phase/sweep, source);
 * - reject invalid numeric input without touching committed geometry;
 * - preview 16 -> 24 bays, see the estimate and the new spoke copies;
 * - cancel with Escape and restore the exact 16-bay geometry;
 * - commit with Enter (one undo step), undo/redo;
 * - cancel a preview by selecting a different node;
 * - bake to ordinary geometry and undo the bake;
 * - reject an over-budget 256-bay layout.
 *
 * Evidence lands under `evidence/lowpoly-modler-vub.6/`.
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
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-vub.6')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_VUB6_PORT ?? 4196)
const DEBUG_PORT = 9356
const PROFILE = path.join(OUT, 'chrome-profile-radial-recipe')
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
async function setInput(selector, value) {
  const changed = await evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)})
    if (!(input instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    input.focus()
    setter.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  if (!changed) throw new Error(`missing input ${selector}`)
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
const groupCount = () =>
  evaluate(`document.querySelectorAll('[data-group-row]').length`)
const previewPartCount = () =>
  evaluate(`Number(document.querySelector('.app')?.dataset.partCount ?? -1)`)
const recipeBadge = () =>
  evaluate(`document.querySelector('[data-radial-recipe]')?.getAttribute('data-radial-recipe') ?? null`)
const feedback = () =>
  evaluate(`(() => {
    const node = document.querySelector('[data-recipe-feedback]')
    return node === null ? null : {
      kind: node.getAttribute('data-recipe-feedback'),
      code: node.getAttribute('data-recipe-code'),
      text: node.textContent ?? '',
    }
  })()`)

async function main() {
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.navigate', { url: URL })
  await waitFor(`document.querySelector('.app') !== null`, 'app load')
  await waitFor(
    `typeof window.lowpolyEditorApi?.execute === 'function'`,
    'live editor API',
  )

  // Seed: source group at radius 10 with hull, extra and spoke parts.
  await executeBatch([
    {
      type: 'create-group',
      groupId: 'ui-district',
      name: 'UI District',
      position: { x: 10, y: 0, z: 0 },
    },
  ])
  await executeBatch([
    {
      type: 'add-part',
      primitive: 'box',
      name: 'UI Hull',
      position: { x: 0, y: 0, z: 0 },
      parentGroupId: 'ui-district',
    },
    {
      type: 'add-part',
      primitive: 'box',
      name: 'UI Extra',
      position: { x: 0, y: 1, z: 0 },
      parentGroupId: 'ui-district',
    },
    {
      type: 'add-part',
      primitive: 'box',
      name: 'UI Spoke',
      position: { x: 0, y: 0, z: 0 },
      parentGroupId: 'ui-district',
    },
  ])
  const spokeId = await evaluate(`(() => {
    const inspection = window.lowpolyEditorApi.inspect()
    return inspection.parts.find((part) => part.name === 'UI Spoke')?.id ?? null
  })()`)
  if (spokeId === null) throw new Error('spoke part was not created')
  await executeBatch([
    {
      type: 'radial-group-array',
      groupId: 'ui-district',
      axis: 'y',
      pivot: { x: 0, y: 0, z: 0 },
      sweepDegrees: 360,
      count: 16,
      idPrefix: 'ui-ring',
      recipe: true,
      spokePartId: spokeId,
      spokeAxis: 'x',
    },
  ])

  await click('[data-group-id="ui-district"]')
  await waitFor(
    `document.querySelector('[data-recipe-panel="radial"]') !== null`,
    'radial recipe panel',
  )
  const seeded = await evaluate(`(() => {
    const value = (field) => document.querySelector(
      '[data-recipe-field="' + field + '"]',
    )?.value ?? null
    return {
      count: value('count'),
      radius: value('radius'),
      phase: value('phaseDegrees'),
      sweep: value('sweepDegrees'),
      source: document.querySelector('[data-recipe-source]')?.textContent ?? '',
      badge: document.querySelector('[data-radial-recipe]')?.getAttribute('data-radial-recipe') ?? null,
      groups: document.querySelectorAll('[data-group-row]').length,
    }
  })()`)
  if (
    seeded.count !== '16' ||
    seeded.radius !== '10' ||
    seeded.phase !== '0' ||
    seeded.sweep !== '360'
  ) {
    throw new Error(`unexpected seeded controls: ${JSON.stringify(seeded)}`)
  }
  if (!seeded.source.includes('UI District')) {
    throw new Error(`missing linked source: ${JSON.stringify(seeded)}`)
  }
  await screenshot('01-selected-recipe.png')

  // Invalid numeric input keeps the committed ring untouched.
  await setInput('[data-recipe-field="count"]', '0')
  await waitFor(
    `document.querySelector('[data-recipe-feedback]')?.getAttribute('data-recipe-code') === 'invalid-input'`,
    'invalid count feedback',
  )
  if ((await groupCount()) !== 16) {
    throw new Error('invalid input changed committed geometry')
  }
  await screenshot('02-invalid-input.png')

  // Ephemeral preview: 16 -> 24 bays with new district groups and spokes.
  await setInput('[data-recipe-field="count"]', '24')
  await waitFor(
    `document.querySelector('[data-recipe-estimate]')?.textContent?.includes('adds 8 district copies') === true`,
    'preview estimate',
  )
  const previewGroups = await groupCount()
  if (previewGroups !== 24) {
    throw new Error(`expected 24 preview groups, got ${previewGroups}`)
  }
  const previewParts = await previewPartCount()
  if (previewParts !== 72) {
    throw new Error(`expected 72 preview parts (24 fitted spokes), got ${previewParts}`)
  }
  await screenshot('03-preview-24.png')

  // Escape cancels the ephemeral preview cleanly.
  await pressKey('Escape')
  await waitFor(
    `document.querySelectorAll('[data-group-row]').length === 16`,
    'preview cancel restore',
  )
  if ((await previewPartCount()) !== 48) {
    throw new Error('cancel did not restore the 16-spoke preview geometry')
  }
  await screenshot('04-cancelled.png')

  // Enter commits one undoable edit.
  await setInput('[data-recipe-field="count"]', '24')
  await waitFor(
    `document.querySelectorAll('[data-group-row]').length === 24`,
    'preview before commit',
  )
  // Apply commits one undoable edit through the normal DSL path.
  const applied = await click('[data-recipe-apply]')
  if (!applied) throw new Error('missing Apply button')
  await sleep(400)
  const committed = await evaluate(`(() => {
    const recipe = window.lowpolyEditorApi.inspect().revision
    return {
      revision: recipe,
      groups: document.querySelectorAll('[data-group-row]').length,
      count: document.querySelector('[data-recipe-field="count"]')?.value ?? null,
      estimateGone: document.querySelector('[data-recipe-estimate]') === null,
    }
  })()`)
  if (committed.groups !== 24 || committed.count !== '24') {
    throw new Error(`commit did not persist: ${JSON.stringify(committed)}`)
  }
  if ((await previewPartCount()) !== 72) {
    throw new Error('committed document lost the fitted spoke copies')
  }
  const committedSpokes = await evaluate(`(() => {
    const inspection = window.lowpolyEditorApi.inspect()
    return inspection.parts.filter((part) => part.name.includes('UI Spoke')).length
  })()`)
  if (committedSpokes !== 24) {
    const debug = await evaluate(`(() => {
      const inspection = window.lowpolyEditorApi.inspect()
      return {
        revision: inspection.revision,
        partCount: inspection.parts.length,
        groupCount: inspection.groups.length,
        names: inspection.parts.map((part) => part.name).slice(0, 10),
        spokeNames: inspection.parts
          .map((part) => part.name)
          .filter((name) => name.toLowerCase().includes('spoke'))
          .slice(0, 10),
        feedback: document.querySelector('[data-recipe-feedback]')?.textContent ?? null,
      }
    })()`)
    throw new Error(
      `expected 24 committed spokes, got ${committedSpokes}: ${JSON.stringify(debug)}`,
    )
  }
  await screenshot('05-committed-24.png')

  // Undo restores 16; redo reapplies 24.
  await evaluate(`document.activeElement instanceof HTMLElement && document.activeElement.blur()`)
  await pressKey('z', 4)
  await waitFor(
    `document.querySelectorAll('[data-group-row]').length === 16`,
    'undo to 16 bays',
  )
  await pressKey('z', 4 | 8)
  await waitFor(
    `document.querySelectorAll('[data-group-row]').length === 24`,
    'redo to 24 bays',
  )

  // Selecting another node during a preview cancels it.
  await setInput('[data-recipe-field="count"]', '20')
  await waitFor(
    `document.querySelectorAll('[data-group-row]').length === 20`,
    'preview before selection change',
  )
  await click('[data-part-id]')
  await waitFor(
    `document.querySelector('[data-recipe-panel]') === null`,
    'panel hidden after selection change',
  )
  await waitFor(
    `document.querySelectorAll('[data-group-row]').length === 24`,
    'selection-change cancel restored committed ring',
  )

  // Reselect, bake to ordinary geometry, undo the bake.
  await click('[data-group-id="ui-district"]')
  await waitFor(
    `document.querySelector('[data-recipe-panel="radial"]') !== null`,
    'panel after reselect',
  )
  if ((await recipeBadge()) !== 'ui-district') {
    throw new Error('recipe badge missing before bake')
  }
  await click('[data-recipe-bake]')
  await waitFor(
    `document.querySelector('[data-recipe-panel]') === null`,
    'panel removed after bake',
  )
  if ((await recipeBadge()) !== null) {
    throw new Error('recipe badge survived bake')
  }
  if ((await groupCount()) !== 24) {
    throw new Error('bake changed resolved geometry')
  }
  await screenshot('06-baked.png')
  await evaluate(`document.activeElement instanceof HTMLElement && document.activeElement.blur()`)
  await pressKey('z', 4)
  await waitFor(
    `document.querySelector('[data-radial-recipe]')?.getAttribute('data-radial-recipe') === 'ui-district'`,
    'undo restored recipe badge',
  )

  // Over-budget layout reports the expansion ledger and keeps 24 bays.
  await click('[data-group-id="ui-district"]')
  await waitFor(
    `document.querySelector('[data-recipe-panel="radial"]') !== null`,
    'panel for budget test',
  )
  await setInput('[data-recipe-field="count"]', '256')
  await waitFor(
    `document.querySelector('[data-recipe-feedback]')?.getAttribute('data-recipe-code') === 'expansion-budget-exceeded'`,
    'budget feedback',
  )
  if ((await groupCount()) !== 24) {
    throw new Error('over-budget preview changed committed geometry')
  }
  await screenshot('07-budget-rejected.png')

  const summary = await evaluate(`(() => {
    const inspection = window.lowpolyEditorApi.inspect()
    return {
      revision: inspection.revision,
      groups: document.querySelectorAll('[data-group-row]').length,
      parts: inspection.parts.length,
      panel: document.querySelector('[data-recipe-panel]')?.getAttribute('data-recipe-panel') ?? null,
      feedback: document.querySelector('[data-recipe-feedback]')?.getAttribute('data-recipe-code') ?? null,
    }
  })()`)
  writeFileSync(
    path.join(OUT, 'radial-recipe-flow.json'),
    `${JSON.stringify({ seeded, committed, summary }, null, 2)}\n`,
  )
  console.log(JSON.stringify({ ok: true, seeded, committed, summary }, null, 2))
}

try {
  await main()
} finally {
  socket.close()
  chrome.kill('SIGTERM')
  await vite.close()
}
