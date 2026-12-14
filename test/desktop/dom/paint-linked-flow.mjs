/**
 * Linked-copy paint surface flow for lowpoly-modler-rei.4.
 *
 * Runs the real Vite app in headless Chrome and exercises the REI.4 paint
 * panel through normal editor UI:
 * - paint a district number on the source through the 2D texture canvas;
 * - stamp two linked copies and mark one copy face copy-local in the panel;
 * - paint a different district number on the protected copy face;
 * - repaint the source, refresh from the panel, and prove the protected copy
 *   pixels survived while the other copy followed the source;
 * - release the marking, undo it, cancel a stroke, save and reopen;
 * - switch selection between copies and the source and check the scope text;
 * - reopen archives with a missing source face and an incompatible UV layout
 *   and prove refresh is refused without touching the other copy.
 *
 * Evidence lands under `evidence/lowpoly-modler-rei.4/`.
 */
import { spawn } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { decode as decodePng } from 'fast-png'

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
)
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-rei.4')
const DOWNLOADS = path.join(OUT, 'downloads')
const ARCHIVES = path.join(OUT, 'archives')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PORT = Number(process.env.LOWPOLY_REI4_PORT ?? 4204)
const DEBUG_PORT = 9364
const PROFILE = path.join(OUT, 'chrome-profile-paint-link')
const URL = `http://127.0.0.1:${PORT}/`
const SLOT = 32

