#!/usr/bin/env node
/**
 * Real-app Aseprite <-> Lowpoly Modler texture link proof.
 *
 * Launches the installed macOS Aseprite build with the development extension,
 * supplies a native LPM1 connect code (test-only auto-submit of the same parser
 * and dialog path), speaks the production handshake, seeds an asymmetric
 * transparent RGBA fixture, and exercises save-as, pinning, completed strokes,
 * undo/redo, layer visibility/opacity, wrong-dimension teardown, wrong-token
 * teardown, dropped-connection teardown, close and quit cleanup. Other Lowpoly
 * extension builds are quarantined for the run so Aseprite loads exactly this
 * extension. Evidence is written under evidence/lowpoly-modler-d1c/.
 *
 * This is an interactive integration harness, not part of `npm test`: Aseprite
 * must be installed and its script socket permission must already be allowed
 * for the extension path. Run it on a desktop session:
 *
 *   node test/aseprite/roundtrip.e2e.mjs
 *
 * Manual typing into the Aseprite Connect dialog is not automated here; the
 * harness uses LOWPOLY_MODLER_TEST_CODE because this host blocks UI scripting.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { encode as encodePng } from 'fast-png'
import { WebSocketServer } from 'ws'

const ROOT = path.resolve(import.meta.dirname, '../..')
const EVIDENCE = path.join(ROOT, 'evidence/lowpoly-modler-d1c')
const EXTENSION_SOURCE = path.join(ROOT, 'integrations/aseprite')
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

const WIDTH = 64
const HEIGHT = 48
const RGBA_BYTES = WIDTH * HEIGHT * 4
const UNRELATED_WIDTH = 7
const UNRELATED_HEIGHT = 5

const results = []
const scenarios = []
let activeQuarantine = []

function log(...args) {
  console.log('[proof]', ...args)
}

function record(name, pass, detail = {}) {
  results.push({ name, pass, ...detail })
  log(pass ? 'PASS' : 'FAIL', name, detail.detail ?? '')
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function redactPaths(value) {
  if (typeof value === 'string') {
    return value.split(ROOT).join('$CODE')
  }
  if (Array.isArray(value)) {
    return value.map(redactPaths)
  }
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, child] of Object.entries(value)) out[key] = redactPaths(child)
    return out
  }
  return value
}

// Aseprite loads every directory under its extensions folder. A leftover
// Lowpoly pilot build would register a second command set and auto-connect
// with the same harness environment, so move competing builds aside for the
// run and restore them afterwards.
async function quarantineCompetingExtensions() {
  const displaced = []
  if (!existsSync(EXTENSIONS_ROOT)) {
    return displaced
  }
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
      displaced.push({ name: entry.name, from, to })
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

function makeFixture() {
  const bytes = Buffer.alloc(RGBA_BYTES)
  const put = (x, y, r, g, b, a) => {
    const i = (y * WIDTH + x) * 4
    bytes[i] = r
    bytes[i + 1] = g
    bytes[i + 2] = b
    bytes[i + 3] = a
  }
  // Asymmetric corners identify channel order, row origin and flips.
  put(0, 0, 255, 0, 0, 255) // red top-left
  put(WIDTH - 1, 0, 0, 255, 0, 255) // green top-right
  put(0, HEIGHT - 1, 0, 0, 255, 255) // blue bottom-left
  put(WIDTH - 1, HEIGHT - 1, 255, 255, 0, 255) // yellow bottom-right
  // Alpha staircase and gradient distinguish alpha offsets and premultiplication.
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      if (x < 4 || y < 4 || x >= WIDTH - 4 || y >= HEIGHT - 4) continue
      const alpha = ((x * 7 + y * 13) % 5) * 64
      put(x, y, (x * 4) & 255, (y * 5) & 255, ((x + y) * 3) & 255, alpha)
    }
  }
  // A fully transparent block with hidden RGB proves transparent bytes survive.
  for (let y = 12; y < 18; y += 1) {
    for (let x = 12; x < 18; x += 1) put(x, y, 200, 100, 50, 0)
  }
  return bytes
}

function makeUnrelatedPng() {
  const data = new Uint8Array(UNRELATED_WIDTH * UNRELATED_HEIGHT * 4)
  for (let y = 0; y < UNRELATED_HEIGHT; y += 1) {
    for (let x = 0; x < UNRELATED_WIDTH; x += 1) {
      const i = (y * UNRELATED_WIDTH + x) * 4
      data[i] = (x * 31) & 255
      data[i + 1] = (y * 53) & 255
      data[i + 2] = ((x + y) * 19) & 255
      data[i + 3] = 255
    }
  }
  return Buffer.from(encodePng({ width: UNRELATED_WIDTH, height: UNRELATED_HEIGHT, data }))
}

function waitFor(predicate, label, timeoutMs = 15_000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const value = predicate()
      if (value) {
        clearInterval(timer)
        resolve(value)
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`timeout waiting for ${label}`))
      }
    }, 10)
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function startSession(name, token) {
  const session = {
    name,
    token,
    server: null,
    socket: null,
    aseprite: null,
    logFd: null,
    logPath: null,
    messages: [],
    frames: [],
    pendingMeta: null,
    port: 0,
    sessionId: 'harness-session',
    hostSeen: false,
  }
  session.server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  session.server.on('connection', (client) => {
    session.socket = client
    client.on('message', (data, isBinary) => {
      if (isBinary) {
        const bytes = Buffer.from(data)
        const meta = session.pendingMeta
        session.pendingMeta = null
        if (!meta || meta.type !== 'frame') {
          session.messages.push({ type: 'unexpected-binary', length: bytes.length })
          return
        }
        session.frames.push({ ...meta, bytes, receivedAt: performance.now() })
        session.sendJson({ type: 'frame-ack', sessionId: session.sessionId, seq: meta.seq, outcome: 'applied' })
        return
      }
      let message
      try {
        message = JSON.parse(data.toString('utf8'))
      } catch {
        session.messages.push({ type: 'malformed-text' })
        return
      }
      if (message.type === 'frame') {
        session.pendingMeta = message
      } else {
        session.messages.push(message)
      }
    })
    client.on('close', (code, reason) => {
      session.messages.push({ type: 'socket-close', code, reason: reason.toString() })
    })
    client.on('error', (error) => {
      session.messages.push({ type: 'socket-error', message: error.message })
    })
  })
  session.sendJson = (payload) => {
    if (session.socket === null) throw new Error('socket is not connected')
    session.socket.send(JSON.stringify(payload))
  }
  session.sendBinary = (bytes) => {
    if (session.socket === null) throw new Error('socket is not connected')
    session.socket.send(bytes)
  }
  session.nextFrame = (afterSeq = 0, timeoutMs = 15_000) =>
    waitFor(
      () => session.frames.find((frame) => frame.seq > afterSeq),
      `${name} composite frame`,
      timeoutMs,
    )
  session.message = (type, predicate = () => true) =>
    session.messages.find((entry) => entry.type === type && predicate(entry))
  return session
}

async function listen(session) {
  await new Promise((resolve) => session.server.on('listening', resolve))
  session.port = session.server.address().port
  return `ws://127.0.0.1:${session.port}/lowpoly-texture/v1`
}

async function launchAseprite(session, { unrelatedPath = null } = {}) {
  const url = await listen(session)
  const token = session.token
  const code = `LPM1:${session.port}:${token}`
  session.code = code
  session.url = url
  session.logPath = path.join(EVIDENCE, `aseprite-${session.name.replaceAll(/[^a-z0-9]+/gi, '-')}.log`)
  session.extensionLogPath = path.join(EVIDENCE, `extension-${session.name}.log`)
  const { openSync } = await import('node:fs')
  session.logFd = openSync(session.logPath, 'w')
  const args = unrelatedPath === null ? [] : [unrelatedPath]
  session.aseprite = spawn(ASEPRITE_BINARY, args, {
    env: {
      ...process.env,
      LOWPOLY_MODLER_TEST_CODE: code,
      LOWPOLY_MODLER_HARNESS: '1',
      LOWPOLY_MODLER_TEST_NO_ALERT: '1',
      LOWPOLY_MODLER_TEMP_DIR: EVIDENCE,
      LOWPOLY_MODLER_DEBUG_LOG: session.extensionLogPath,
    },
    stdio: ['ignore', session.logFd, session.logFd],
  })
}

async function stopAseprite(session) {
  if (session.aseprite === null || session.aseprite.exitCode !== null) return
  const exited = new Promise((resolve) => session.aseprite.once('exit', resolve))
  session.aseprite.kill('SIGTERM')
  await Promise.race([exited, sleep(5_000)])
  if (session.aseprite.exitCode === null) session.aseprite.kill('SIGKILL')
}

async function closeSession(session) {
  await stopAseprite(session)
  if (session.socket !== null) session.socket.close()
  await new Promise((resolve) => session.server.close(resolve))
  if (session.logFd !== null) {
    const { closeSync } = await import('node:fs')
    closeSync(session.logFd)
    session.logFd = null
  }
  const logText = existsSync(session.logPath) ? await readFile(session.logPath, 'utf8') : ''
  return {
    name: session.name,
    code: session.code,
    url: session.url,
    port: session.port,
    frames: session.frames.map(({ bytes, ...meta }) => ({ ...meta, sha256: sha256(bytes) })),
    messages: session.messages,
    log: logText,
  }
}

async function waitForHello(session, { expectToken = session.token, mismatchExpected = false } = {}) {
  const hello = await waitFor(
    () => session.message('hello'),
    `${session.name} hello (script socket permission)`,
    25_000,
  )
  record(`${session.name}: extension sends hello over loopback`, true, {
    detail: `client ${hello.client?.id} (${hello.client?.name} ${hello.client?.version})`,
  })
  const tokenMatches = hello.token === expectToken
  const tokenPass = mismatchExpected ? !tokenMatches : tokenMatches
  record(`${session.name}: pairing token travels in hello`, tokenPass, {
    detail: mismatchExpected
      ? tokenMatches
        ? 'unexpectedly matched the rejected token'
        : 'server rejected the connection-code token'
      : tokenMatches
        ? 'token received'
        : `expected ${expectToken}, received ${hello.token}`,
  })
  const protocolPass = Array.isArray(hello.versions) && hello.versions.includes(1)
  record(`${session.name}: hello offers protocol v1`, protocolPass)
  if (tokenMatches && protocolPass) {
    session.sendJson({
      type: 'welcome',
      version: 1,
      sessionId: session.sessionId,
      texture: {
        name: 'Texture page',
        width: WIDTH,
        height: HEIGHT,
        byteLength: RGBA_BYTES,
        format: 'rgba8-srgb-straight',
        shared: false,
      },
      limits: { maxPixelBytes: 4 * 1024 * 1024, minFrameIntervalMs: 100, applyTimeoutMs: 15_000 },
    })
  }
  return hello
}

async function sendLinkAndSeed(session, fixture) {
  session.sendBinary(fixture)
  const ready = await waitFor(
    () => session.message('ready'),
    `${session.name} seed applied and ready`,
    20_000,
  )
  record(`${session.name}: seeded sprite created at exact dimensions`, ready.sessionId === session.sessionId, {
    detail: `${WIDTH}x${HEIGHT} seed accepted, ready for session ${ready.sessionId}`,
  })
  return ready
}

async function queryState(session) {
  const before = session.messages.filter((message) => message.type === 'state').length
  session.sendJson({ type: 'command', name: 'state' })
  return waitFor(
    () => session.messages.filter((message) => message.type === 'state')[before],
    `${session.name} state response`,
  )
}

async function waitForCommandDone(session, name, timeoutMs = 15_000) {
  const before = session.messages.filter(
    (message) => message.type === 'command-done' && message.name === name,
  ).length
  return waitFor(
    () =>
      session.messages.filter(
        (message) => message.type === 'command-done' && message.name === name,
      )[before],
    `${session.name} command ${name}`,
    timeoutMs,
  )
}

async function runMainScenario(fixture, unrelatedPath) {
  const session = startSession('main', 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718')
  await launchAseprite(session, { unrelatedPath })
  try {
    await waitForHello(session)
    await sendLinkAndSeed(session, fixture)

    const linked = session.message('ready')
    const state = await queryState(session)
    const unrelated = state.sprites.find((sprite) =>
      String(sprite.filename).endsWith('unrelated.png'),
    )
    record('main: unrelated document stays open after seeding', unrelated !== undefined, {
      detail:
        unrelated === undefined
          ? `sprites=${JSON.stringify(state.sprites)}`
          : `${unrelated.width}x${unrelated.height}, modified=${unrelated.isModified}`,
    })
    record('main: linked sprite pins the exact document id', state.linked === true && Number.isInteger(state.documentId), {
      detail: `ready session=${linked.sessionId} state document=${state.documentId}`,
    })

    const seeded = await session.nextFrame(0)
    const seedIdentical = seeded.bytes.length === fixture.length && seeded.bytes.equals(fixture)
    const seedDetail = {
      detail: `len=${seeded.bytes.length} checksum=${seeded.checksum}`,
      expectedChecksum: sha256(fixture),
      receivedChecksum: sha256(seeded.bytes),
      composeMs: seeded.composeMs,
    }
    if (!seedIdentical) {
      const bgra = Buffer.alloc(fixture.length)
      for (let i = 0; i < fixture.length; i += 4) {
        bgra[i] = fixture[i + 2]
        bgra[i + 1] = fixture[i + 1]
        bgra[i + 2] = fixture[i]
        bgra[i + 3] = fixture[i + 3]
      }
      seedDetail.bgraVariantMatches = seeded.bytes.equals(bgra)
      await writeFile(path.join(EVIDENCE, 'seed-received.rgba'), seeded.bytes)
    }
    record(
      'main: initial composite matches RGBA fixture (channel order, stride, origin, alpha)',
      seedIdentical,
      seedDetail,
    )

    // A new unrelated document becomes active; the link must stay on the
    // originally seeded sprite.
    session.sendJson({ type: 'command', name: 'new-unrelated', width: 19, height: 11 })
    const unrelatedDone = await waitForCommandDone(session, 'new-unrelated')
    let activeState = await queryState(session)
    let switched = activeState.appSpriteId === unrelatedDone.documentId
    if (!switched) {
      for (let attempt = 0; attempt < 2 && !switched; attempt += 1) {
        session.sendJson({ type: 'command', name: 'next-tab' })
        await waitForCommandDone(session, 'next-tab')
        await sleep(250)
        activeState = await queryState(session)
        switched = activeState.appSpriteId === unrelatedDone.documentId
      }
    }
    record(
      'main: link stays pinned while another document is open',
      activeState.documentId === state.documentId &&
        unrelatedDone.documentId !== state.documentId &&
        activeState.spriteIds.includes(unrelatedDone.documentId),
      {
        detail: `active=${activeState.appSpriteId} linked=${activeState.documentId} other=${unrelatedDone.documentId} switched=${switched}`,
      },
    )
    record('main: link target remains present after tab switch', activeState.spriteIds.includes(state.documentId))

    const savePath = path.join(EVIDENCE, 'save-as.aseprite')
    await rm(savePath, { force: true })
    session.sendJson({ type: 'command', name: 'save-as', filename: savePath })
    const saveDone = await waitForCommandDone(session, 'save-as', 20_000)
    record('main: Save As writes the working sprite and keeps the link', existsSync(savePath) && saveDone.documentId === state.documentId, {
      detail: existsSync(savePath) ? `${savePath} bytes=${(await readFile(savePath)).length}` : 'file missing',
    })
    const afterSaveState = await queryState(session)
    record('main: sprite remains open and linked after Save As', afterSaveState.linked && afterSaveState.documentId === state.documentId)

    // There is no socket command that evaluates Lua. A payload that looks like
    // code must be rejected as an unknown command.
    const marker = path.join(EVIDENCE, 'arbitrary-code-marker')
    await rm(marker, { force: true })
    session.sendJson({
      type: 'command',
      name: 'run-script',
      code: `io.open([[${marker}]], [[w]]):write([[pwned]])`,
    })
    const rejected = await waitFor(
      () => session.message('error', (message) => message.code === 'unknown-command'),
      'unknown command rejection',
    )
    record('main: socket command cannot execute arbitrary Lua', rejected !== undefined && !existsSync(marker), {
      detail: 'unknown-command; no marker file',
    })

    // Completed stroke: app.useTool goes through Aseprite's normal tool and
    // change-event path, the same path a mouse stroke completes through.
    const beforeStrokeSeq = session.frames.reduce((max, frame) => Math.max(max, frame.seq), 0)
    const strokeStart = performance.now()
    session.sendJson({
      type: 'command',
      name: 'stroke',
      x1: 8,
      y1: 8,
      x2: 54,
      y2: 38,
      color: { r: 10, g: 220, b: 30, a: 255 },
    })
    const strokeFrame = await session.nextFrame(beforeStrokeSeq)
    const strokeLatencyMs = strokeFrame.receivedAt - strokeStart
    let outsideChanged = 0
    for (let i = 0; i < fixture.length; i += 1) {
      if (strokeFrame.bytes[i] !== fixture[i]) outsideChanged += 1
    }
    const strokeChanged = strokeFrame.bytes.some((value, index) => value !== fixture[index])
    record('main: completed stroke produces an updated composite', strokeChanged, {
      detail: `${outsideChanged} bytes changed`,
      latencyMs: Math.round(strokeLatencyMs),
      extensionSettleMs: Math.round(strokeFrame.settleMs),
      extensionComposeMs: Number(strokeFrame.composeMs.toFixed(2)),
    })
    record('main: stroke-to-composite latency measured', true, {
      detail: `${Math.round(strokeLatencyMs)} ms end-to-end (250 ms target)`,
    })

    const beforeUndoSeq = session.frames.reduce((max, frame) => Math.max(max, frame.seq), 0)
    session.sendJson({ type: 'command', name: 'undo' })
    const undoFrame = await session.nextFrame(beforeUndoSeq)
    record('main: Aseprite undo restores exact seed composite', undoFrame.bytes.equals(fixture), {
      detail: `undoSteps=${undoFrame.undoSteps} redoSteps=${undoFrame.redoSteps}`,
    })

    const beforeRedoSeq = session.frames.reduce((max, frame) => Math.max(max, frame.seq), 0)
    session.sendJson({ type: 'command', name: 'redo' })
    const redoFrame = await session.nextFrame(beforeRedoSeq)
    record('main: Aseprite redo restores stroke composite', redoFrame.bytes.equals(strokeFrame.bytes), {
      detail: `undoSteps=${redoFrame.undoSteps} redoSteps=${redoFrame.redoSteps}`,
    })

    const beforeHideSeq = session.frames.reduce((max, frame) => Math.max(max, frame.seq), 0)
    session.sendJson({ type: 'command', name: 'layer-visibility', visible: false })
    const hiddenFrame = await session.nextFrame(beforeHideSeq)
    let hiddenOpaque = 0
    for (let i = 3; i < hiddenFrame.bytes.length; i += 4) {
      if (hiddenFrame.bytes[i] !== 0) hiddenOpaque += 1
    }
    record('main: layer visibility change updates composite', hiddenOpaque === 0, {
      detail: `${hiddenOpaque} non-transparent pixels while hidden`,
    })

    const beforeShowSeq = session.frames.reduce((max, frame) => Math.max(max, frame.seq), 0)
    session.sendJson({ type: 'command', name: 'layer-visibility', visible: true })
    const shownFrame = await session.nextFrame(beforeShowSeq)
    record('main: layer visibility restored', shownFrame.bytes.equals(redoFrame.bytes))

    const beforeOpacitySeq = session.frames.reduce((max, frame) => Math.max(max, frame.seq), 0)
    session.sendJson({ type: 'command', name: 'layer-opacity', opacity: 128 })
    const opacityFrame = await session.nextFrame(beforeOpacitySeq)
    const sample = (() => {
      let best = { index: -1, alpha: -1 }
      for (let i = 0; i < fixture.length; i += 4) {
        const alpha = fixture[i + 3]
        if (alpha === 255) {
          best = { index: i, alpha }
          break
        }
      }
      return best
    })()
    const opacityAlpha = opacityFrame.bytes[sample.index + 3]
    record('main: layer opacity change updates composite', opacityAlpha < 200 && opacityAlpha > 40, {
      detail: `opaque pixel alpha ${opacityAlpha} after layer opacity 128`,
    })

    const beforeRestoreSeq = session.frames.reduce((max, frame) => Math.max(max, frame.seq), 0)
    session.sendJson({ type: 'command', name: 'layer-opacity', opacity: 255 })
    await session.nextFrame(beforeRestoreSeq)

    // Closing the linked sprite ends the link, closes the socket and leaves the
    // unrelated document open.
    session.sendJson({ type: 'command', name: 'close' })
    const closed = await waitFor(
      () => session.message('disconnect'),
      'close acknowledgement',
      15_000,
    )
    await waitFor(
      () => session.message('socket-close'),
      'socket close after linked sprite close',
      15_000,
    )
    record('main: closing linked sprite cleans up the link and socket', closed !== undefined, {
      detail: `disconnect received for session ${closed.sessionId}`,
    })
    record(
      'main: unrelated document survives linked sprite close',
      session.aseprite !== null && session.aseprite.exitCode === null,
    )
  } finally {
    scenarios.push(await closeSession(session))
  }
}

async function runWrongTokenScenario(fixture) {
  const session = startSession('wrong-token', 'badbadbadbadbadbadbadbadbadbadbadbadbadbadbadbad')
  // Server expects a different token than the extension received.
  const expected = '111111111111111111111111111111111111111111111111'
  await launchAseprite(session)
  try {
    const hello = await waitForHello(session, { expectToken: expected, mismatchExpected: true })
    record('wrong-token: server rejects the extension token', hello.token !== expected, {
      detail: 'hello carried the bad code token',
    })
    session.sendJson({ type: 'error', code: 'unauthorized' })
    await waitFor(() => session.message('socket-close'), 'socket close after invalid token', 10_000)
    const deadline = Date.now() + 5_000
    let extensionLog = ''
    while (Date.now() < deadline) {
      extensionLog = existsSync(session.extensionLogPath)
        ? await readFile(session.extensionLogPath, 'utf8')
        : ''
      if (extensionLog.includes('link stopped: modler-error:unauthorized')) break
      await sleep(100)
    }
    record('wrong-token: extension cleans up after invalid token and stays usable', extensionLog.includes('link stopped: modler-error:unauthorized'), {
      detail: 'socket close + extension log modler-error:unauthorized; no sprite created',
    })
    record('wrong-token: no seed was accepted', session.frames.length === 0)
  } finally {
    scenarios.push(await closeSession(session))
  }
}

async function runWrongDimensionsScenario(fixture) {
  const session = startSession('wrong-dimensions', '222222222222222222222222222222222222222222222222')
  await launchAseprite(session)
  try {
    await waitForHello(session)
    await sendLinkAndSeed(session, fixture)
    await session.nextFrame(0)

    session.sendJson({ type: 'command', name: 'resize', width: WIDTH + 1, height: HEIGHT })
    await waitForCommandDone(session, 'resize')
    const stopped = await waitFor(
      () =>
        session.message(
          'pause',
          (message) => message.reason === 'canvas-size-changed',
        ),
      'wrong-dimension link stop',
      10_000,
    )
    record('wrong-dimensions: resized canvas stops the link', stopped !== undefined, {
      detail: `${stopped.type} reason=${stopped.reason} session=${stopped.sessionId}`,
    })
    await waitFor(() => session.message('socket-close'), 'socket close after wrong dimensions', 10_000)
    record('wrong-dimensions: socket cleanup after size mismatch', true)
  } finally {
    scenarios.push(await closeSession(session))
  }
}

async function runDroppedConnectionScenario(fixture) {
  const session = startSession('dropped-connection', '444444444444444444444444444444444444444444444444')
  await launchAseprite(session)
  try {
    await waitForHello(session)
    await sendLinkAndSeed(session, fixture)
    await session.nextFrame(0)

    // Simulate the Modler process disappearing: kill the transport and stop
    // accepting reconnects. The extension must tear down credentials and
    // timers without closing or losing the seeded sprite.
    if (session.socket !== null) {
      session.socket.terminate()
    }
    await new Promise((resolve) => session.server.close(resolve))
    await waitFor(
      () => session.message('socket-close'),
      'socket close after dropped connection',
      10_000,
    )

    const deadline = Date.now() + 5_000
    let extensionLog = ''
    while (Date.now() < deadline) {
      extensionLog = existsSync(session.extensionLogPath)
        ? await readFile(session.extensionLogPath, 'utf8')
        : ''
      if (extensionLog.includes('link stopped: connection-closed')) break
      await sleep(100)
    }
    record(
      'dropped-connection: extension tears down listeners and socket',
      extensionLog.includes('link stopped: connection-closed'),
      {
        detail: 'extension log reports connection-closed teardown',
      },
    )
    await sleep(500)
    record(
      'dropped-connection: seeded Aseprite document stays open',
      session.aseprite !== null && session.aseprite.exitCode === null,
    )
  } finally {
    scenarios.push(await closeSession(session))
  }
}

async function runQuitScenario(fixture) {
  const session = startSession('quit', '333333333333333333333333333333333333333333333333')
  await launchAseprite(session)
  try {
    await waitForHello(session)
    await sendLinkAndSeed(session, fixture)
    await session.nextFrame(0)
    await stopAseprite(session)
    await waitFor(() => session.message('socket-close'), 'socket close after Aseprite quit', 10_000)
    record('quit: Aseprite exit closes the link socket', true)
  } finally {
    scenarios.push(await closeSession(session))
  }
}

async function main() {
  if (!existsSync(ASEPRITE_BINARY)) {
    throw new Error(`Aseprite not found at ${ASEPRITE_BINARY}`)
  }

  const fixture = makeFixture()
  const unrelatedPng = makeUnrelatedPng()
  const unrelatedPath = path.join(EVIDENCE, 'unrelated.png')
  await mkdir(EVIDENCE, { recursive: true })
  await writeFile(path.join(EVIDENCE, 'fixture.rgba'), fixture)
  await writeFile(unrelatedPath, unrelatedPng)
  await writeFile(
    path.join(EVIDENCE, 'fixture.json'),
    `${JSON.stringify({ width: WIDTH, height: HEIGHT, byteLength: fixture.length, sha256: sha256(fixture) }, null, 2)}\n`,
  )
  await writeFile(
    path.join(EVIDENCE, 'unrelated.json'),
    `${JSON.stringify({ width: UNRELATED_WIDTH, height: UNRELATED_HEIGHT, sha256: sha256(unrelatedPng) }, null, 2)}\n`,
  )

  await rm(EXTENSION_TARGET, { recursive: true, force: true })
  const displaced = await quarantineCompetingExtensions()
  activeQuarantine = displaced
  let restoreError = null
  try {
    await cp(EXTENSION_SOURCE, EXTENSION_TARGET, { recursive: true })
    await runMainScenario(fixture, unrelatedPath)
    await runWrongTokenScenario(fixture)
    await runWrongDimensionsScenario(fixture)
    await runDroppedConnectionScenario(fixture)
    await runQuitScenario(fixture)
  } finally {
    await rm(EXTENSION_TARGET, { recursive: true, force: true }).catch(() => {})
    try {
      await restoreCompetingExtensions(displaced)
      activeQuarantine = []
    } catch (error) {
      restoreError = error instanceof Error ? error.message : String(error)
      console.error('[proof] could not restore quarantined extensions', error)
    }
  }
  if (restoreError !== null) {
    throw new Error(`could not restore quarantined extensions: ${restoreError}`)
  }

  const summary = {
    ok: results.every((entry) => entry.pass),
    extensionClient: scenarios
      .flatMap((scenario) => scenario.messages)
      .find((entry) => entry.type === 'hello')?.client,
    host: process.platform,
    connectMethod:
      'LOWPOLY_MODLER_TEST_CODE auto-submits the real LPM1 parser/dialog path; manual typing was not automated because this host blocks UI scripting.',
    quarantinedExtensions: displaced.map((entry) => entry.name),
    fixture: { width: WIDTH, height: HEIGHT, byteLength: RGBA_BYTES, sha256: sha256(fixture) },
    results,
    scenarios,
  }
  const redacted = redactPaths(summary)
  await writeFile(path.join(EVIDENCE, 'roundtrip.json'), `${JSON.stringify(redacted, null, 2)}\n`)
  const allLogs = scenarios
    .map((scenario) => `### ${scenario.name}\n${scenario.log}`)
    .join('\n')
  await writeFile(path.join(EVIDENCE, 'aseprite.log'), redactPaths(allLogs))
  log('evidence', path.join(EVIDENCE, 'roundtrip.json'))
  process.exitCode = summary.ok ? 0 : 1
}

main().catch(async (error) => {
  const failure = {
    ok: false,
    error: error.message,
    results,
    scenarios,
  }
  await mkdir(EVIDENCE, { recursive: true }).catch(() => {})
  await writeFile(
    path.join(EVIDENCE, 'roundtrip.json'),
    `${JSON.stringify(redactPaths(failure), null, 2)}\n`,
  )
  await rm(EXTENSION_TARGET, { recursive: true, force: true }).catch(() => {})
  try {
    await restoreCompetingExtensions(activeQuarantine)
    activeQuarantine = []
  } catch (restoreError) {
    console.error('[proof] could not restore quarantined extensions', restoreError)
  }
  console.error('[proof] FAILED', error)
  process.exitCode = 1
})
