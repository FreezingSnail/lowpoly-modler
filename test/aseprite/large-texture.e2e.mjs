#!/usr/bin/env node
/**
 * Real-app Aseprite 1024x1024 large-texture proof for lowpoly-modler-d1c.
 *
 * Exercises the real installed Aseprite build and the development extension
 * at the protocol's exact 4 MiB pixel cap (1024 x 1024 RGBA = 4,194,304 bytes):
 * asymmetric transparent seed/composite, completed pencil stroke latency and
 * changed bytes, undo/redo, layer visibility/opacity, Save As, unknown-command
 * rejection and close cleanup. Competing Lowpoly extensions are quarantined
 * for the run and restored afterwards; no user documents are opened.
 *
 * Run on a desktop session with Aseprite 1.3.6-arm64 installed:
 *
 *   node test/aseprite/large-texture.e2e.mjs
 *
 * Evidence is written under evidence/lowpoly-modler-d1c/.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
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

const WIDTH = 1024
const HEIGHT = 1024
const RGBA_BYTES = WIDTH * HEIGHT * 4
const MAX_PIXEL_BYTES = 4 * 1024 * 1024
const LATENCY_TARGET_MS = 250
const STROKE_TIMEOUT_MS = 120_000
const FRAME_TIMEOUT_MS = 120_000

const results = []
const scenarios = []
let activeQuarantine = []

function log(...args) {
  console.log('[large]', ...args)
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
    return value
      .split(ROOT)
      .join('$CODE')
      .split(homedir())
      .join('$HOME')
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
  // Asymmetric corner markers pin channel order, row origin and flips.
  put(0, 0, 255, 0, 0, 255) // red top-left
  put(WIDTH - 1, 0, 0, 255, 0, 255) // green top-right
  put(0, HEIGHT - 1, 0, 0, 255, 255) // blue bottom-left
  put(WIDTH - 1, HEIGHT - 1, 255, 255, 0, 255) // yellow bottom-right
  // Mid-edge markers: partial alpha, straight-alpha edge bytes and hidden RGB.
  put(512, 0, 255, 128, 64, 200)
  put(0, 512, 64, 200, 255, 128)
  put(WIDTH - 1, 512, 255, 64, 200, 0)
  // Deterministic interior gradient with partial alpha and transparent pixels
  // that carry hidden RGB, so stride/alpha/straight-byte handling is pinned.
  for (let y = 8; y < HEIGHT - 8; y += 1) {
    for (let x = 8; x < WIDTH - 8; x += 1) {
      const i = (y * WIDTH + x) * 4
      bytes[i] = (x * 4) & 255
      bytes[i + 1] = (y * 5) & 255
      bytes[i + 2] = ((x + y) * 3) & 255
      bytes[i + 3] = ((x * 7 + y * 13) % 5) * 64
    }
  }
  // A fully transparent block with hidden RGB proves transparent bytes survive.
  for (let y = 96; y < 160; y += 1) {
    for (let x = 96; x < 160; x += 1) put(x, y, 200, 100, 50, 0)
  }
  return bytes
}

function firstMismatch(left, right) {
  if (left.length !== right.length) return -1
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return i
  }
  return -1
}

function countChanges(reference, candidate) {
  let changedBytes = 0
  let changedPixels = 0
  for (let i = 0; i < reference.length; i += 4) {
    let pixelChanged = false
    for (let channel = 0; channel < 4; channel += 1) {
      if (reference[i + channel] !== candidate[i + channel]) {
        changedBytes += 1
        pixelChanged = true
      }
    }
    if (pixelChanged) changedPixels += 1
  }
  return { changedBytes, changedPixels }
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
    extensionLogPath: null,
    messages: [],
    frames: [],
    pendingMeta: null,
    port: 0,
    sessionId: 'large-harness-session',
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
        session.sendJson({
          type: 'frame-ack',
          sessionId: session.sessionId,
          seq: meta.seq,
          outcome: 'applied',
        })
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
  session.nextFrame = (afterSeq = 0, timeoutMs = FRAME_TIMEOUT_MS) =>
    waitFor(
      () => session.frames.find((frame) => frame.seq > afterSeq),
      `${name} composite frame`,
      timeoutMs,
    )
  session.message = (type, predicate = () => true) =>
    session.messages.find((entry) => entry.type === type && predicate(entry))
  session.maxSeq = () =>
    session.frames.reduce((max, frame) => Math.max(max, frame.seq), 0)
  return session
}

async function listen(session) {
  await new Promise((resolve) => session.server.on('listening', resolve))
  session.port = session.server.address().port
  return `ws://127.0.0.1:${session.port}/lowpoly-texture/v1`
}

async function launchAseprite(session) {
  const url = await listen(session)
  const code = `LPM1:${session.port}:${session.token}`
  session.code = code
  session.url = url
  session.logPath = path.join(EVIDENCE, `aseprite-${session.name}.log`)
  session.extensionLogPath = path.join(
    EVIDENCE,
    `extension-${session.name}.log`,
  )
  const { openSync } = await import('node:fs')
  session.logFd = openSync(session.logPath, 'w')
  session.aseprite = spawn(ASEPRITE_BINARY, [], {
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
  const extensionLog = existsSync(session.extensionLogPath)
    ? await readFile(session.extensionLogPath, 'utf8')
    : ''
  return {
    name: session.name,
    code: session.code,
    url: session.url,
    port: session.port,
    processExitCode: session.aseprite?.exitCode ?? null,
    processSignal: session.aseprite?.signalCode ?? null,
    frames: session.frames.map(({ bytes, ...meta }) => ({
      ...meta,
      sha256: sha256(bytes),
    })),
    messages: session.messages,
    log: logText,
    extensionLog,
  }
}

async function waitForHello(session) {
  const hello = await waitFor(
    () => session.message('hello'),
    `${session.name} hello (script socket permission)`,
    25_000,
  )
  record('large: extension sends hello over loopback', true, {
    detail: `client ${hello.client?.id} (${hello.client?.name} ${hello.client?.version})`,
  })
  record('large: pairing token travels in hello', hello.token === session.token)
  record(
    'large: hello offers protocol v1',
    Array.isArray(hello.versions) && hello.versions.includes(1),
  )
  session.sendJson({
    type: 'welcome',
    version: 1,
    sessionId: session.sessionId,
    texture: {
      name: 'Large texture page',
      width: WIDTH,
      height: HEIGHT,
      byteLength: RGBA_BYTES,
      format: 'rgba8-srgb-straight',
      shared: false,
    },
    limits: {
      maxPixelBytes: MAX_PIXEL_BYTES,
      minFrameIntervalMs: 100,
      applyTimeoutMs: 15_000,
    },
  })
  return hello
}

async function queryState(session) {
  const before = session.messages.filter((message) => message.type === 'state').length
  session.sendJson({ type: 'command', name: 'state' })
  return waitFor(
    () => session.messages.filter((message) => message.type === 'state')[before],
    `${session.name} state response`,
    30_000,
  )
}

async function waitForCommandDone(session, name, timeoutMs = 60_000) {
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

async function waitForExtensionLog(session, needle, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  let text = ''
  while (Date.now() < deadline) {
    text = existsSync(session.extensionLogPath)
      ? await readFile(session.extensionLogPath, 'utf8')
      : ''
    if (text.includes(needle)) return true
    await sleep(100)
  }
  return false
}

function frameMetaDetail(frame) {
  return {
    seq: frame.seq,
    sessionId: frame.sessionId,
    width: frame.width,
    height: frame.height,
    byteLength: frame.byteLength,
    rowStride: frame.rowStride,
    reason: frame.reason,
    checksum: frame.checksum,
    composeMs: frame.composeMs,
    settleMs: frame.settleMs,
    undoSteps: frame.undoSteps ?? null,
    redoSteps: frame.redoSteps ?? null,
    sha256: sha256(frame.bytes),
  }
}

async function runLargeScenario(fixture) {
  const session = startSession('large-texture', 'd1c2a7b3e4f5061728394a5b6c7d8e9f0a1b2c3d4e5f60718')
  await launchAseprite(session)
  try {
    await waitForHello(session)

    const readyBefore = session.messages.filter((message) => message.type === 'ready').length
    session.sendBinary(fixture)
    const ready = await waitFor(
      () => session.messages.filter((message) => message.type === 'ready')[readyBefore],
      'large seed applied and ready',
      120_000,
    )
    record(
      'large: seeded 1024x1024 sprite created at exact dimensions and ready',
      ready.sessionId === session.sessionId,
      { detail: `ready session=${ready.sessionId}` },
    )

    const seeded = await session.nextFrame(0, FRAME_TIMEOUT_MS)
    const seedMismatch = firstMismatch(seeded.bytes, fixture)
    const seedIdentical = seedMismatch === -1 && seeded.bytes.length === fixture.length
    record(
      'large: initial 4 MiB composite matches RGBA fixture byte-for-byte (channels, stride, origin, alpha)',
      seedIdentical,
      {
        detail: seedIdentical
          ? `bytes=${seeded.bytes.length} sha256=${sha256(seeded.bytes)}`
          : `first mismatch at byte ${seedMismatch}; expected sha256=${sha256(fixture)} received sha256=${sha256(seeded.bytes)}`,
        ...frameMetaDetail(seeded),
      },
    )
    record(
      'large: seed frame is inside the exact 4 MiB protocol cap',
      seeded.byteLength === MAX_PIXEL_BYTES &&
        seeded.byteLength === RGBA_BYTES &&
        seeded.width === WIDTH &&
        seeded.height === HEIGHT &&
        seeded.rowStride === WIDTH * 4 &&
        seeded.bytes.length === RGBA_BYTES,
      {
        detail: `${seeded.width}x${seeded.height} RGBA=${seeded.byteLength} maxPixelBytes=${MAX_PIXEL_BYTES}`,
        maxPixelBytes: MAX_PIXEL_BYTES,
        atCap: seeded.byteLength === MAX_PIXEL_BYTES,
      },
    )

    const state = await queryState(session)
    record(
      'large: state pins the linked 1024x1024 document',
      state.linked === true &&
        Number.isInteger(state.documentId) &&
        state.width === WIDTH &&
        state.height === HEIGHT,
      {
        detail: `document=${state.documentId} ${state.width}x${state.height} linked=${state.linked}`,
      },
    )

    // Completed real pencil stroke over a long diagonal using app.useTool.
    const beforeStrokeSeq = session.maxSeq()
    const strokeStart = performance.now()
    session.sendJson({
      type: 'command',
      name: 'stroke',
      x1: 8,
      y1: 8,
      x2: WIDTH - 9,
      y2: HEIGHT - 9,
      color: { r: 10, g: 220, b: 30, a: 255 },
    })
    const strokeFrame = await session.nextFrame(beforeStrokeSeq, STROKE_TIMEOUT_MS)
    const strokeLatencyMs = strokeFrame.receivedAt - strokeStart
    const strokeChanges = countChanges(fixture, strokeFrame.bytes)
    record(
      'large: completed real stroke produces a changed composite inside the 4 MiB cap',
      strokeFrame.bytes.length === RGBA_BYTES &&
        strokeFrame.byteLength === RGBA_BYTES &&
        strokeFrame.width === WIDTH &&
        strokeFrame.height === HEIGHT &&
        strokeFrame.rowStride === WIDTH * 4 &&
        strokeChanges.changedBytes > 0,
      {
        detail: `${strokeChanges.changedBytes} bytes / ${strokeChanges.changedPixels} pixels changed; transfer=${strokeFrame.bytes.length} bytes`,
        ...frameMetaDetail(strokeFrame),
        changedBytes: strokeChanges.changedBytes,
        changedPixels: strokeChanges.changedPixels,
        frameTransferBytes: strokeFrame.bytes.length,
        latencyMs: Math.round(strokeLatencyMs),
        latencyMsPrecise: Number(strokeLatencyMs.toFixed(2)),
        latencyTargetMs: LATENCY_TARGET_MS,
        meetsLatencyTarget: strokeLatencyMs <= LATENCY_TARGET_MS,
      },
    )
    const strokeMeta = {
      latencyMs: Math.round(strokeLatencyMs),
      latencyMsPrecise: Number(strokeLatencyMs.toFixed(2)),
      latencyTargetMs: LATENCY_TARGET_MS,
      meetsLatencyTarget: strokeLatencyMs <= LATENCY_TARGET_MS,
      changedBytes: strokeChanges.changedBytes,
      changedPixels: strokeChanges.changedPixels,
      frameTransferBytes: strokeFrame.bytes.length,
      extensionComposeMs: strokeFrame.composeMs,
      extensionSettleMs: strokeFrame.settleMs,
      sha256: sha256(strokeFrame.bytes),
      seq: strokeFrame.seq,
    }

    const beforeUndoSeq = session.maxSeq()
    session.sendJson({ type: 'command', name: 'undo' })
    const undoFrame = await session.nextFrame(beforeUndoSeq, STROKE_TIMEOUT_MS)
    record(
      'large: Aseprite undo restores exact 4 MiB seed composite',
      undoFrame.bytes.length === fixture.length && undoFrame.bytes.equals(fixture),
      {
        detail: `sha256=${sha256(undoFrame.bytes)}`,
        ...frameMetaDetail(undoFrame),
      },
    )

    const beforeRedoSeq = session.maxSeq()
    session.sendJson({ type: 'command', name: 'redo' })
    const redoFrame = await session.nextFrame(beforeRedoSeq, STROKE_TIMEOUT_MS)
    record(
      'large: Aseprite redo restores exact 4 MiB stroke composite',
      redoFrame.bytes.length === strokeFrame.bytes.length &&
        redoFrame.bytes.equals(strokeFrame.bytes),
      {
        detail: `sha256=${sha256(redoFrame.bytes)}`,
        ...frameMetaDetail(redoFrame),
      },
    )

    // Light layer visibility/opacity check on the large sprite.
    const beforeHideSeq = session.maxSeq()
    session.sendJson({ type: 'command', name: 'layer-visibility', visible: false })
    const hiddenFrame = await session.nextFrame(beforeHideSeq, STROKE_TIMEOUT_MS)
    let hiddenOpaque = 0
    for (let i = 3; i < hiddenFrame.bytes.length; i += 4) {
      if (hiddenFrame.bytes[i] !== 0) hiddenOpaque += 1
    }
    record('large: layer visibility change updates 4 MiB composite', hiddenOpaque === 0, {
      detail: `${hiddenOpaque} non-transparent pixels while hidden; composeMs=${hiddenFrame.composeMs} settleMs=${hiddenFrame.settleMs}`,
    })

    const beforeShowSeq = session.maxSeq()
    session.sendJson({ type: 'command', name: 'layer-visibility', visible: true })
    const shownFrame = await session.nextFrame(beforeShowSeq, STROKE_TIMEOUT_MS)
    record(
      'large: layer visibility restored restores stroke composite',
      shownFrame.bytes.length === redoFrame.bytes.length &&
        shownFrame.bytes.equals(redoFrame.bytes),
      {
        detail: `sha256=${sha256(shownFrame.bytes)}`,
        ...frameMetaDetail(shownFrame),
      },
    )

    const beforeOpacitySeq = session.maxSeq()
    session.sendJson({ type: 'command', name: 'layer-opacity', opacity: 128 })
    const opacityFrame = await session.nextFrame(beforeOpacitySeq, STROKE_TIMEOUT_MS)
    const opacityAlpha = opacityFrame.bytes[3]
    record(
      'large: layer opacity change updates 4 MiB composite',
      opacityAlpha < 255 && opacityAlpha > 0,
      {
        detail: `top-left opaque marker alpha ${opacityAlpha} after layer opacity 128`,
        ...frameMetaDetail(opacityFrame),
      },
    )

    const beforeRestoreOpacitySeq = session.maxSeq()
    session.sendJson({ type: 'command', name: 'layer-opacity', opacity: 255 })
    const restoredOpacityFrame = await session.nextFrame(
      beforeRestoreOpacitySeq,
      STROKE_TIMEOUT_MS,
    )
    record(
      'large: layer opacity restored restores stroke composite',
      restoredOpacityFrame.bytes.length === redoFrame.bytes.length &&
        restoredOpacityFrame.bytes.equals(redoFrame.bytes),
      {
        detail: `sha256=${sha256(restoredOpacityFrame.bytes)}`,
        ...frameMetaDetail(restoredOpacityFrame),
      },
    )

    // Save As at the large size keeps the link on the same document.
    const savePath = path.join(EVIDENCE, 'save-as-large.aseprite')
    await rm(savePath, { force: true })
    session.sendJson({ type: 'command', name: 'save-as', filename: savePath })
    const saveDone = await waitForCommandDone(session, 'save-as', 120_000)
    const savedBytes = existsSync(savePath) ? await readFile(savePath) : null
    const stateAfterSave = await queryState(session)
    record(
      'large: Save As writes 1024x1024 working sprite and keeps link',
      savedBytes !== null &&
        savedBytes.length > 0 &&
        saveDone.documentId === state.documentId &&
        stateAfterSave.linked === true &&
        stateAfterSave.documentId === state.documentId,
      {
        detail:
          savedBytes === null
            ? 'saved file missing'
            : `fileBytes=${savedBytes.length} sha256=${sha256(savedBytes)} linked=${stateAfterSave.linked} document=${stateAfterSave.documentId}`,
        fileBytes: savedBytes?.length ?? 0,
        fileSha256: savedBytes === null ? null : sha256(savedBytes),
      },
    )

    // No socket command path can execute arbitrary Lua.
    const marker = path.join(EVIDENCE, 'arbitrary-code-marker-large')
    await rm(marker, { force: true })
    session.sendJson({
      type: 'command',
      name: 'run-script',
      code: `io.open([[${marker}]], [[w]]):write([[pwned]])`,
    })
    const rejected = await waitFor(
      () => session.message('error', (message) => message.code === 'unknown-command'),
      'large unknown command rejection',
      30_000,
    )
    record(
      'large: socket command cannot execute arbitrary Lua',
      rejected !== undefined && !existsSync(marker),
      { detail: 'unknown-command; no marker file' },
    )

    // Closing the linked sprite ends the link and socket while Aseprite stays open.
    session.sendJson({ type: 'command', name: 'close' })
    await waitForCommandDone(session, 'close', 60_000)
    const closed = await waitFor(
      () => session.message('disconnect'),
      'large close disconnect',
      20_000,
    )
    const socketClosed = await waitFor(
      () => session.message('socket-close'),
      'large socket close',
      20_000,
    )
    const stoppedLogged = await waitForExtensionLog(session, 'link stopped: sprite-closed')
    record(
      'large: closing linked sprite cleans up link and socket',
      closed !== undefined &&
        socketClosed !== undefined &&
        stoppedLogged &&
        session.aseprite !== null &&
        session.aseprite.exitCode === null,
      {
        detail: `disconnect session=${closed.sessionId} socketClosed=${socketClosed !== undefined} sprite-closed=${stoppedLogged}`,
      },
    )
  } finally {
    const scenario = await closeSession(session)
    scenarios.push(scenario)
    record(
      'large: Aseprite process stopped during cleanup',
      scenario.processExitCode !== null || scenario.processSignal !== null,
      {
        detail: `exitCode=${scenario.processExitCode} signal=${scenario.processSignal}`,
      },
    )
  }
}

async function main() {
  if (!existsSync(ASEPRITE_BINARY)) {
    throw new Error(`Aseprite not found at ${ASEPRITE_BINARY}`)
  }

  await mkdir(EVIDENCE, { recursive: true })
  const fixture = makeFixture()
  const fixtureSha = sha256(fixture)
  await writeFile(
    path.join(EVIDENCE, 'large-texture-fixture.json'),
    `${JSON.stringify({
      width: WIDTH,
      height: HEIGHT,
      byteLength: RGBA_BYTES,
      rowStride: WIDTH * 4,
      format: 'rgba8-srgb-straight',
      maxPixelBytes: MAX_PIXEL_BYTES,
      sha256: fixtureSha,
      features: [
        'asymmetric corner and mid-edge markers',
        'deterministic interior gradient with partial alpha and hidden RGB under transparent pixels',
        '64x64 fully transparent block with hidden RGB',
      ],
    }, null, 2)}\n`,
  )

  await rm(EXTENSION_TARGET, { recursive: true, force: true })
  const displaced = await quarantineCompetingExtensions()
  activeQuarantine = displaced
  let restoreError = null
  try {
    await cp(EXTENSION_SOURCE, EXTENSION_TARGET, { recursive: true })
    await runLargeScenario(fixture)
  } finally {
    await rm(EXTENSION_TARGET, { recursive: true, force: true }).catch(() => {})
    try {
      await restoreCompetingExtensions(displaced)
      activeQuarantine = []
    } catch (error) {
      restoreError = error instanceof Error ? error.message : String(error)
      console.error('[large] could not restore quarantined extensions', error)
    }
  }
  if (restoreError !== null) {
    throw new Error(`could not restore quarantined extensions: ${restoreError}`)
  }

  const cleanup = {
    extensionTargetRemoved: !existsSync(EXTENSION_TARGET),
    quarantinedExtensionCount: displaced.length,
    quarantinedExtensionsRestored: displaced.every(
      (entry) => existsSync(entry.from) && !existsSync(entry.to),
    ),
    asepriteExited: scenarios.every(
      (scenario) =>
        scenario.processExitCode !== null || scenario.processSignal !== null,
    ),
    socketClosed: scenarios.every((scenario) =>
      scenario.messages.some((message) => message.type === 'socket-close'),
    ),
    launchedWithUserDocuments: false,
  }
  record(
    'large: quarantine restored and development extension removed',
    cleanup.extensionTargetRemoved && cleanup.quarantinedExtensionsRestored,
    { detail: cleanup },
  )

  const strokeResult = results.find((entry) => entry.latencyMsPrecise !== undefined)
  const seedResult = results.find((entry) => entry.name.startsWith('large: initial'))
  const saveResult = results.find((entry) => entry.name.startsWith('large: Save As'))
  const summary = {
    ok: results.every((entry) => entry.pass),
    harness: 'large-texture',
    extensionClient: scenarios
      .flatMap((scenario) => scenario.messages)
      .find((entry) => entry.type === 'hello')?.client,
    host: process.platform,
    asepriteBinary: ASEPRITE_BINARY,
    asepriteVersionHint: '1.3.6-arm64 (CFBundleShortVersionString 1.3.6 installed at /Applications/Aseprite.app)',
    connectMethod:
      'LOWPOLY_MODLER_TEST_CODE auto-submits the real LPM1 parser/dialog path; manual typing was not automated because this host blocks UI scripting.',
    quarantinedExtensions: displaced.map((entry) => entry.name),
    limits: {
      maxPixelBytes: MAX_PIXEL_BYTES,
      atCap: true,
      width: WIDTH,
      height: HEIGHT,
      byteLength: RGBA_BYTES,
      rowStride: WIDTH * 4,
      format: 'rgba8-srgb-straight',
      latencyTargetMs: LATENCY_TARGET_MS,
    },
    fixture: {
      width: WIDTH,
      height: HEIGHT,
      byteLength: RGBA_BYTES,
      sha256: fixtureSha,
    },
    seed: {
      identical: seedResult?.pass ?? false,
      byteLength: RGBA_BYTES,
      sha256: seedResult?.sha256 ?? null,
      extensionComposeMs: seedResult?.composeMs ?? null,
      extensionSettleMs: seedResult?.settleMs ?? null,
      seq: seedResult?.seq ?? null,
    },
    stroke: strokeResult === undefined
      ? null
      : {
          latencyMs: strokeResult.latencyMs,
          latencyMsPrecise: strokeResult.latencyMsPrecise,
          latencyTargetMs: LATENCY_TARGET_MS,
          meetsLatencyTarget: strokeResult.meetsLatencyTarget,
          changedBytes: strokeResult.changedBytes,
          changedPixels: strokeResult.changedPixels,
          frameTransferBytes: strokeResult.frameTransferBytes,
          extensionComposeMs: strokeResult.composeMs,
          extensionSettleMs: strokeResult.settleMs,
          seq: strokeResult.seq,
          sha256: strokeResult.sha256,
        },
    saveAs: {
      fileBytes: saveResult?.fileBytes ?? 0,
      fileSha256: saveResult?.fileSha256 ?? null,
    },
    cleanup,
    results,
    scenarios: scenarios.map((scenario) => ({
      name: scenario.name,
      port: scenario.port,
      processExitCode: scenario.processExitCode,
      processSignal: scenario.processSignal,
      frames: scenario.frames,
      messages: scenario.messages,
    })),
  }
  const redacted = redactPaths(summary)
  await writeFile(
    path.join(EVIDENCE, 'large-texture.json'),
    `${JSON.stringify(redacted, null, 2)}\n`,
  )
  const logs = scenarios
    .map(
      (scenario) =>
        `### ${scenario.name}\n## Aseprite\n${scenario.log}\n## Extension\n${scenario.extensionLog}`,
    )
    .join('\n')
  await writeFile(
    path.join(EVIDENCE, 'aseprite-large-texture.log'),
    redactPaths(logs),
  )
  log('evidence', path.join(EVIDENCE, 'large-texture.json'))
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
    path.join(EVIDENCE, 'large-texture.json'),
    `${JSON.stringify(redactPaths(failure), null, 2)}\n`,
  )
  await rm(EXTENSION_TARGET, { recursive: true, force: true }).catch(() => {})
  try {
    await restoreCompetingExtensions(activeQuarantine)
    activeQuarantine = []
  } catch (restoreError) {
    console.error('[large] could not restore quarantined extensions', restoreError)
  }
  console.error('[large] FAILED', error)
  process.exitCode = 1
})