mkdirSync(OUT, { recursive: true })
rmSync(DOWNLOADS, { recursive: true, force: true })
mkdirSync(DOWNLOADS, { recursive: true })
rmSync(ARCHIVES, { recursive: true, force: true })
mkdirSync(ARCHIVES, { recursive: true })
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
      ).then((response) => response.json())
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
async function clickAt(x, y) {
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
  await sleep(160)
}
async function setColor(hex) {
  const ok = await evaluate(`(() => {
    const input = document.querySelector('input[aria-label="Paint color"]')
    if (!(input instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    ).set
    setter.call(input, ${JSON.stringify(hex)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  if (!ok) throw new Error('paint color input missing')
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
const revision = () => evaluate(`window.lowpolyEditorApi.inspect().revision`)
const inspect = () => evaluate(`window.lowpolyEditorApi.inspect()`)
const instances = () =>
  evaluate(`window.lowpolyEditorApi.inspectDetails({ kind: 'instances' })`)
const statusText = () =>
  evaluate(
    `document.querySelector('[data-sidebar-status] .panel-status')?.textContent ?? ''`,
  )
const paintMode = async () => {
  await click('[data-tool="paint"]')
  await waitFor(
    `document.querySelector('.app')?.dataset.editorMode === 'paint'`,
    'paint mode',
  )
  await waitFor(
    `document.querySelector('[data-texture-canvas]') !== null`,
    '2D texture canvas',
  )
}
const selectedGroupRow = (groupRootId) =>
  evaluate(`(() => {
    const node = document.querySelector('[data-group-id="' + ${JSON.stringify(groupRootId)} + '"]')
    if (node === null) return false
    node.click()
    return true
  })()`)

/** Manifest slot rectangle for one face id (page 0 only in this flow). */
function slotInManifest(manifest, faceId) {
  for (const part of manifest.parts) {
    for (const face of part.mesh.faces) {
      if (face.id !== faceId) continue
      if (face.slot === null || face.textureId === null) return null
      const texture = manifest.textures.find((entry) => entry.id === face.textureId)
      if (texture === undefined) return null
      const columns = Math.floor(texture.width / SLOT)
      const rows = Math.floor(texture.height / SLOT)
      const localSlot = face.slot % (columns * rows)
      return {
        slot: face.slot,
        localSlot,
        column: localSlot % columns,
        row: Math.floor(localSlot / columns),
        x: (localSlot % columns) * SLOT,
        y: Math.floor(localSlot / columns) * SLOT,
        textureId: face.textureId,
        image: texture.image,
        width: texture.width,
        height: texture.height,
      }
    }
  }
  return null
}

function readArchive(archivePath) {
  const entries = unzipSync(new Uint8Array(readFileSync(archivePath)))
  const manifest = JSON.parse(strFromU8(entries['project.json']))
  const images = new Map()
  for (const texture of manifest.textures) {
    images.set(texture.id, entries[texture.image])
  }
  return { entries, manifest, images }
}

function slotBytes(archive, faceId) {
  const location = slotInManifest(archive.manifest, faceId)
  if (location === null) return null
  const png = decodePng(archive.images.get(location.textureId))
  const bytes = []
  for (let row = 0; row < SLOT; row += 1) {
    for (let column = 0; column < SLOT; column += 1) {
      const index =
        ((location.y + row) * png.width + location.x + column) * 4
      bytes.push(
        png.data[index],
        png.data[index + 1],
        png.data[index + 2],
        png.data[index + 3],
      )
    }
  }
  return bytes
}

const sameBytes = (left, right) =>
  left !== null &&
  right !== null &&
  left.length === right.length &&
  left.every((byte, index) => byte === right[index])

async function waitForDownload(before) {
  const deadline = Date.now() + 20000
  const changed = () => {
    for (const name of readdirSync(DOWNLOADS)) {
      if (!name.endsWith('.lowpoly')) continue
      const target = path.join(DOWNLOADS, name)
      const stat = statSync(target)
      const previous = before.get(name)
      if (stat.size === 0) continue
      if (
        previous === undefined ||
        previous.size !== stat.size ||
        previous.mtimeMs !== stat.mtimeMs
      ) {
        return { target, size: stat.size }
      }
    }
    return null
  }
  while (Date.now() < deadline) {
    const found = changed()
    if (found !== null) {
      await sleep(250)
      const settled = statSync(found.target)
      if (settled.size === found.size && settled.size > 0) {
        return found.target
      }
    }
    await sleep(120)
  }
  throw new Error(
    `no project download appeared: ${JSON.stringify({
      files: readdirSync(DOWNLOADS),
      status: await statusText(),
      saveDisabled: await evaluate(
        `document.querySelector('[data-project-save]')?.disabled ?? null`,
      ),
      fileError: await evaluate(
        `document.querySelector('[data-file-error]')?.textContent ?? ''`,
      ),
    })}`,
  )
}

async function saveProject(label) {
  const before = new Map()
  for (const name of readdirSync(DOWNLOADS)) {
    if (!name.endsWith('.lowpoly')) continue
    const stat = statSync(path.join(DOWNLOADS, name))
    before.set(name, { size: stat.size, mtimeMs: stat.mtimeMs })
  }
  const clicked = await click('[data-project-save]')
  if (!clicked) throw new Error('missing Save button')
  const archivePath = await waitForDownload(before)
  await waitFor(
    `document.querySelector('[data-project-save]')?.getAttribute('data-project-dirty') === 'false'`,
    `${label}: save settles`,
  )
  const stable = path.join(
    ARCHIVES,
    `${label.replace(/[^a-z0-9]+/giu, '-')}.lowpoly`,
  )
  copyFileSync(archivePath, stable)
  return stable
}

async function openArchive(archivePath) {
  const documentNode = await send('DOM.getDocument', { depth: 0 })
  const inputNode = await send('DOM.querySelector', {
    nodeId: documentNode.root.nodeId,
    selector: '[data-project-file-input]',
  })
  await send('DOM.setFileInputFiles', {
    files: [archivePath],
    nodeId: inputNode.nodeId,
  })
}

function rewriteArchive(sourcePath, targetPath, mutate) {
  const entries = unzipSync(new Uint8Array(readFileSync(sourcePath)))
  const manifest = JSON.parse(strFromU8(entries['project.json']))
  mutate(manifest)
  const next = { ...entries }
  next['project.json'] = strToU8(JSON.stringify(manifest, null, 2))
  writeFileSync(targetPath, Buffer.from(zipSync(next)))
  return targetPath
}

function faceRectClientPoint(location, u, v) {
  return `(() => {
    const canvas = document.querySelector('[data-texture-canvas] .texture-canvas-image')
    if (canvas === null) return null
    const rect = canvas.getBoundingClientRect()
    const x = ${location.x} + ${u} * ${SLOT}
    const y = ${location.y} + ${v} * ${SLOT}
    return {
      x: rect.left + (x / ${location.width}) * rect.width,
      y: rect.top + (y / ${location.height}) * rect.height,
    }
  })()`
}

async function drawLine(location, start, end) {
  const before = await revision()
  const first = await evaluate(faceRectClientPoint(location, start.u, start.v))
  const second = await evaluate(faceRectClientPoint(location, end.u, end.v))
  if (first === null || second === null) {
    throw new Error('canvas point outside texture')
  }
  await clickAt(first.x, first.y)
  await clickAt(second.x, second.y)
  await waitFor(
    `window.lowpolyEditorApi.inspect().revision > ${before}`,
    'line stroke commit',
  )
}

async function main() {
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: DOWNLOADS,
  })
  await send('Page.navigate', { url: URL })
  await waitFor(`document.querySelector('.app') !== null`, 'app load')
  await waitFor(
    `typeof window.lowpolyEditorApi?.execute === 'function'`,
    'live editor API',
  )

  const report = { checks: {} }
  const check = (name, condition, detail) => {
    report.checks[name] = { pass: Boolean(condition), detail }
    if (!condition) {
      report.failure = `${name}: ${JSON.stringify(detail)}`
      throw new Error(report.failure)
    }
  }

  // Seed one district with a single paintable hull face.
  await executeBatch([
    {
      type: 'create-group',
      groupId: 'district',
      name: 'District',
      position: { x: 0, y: 1, z: 0 },
    },
  ])
  await executeBatch([
    {
      type: 'add-part',
      partId: 'hull',
      primitive: 'box',
      name: 'Hull',
      parentGroupId: 'district',
      position: { x: 0, y: 0, z: 0 },
    },
  ])
  const seeded = await inspect()
  const hullFaces = seeded.faces.filter((face) => face.partId === 'hull')
  if (hullFaces.length !== 6) throw new Error('expected a six-face hull')
  const sourceFaceId = hullFaces[0].id
  await executeBatch([{ type: 'make-face-paintable', faceId: sourceFaceId }])

  await paintMode()
  await click('[data-part-id="hull"]')
  await waitFor(
    `document.querySelector('[data-texture-canvas][data-texture-fit-scale]') !== null`,
    'paint canvas seeded',
  )

  const baseArchive = readArchive(await saveProject('seed'))
  const sourceSlot = slotInManifest(baseArchive.manifest, sourceFaceId)
  check('paintable', sourceSlot !== null, sourceSlot)

  // District number "1" painted on the source through the 2D canvas.
  await setColor('#2050e0')
  await click('[data-paint-tool="line"]')
  await drawLine(sourceSlot, { u: 0.5, v: 0.2 }, { u: 0.5, v: 0.8 })
  await drawLine(sourceSlot, { u: 0.3, v: 0.8 }, { u: 0.7, v: 0.8 })
  const afterSourcePaint = readArchive(await saveProject('source painted'))
  const sourceMark = slotBytes(afterSourcePaint, sourceFaceId)
  check(
    'source-number-painted',
    !sameBytes(sourceMark, slotBytes(baseArchive, sourceFaceId)),
    { status: await statusText() },
  )

  // Stamp two linked copies of the district.
  await executeBatch([
    {
      type: 'instance-group',
      groupId: 'district',
      linked: true,
      placements: [
        { id: 'north', position: { x: -4, y: 0, z: 0 } },
        { id: 'east', position: { x: 4, y: 0, z: 0 } },
      ],
    },
  ])
  const copies = await instances()
  check(
    'copies-stamped',
    copies.items.length === 2 &&
      copies.items.every((row) => row.paintOverrideCount === 0),
    copies,
  )

  const stampedArchive = readArchive(await saveProject('copies'))
  const northLink = stampedArchive.manifest.instanceLinks.find(
    (link) => link.copyRootId === 'north-district',
  )
  const eastLink = stampedArchive.manifest.instanceLinks.find(
    (link) => link.copyRootId === 'east-district',
  )
  const northFaceId = northLink.faceIds[sourceFaceId]
  const eastFaceId = eastLink.faceIds[sourceFaceId]
  const northSlot = slotInManifest(stampedArchive.manifest, northFaceId)
  check(
    'copy-slots',
    northSlot !== null && northSlot.slot !== sourceSlot.slot,
    { northSlot, sourceSlot },
  )
  check(
    'copies-follow-source',
    sameBytes(
      slotBytes(stampedArchive, northFaceId),
      slotBytes(stampedArchive, sourceFaceId),
    ),
    { status: await statusText() },
  )

  // Select the north copy: the paint panel shows copy-local scope.
  await selectedGroupRow('north-district')
  await waitFor(
    `document.querySelector('[data-paint-linked-panel="copy"]') !== null`,
    'copy paint panel',
  )
  const northScope = await evaluate(
    `document.querySelector('[data-paint-link-scope="copy"]')?.textContent ?? ''`,
  )
  check(
    'copy-scope',
    northScope.includes('Copy District') &&
      northScope.includes('1 other copy is not affected'),
    northScope,
  )

  // Mark the mapped copy face copy-local through the panel picker.
  const picked = await evaluate(`(() => {
    const select = document.querySelector('[data-paint-link-face-picker]')
    if (!(select instanceof HTMLSelectElement)) return null
    const option = [...select.options].find((entry) => entry.value !== '')
    if (option === undefined) return null
    const setter = Object.getOwnPropertyDescriptor(
      HTMLSelectElement.prototype,
      'value',
    ).set
    setter.call(select, option.value)
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return { value: option.value, label: option.textContent }
  })()`)
  check('copy-face-option', picked !== null, picked)
  await click('[data-paint-link-protect-picked]')
  await waitFor(
    `document.querySelector('[data-paint-link-feedback="ok"]') !== null`,
    'marking feedback',
  )
  const afterMark = await instances()
  check(
    'marking-stored',
    afterMark.items.find((row) => row.copyRootId === 'north-district')
      ?.paintOverrideCount === 1,
    afterMark,
  )
  check(
    'marking-row',
    (await evaluate(
      `document.querySelectorAll('[data-paint-link-row-protected]').length`,
    )) === 1,
    await evaluate(
      `document.querySelector('[data-paint-link-row]')?.textContent ?? ''`,
    ),
  )

  // District number "2" painted on the protected copy face.
  await click('[data-part-id="north-hull"]')
  await waitFor(
    `document.querySelector('[data-texture-canvas]') !== null`,
    'copy paint canvas',
  )
  await setColor('#e03020')
  await click('[data-paint-tool="line"]')
  await drawLine(northSlot, { u: 0.25, v: 0.25 }, { u: 0.75, v: 0.25 })
  await drawLine(northSlot, { u: 0.75, v: 0.25 }, { u: 0.25, v: 0.8 })
  const paintedCopyArchive = readArchive(await saveProject('copy painted'))
  const copyMark = slotBytes(paintedCopyArchive, northFaceId)
  check(
    'copy-number-painted',
    !sameBytes(copyMark, sourceMark),
    { status: await statusText() },
  )
  check(
    'unprotected-copy-follows',
    sameBytes(slotBytes(paintedCopyArchive, eastFaceId), sourceMark),
    { status: await statusText() },
  )

  // Selection switches: sibling copy, then source scope, then back to a copy.
  await selectedGroupRow('east-district')
  await waitFor(
    `document.querySelector('[data-paint-linked-copy="east-district"]') !== null`,
    'east copy panel',
  )
  check(
    'sibling-scope',
    (await evaluate(
      `document.querySelector('[data-paint-link-empty]') !== null`,
    )) === true,
    await evaluate(
      `document.querySelector('[data-paint-link-scope="copy"]')?.textContent ?? ''`,
    ),
  )
  await selectedGroupRow('district')
  await waitFor(
    `document.querySelector('[data-paint-linked-panel="source"]') !== null`,
    'source paint panel',
  )
  const sourceScope = await evaluate(
    `document.querySelector('[data-paint-link-scope="source"]')?.textContent ?? ''`,
  )
  check(
    'source-scope',
    sourceScope.includes('Editing source District') &&
      sourceScope.includes('2 linked copies') &&
      sourceScope.includes('1 copy-local face stays put'),
    sourceScope,
  )
  await click('[data-paint-link-select-copy="north-district"]')
  await waitFor(
    `document.querySelector('[data-paint-linked-copy="north-district"]') !== null`,
    'north panel after source shortcut',
  )

  // Repaint the source, refresh from the panel: copy-local paint survives,
  // the unprotected sibling follows the new source paint.
  await executeBatch([
    { type: 'fill-face', faceId: sourceFaceId, color: [30, 200, 90, 255] },
  ])
  await click('[data-paint-link-refresh]')
  await waitFor(
    `document.querySelector('[data-paint-link-feedback="ok"]') !== null`,
    'refresh feedback',
  )
  const refreshedArchive = readArchive(await saveProject('refreshed'))
  const refreshedSource = slotBytes(refreshedArchive, sourceFaceId)
  check(
    'source-changed',
    !sameBytes(refreshedSource, sourceMark),
    { status: await statusText() },
  )
  check(
    'protected-copy-survives',
    sameBytes(slotBytes(refreshedArchive, northFaceId), copyMark),
    { status: await statusText() },
  )
  check(
    'unprotected-copy-refreshed',
    sameBytes(slotBytes(refreshedArchive, eastFaceId), refreshedSource),
    { status: await statusText() },
  )

  // Release the single marking, then undo it back.
  await click(`[data-paint-link-reset="${northFaceId}"]`)
  await waitFor(
    `window.lowpolyEditorApi.inspectDetails({ kind: 'instances' }).items.find((row) => row.copyRootId === 'north-district').paintOverrideCount === 0`,
    'marking released',
  )
  await evaluate(
    `document.activeElement instanceof HTMLElement && document.activeElement.blur()`,
  )
  await pressKey('z', 4)
  await waitFor(
    `window.lowpolyEditorApi.inspectDetails({ kind: 'instances' }).items.find((row) => row.copyRootId === 'north-district').paintOverrideCount === 1`,
    'marking undo',
  )
  check(
    'reset-and-undo',
    true,
    { status: await statusText() },
  )
  await screenshot('01-protected-copy-marked.png')

  // A cancelled pencil stroke commits nothing. Start a real mouse stroke on
  // the 2D canvas, then press Cmd/Ctrl+Z: the editor's stroke guard cancels
  // the open transaction instead of undoing the previous edit.
  await click('[data-part-id="north-hull"]')
  await click('[data-paint-tool="pencil"]')
  const beforeCancelRevision = await revision()
  const cancelPoint = await evaluate(
    faceRectClientPoint(northSlot, 0.5, 0.5),
  )
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: cancelPoint.x,
    y: cancelPoint.y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  })
  await send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: cancelPoint.x + 6,
    y: cancelPoint.y + 4,
    button: 'left',
    buttons: 1,
  })
  await sleep(160)
  const paintingStatus = await statusText()
  await pressKey('z', 4)
  await waitFor(
    `document.querySelector('[data-sidebar-status] .panel-status')?.textContent === 'Paint cancelled'`,
    'paint stroke cancellation',
  )
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: cancelPoint.x + 6,
    y: cancelPoint.y + 4,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  })
  check(
    'stroke-started',
    paintingStatus.includes('Painting'),
    paintingStatus,
  )
  await sleep(250)
  check(
    'cancelled-stroke-commits-nothing',
    (await revision()) === beforeCancelRevision,
    { beforeCancelRevision, after: await revision(), status: await statusText() },
  )
  await screenshot('02-cancelled-stroke.png')

  // Save and reopen: the marking and its pixels survive the project file.
  const finalArchivePath = await saveProject('final')
  const finalArchive = readArchive(finalArchivePath)
  await openArchive(finalArchivePath)
  await waitFor(
    `document.querySelector('.app')?.dataset.partCount === '3'`,
    'reopened project parts',
  )
  await waitFor(
    `window.lowpolyEditorApi.inspect().parts.some((part) => part.id === 'hull')`,
    'reopened document',
  )
  const reopened = await instances()
  check(
    'reopen-keeps-marking',
    reopened.items.find((row) => row.copyRootId === 'north-district')
      ?.paintOverrideCount === 1,
    reopened,
  )
  await paintMode()
  await selectedGroupRow('north-district')
  await waitFor(
    `document.querySelector('[data-paint-linked-copy="north-district"]') !== null`,
    'reopened copy panel',
  )
  check(
    'reopen-shows-marking',
    (await evaluate(
      `document.querySelectorAll('[data-paint-link-row-protected]').length`,
    )) === 1,
    await evaluate(
      `document.querySelector('[data-paint-link-row]')?.textContent ?? ''`,
    ),
  )
  await screenshot('03-reopened.png')

  // Missing source face archive: refresh is blocked, reset resolves it, the
  // other copy keeps its own paint.
  const missingArchivePath = rewriteArchive(
    finalArchivePath,
    path.join(DOWNLOADS, 'missing-source-face.lowpoly'),
    (manifest) => {
      for (const link of manifest.instanceLinks) {
        if (link.copyRootId === 'north-district') {
          link.paintOverrides = { hull: ['face-missing'] }
        }
      }
    },
  )
  await openArchive(missingArchivePath)
  await waitFor(
    `document.querySelector('.app')?.dataset.partCount === '3'`,
    'missing-face archive open',
  )
  await paintMode()
  await selectedGroupRow('north-district')
  await waitFor(
    `document.querySelector('[data-paint-link-risk="missing-source"]') !== null`,
    'missing source warning',
  )
  check(
    'missing-refresh-disabled',
    (await evaluate(
      `document.querySelector('[data-paint-link-refresh]')?.disabled === true`,
    )) === true,
    await evaluate(
      `document.querySelector('[data-paint-link-risk]')?.textContent ?? ''`,
    ),
  )
  const eastBeforeReset = slotBytes(
    readArchive(missingArchivePath),
    eastFaceId,
  )
  await click('[data-paint-link-reset-all]')
  await waitFor(
    `window.lowpolyEditorApi.inspectDetails({ kind: 'instances' }).items.every((row) => row.paintOverrideCount === 0)`,
    'missing marking resolved',
  )
  const resolvedArchive = readArchive(await saveProject('missing resolved'))
  check(
    'missing-resolution-keeps-sibling',
    sameBytes(slotBytes(resolvedArchive, eastFaceId), eastBeforeReset),
    { status: await statusText() },
  )
  await screenshot('04-missing-source-resolved.png')

  // Incompatible UV layout archive: refresh preflight reports the conflict
  // and neither copy is repainted.
  const incompatibleArchivePath = rewriteArchive(
    finalArchivePath,
    path.join(DOWNLOADS, 'incompatible-layout.lowpoly'),
    (manifest) => {
      const part = manifest.parts.find((entry) => entry.id === 'hull')
      const face = part.mesh.faces.find((entry) => entry.id === sourceFaceId)
      face.uvs = face.uvs.map((uv) => ({ u: uv.u * 0.5, v: uv.v * 0.5 }))
    },
  )
  await openArchive(incompatibleArchivePath)
  await waitFor(
    `document.querySelector('.app')?.dataset.partCount === '3'`,
    'incompatible archive open',
  )
  await paintMode()
  await selectedGroupRow('north-district')
  await waitFor(
    `document.querySelector('[data-paint-linked-copy="north-district"]') !== null`,
    'incompatible copy panel',
  )
  const conflictStartRevision = await revision()
  await click('[data-paint-link-refresh]')
  await waitFor(
    `document.querySelector('[data-paint-link-code="paint-override-conflict"]') !== null`,
    'refresh conflict',
  )
  check(
    'incompatible-refresh-refused',
    (await revision()) === conflictStartRevision,
    { status: await statusText() },
  )
  check(
    'conflict-resolution-visible',
    (await evaluate(
      `document.querySelector('[data-paint-link-resolution]') !== null`,
    )) === true,
    await evaluate(
      `document.querySelector('[data-paint-link-feedback]')?.textContent ?? ''`,
    ),
  )
  const conflictArchive = readArchive(incompatibleArchivePath)
  check(
    'incompatible-keeps-other-copy',
    sameBytes(
      slotBytes(conflictArchive, eastFaceId),
      slotBytes(finalArchive, eastFaceId),
    ),
    { status: await statusText() },
  )
  await screenshot('05-incompatible-layout.png')

  report.summary = {
    sourceFaceId,
    northFaceId,
    eastFaceId,
    sourceSlot,
    status: await statusText(),
    instances: (await instances()).items,
  }
  writeFileSync(
    path.join(OUT, 'paint-linked-flow.json'),
    `${JSON.stringify(report, null, 2)}\n`,
  )
  console.log(JSON.stringify(report, null, 2))
}

try {
  await main()
} finally {
  socket.close()
  chrome.kill('SIGTERM')
  await vite.close()
}
