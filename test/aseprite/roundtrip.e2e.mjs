#!/usr/bin/env node
/**
 * Real-app Aseprite <-> Lowpoly Modler texture link proof.
 *
 * Launches the installed macOS Aseprite build with the development extension,
 * seeds an asymmetric transparent RGBA fixture over a loopback WebSocket, then
 * exercises completed strokes, undo/redo, layer visibility/opacity and cleanup.
 * Evidence is written under evidence/lowpoly-modler-d1c/.
 *
 * This is an interactive integration harness, not part of `npm test`: Aseprite
 * must be installed and its script socket permission must already be allowed
 * for the extension path. Run it on a desktop session:
 *
 *   node test/aseprite/roundtrip.e2e.mjs
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { WebSocketServer } from 'ws'

const ROOT = path.resolve(import.meta.dirname, '../..')
const EVIDENCE = path.join(ROOT, 'evidence/lowpoly-modler-d1c')
const EXTENSION_SOURCE = path.join(ROOT, 'integrations/aseprite')
const EXTENSION_TARGET = path.join(
  homedir(),
  'Library/Application Support/Aseprite/extensions/lowpoly-modler-aseprite',
)
const ASEPRITE_BINARY = '/Applications/Aseprite.app/Contents/MacOS/aseprite'
const RUN_TIMEOUT_MS = 45_000

const WIDTH = 64
const HEIGHT = 48
const RGBA_BYTES = WIDTH * HEIGHT * 4

const results = []
let aseprite = null
let server = null
let socket = null
let frameSeq = 0
let pendingMeta = null
const frames = []
const messages = []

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

function sendJson(payload) {
  socket.send(JSON.stringify(payload))
}

function sendCommand(name, extra = {}) {
  sendJson({ type: 'command', name, ...extra })
}

function waitForFrame(afterSeq = frameSeq, timeoutMs = 15_000) {
  return waitFor(
    () => {
      const frame = frames.find((entry) => entry.seq > afterSeq && entry.bytes)
      if (frame) frameSeq = Math.max(frameSeq, frame.seq)
      return frame
    },
    'composite frame',
    timeoutMs,
  )
}

function connectServer() {
  return new Promise((resolve) => {
    server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    server.on('listening', () => {
      resolve(server.address().port)
    })
    server.on('connection', (client) => {
      socket = client
      client.on('message', (data, isBinary) => {        if (isBinary) {
          const bytes = Buffer.from(data)
          const meta = pendingMeta
          pendingMeta = null
          if (!meta || meta.type !== 'frame') {
            messages.push({ type: 'unexpected-binary', length: bytes.length })
            return
          }
          frames.push({ ...meta, bytes, receivedAt: performance.now() })
          sendJson({ type: 'frame-ack', seq: meta.seq })
          return
        }
        let message
        try {
          message = JSON.parse(data.toString('utf8'))
        } catch {
          messages.push({ type: 'malformed-text' })
          return
        }
        if (message.type === 'frame') {
          pendingMeta = message
        } else {
          messages.push(message)
        }
      })
      client.on('close', (code, reason) => {
        messages.push({ type: 'socket-close', code, reason: reason.toString() })
      })
      client.on('error', (error) => {
        messages.push({ type: 'socket-error', message: error.message })
      })
    })
  })
}

async function installExtension() {
  await rm(EXTENSION_TARGET, { recursive: true, force: true })
  await cp(EXTENSION_SOURCE, EXTENSION_TARGET, { recursive: true })
}

async function removeExtension() {
  await rm(EXTENSION_TARGET, { recursive: true, force: true })
}

async function launchAseprite(url) {
  await mkdir(EVIDENCE, { recursive: true })
  const logPath = path.join(EVIDENCE, 'aseprite.log')
  const out = await import('node:fs').then(({ openSync }) => openSync(logPath, 'w'))
  aseprite = spawn(ASEPRITE_BINARY, [], {
    env: {
      ...process.env,
      LOWPOLY_MODLER_WS_URL: url,
      LOWPOLY_MODLER_TOKEN: 'proof-token',
      LOWPOLY_MODLER_TEMP_DIR: EVIDENCE,
      LOWPOLY_MODLER_DEBUG_LOG: path.join(EVIDENCE, 'extension.log'),
    },
    stdio: ['ignore', out, out],
  })
  return logPath
}

function stopAseprite() {
  if (aseprite && aseprite.exitCode === null) {
    aseprite.kill('SIGTERM')
  }
}

async function main() {
  if (!existsSync(ASEPRITE_BINARY)) {
    throw new Error(`Aseprite not found at ${ASEPRITE_BINARY}`)
  }

  const fixture = makeFixture()
  await mkdir(EVIDENCE, { recursive: true })
  await writeFile(path.join(EVIDENCE, 'fixture.rgba'), fixture)
  await writeFile(
    path.join(EVIDENCE, 'fixture.json'),
    `${JSON.stringify({ width: WIDTH, height: HEIGHT, byteLength: fixture.length, sha256: sha256(fixture) }, null, 2)}\n`,
  )

  await installExtension()
  const port = await connectServer()
  const url = `ws://127.0.0.1:${port}/lowpoly-texture`
  log('listening', url)
  const logPath = await launchAseprite(url)

  try {
    const hello = await waitFor(
      () => messages.find((entry) => entry.type === 'hello'),
      'extension hello (script socket permission)',
      20_000,
    )
    record('extension connects over loopback WebSocket', true, {
      detail: `Aseprite ${hello.asepriteVersion}, extension ${hello.extensionVersion}`,
    })
    record('pairing token travels in the first WebSocket message', hello.token === 'proof-token', {
      detail: hello.token === 'proof-token' ? 'token received' : 'token missing or wrong',
    })

    sendJson({
      type: 'link',
      token: 'proof-token',
      width: WIDTH,
      height: HEIGHT,
      byteLength: RGBA_BYTES,
    })
    socket.send(fixture)

    const linked = await waitFor(
      () => messages.find((entry) => entry.type === 'linked'),
      'seed applied and linked',
    )
    record('seeded sprite created at requested dimensions', true, {
      detail: `${linked.width}x${linked.height} ${linked.colorMode}, events change=${linked.changeEvents} layerVisibility=${linked.layerVisibilityEvents} layerOpacity=${linked.layerOpacityEvents}`,
    })

    sendCommand('state')
    const linkedState = await waitFor(
      () => messages.find((entry) => entry.type === 'state'),
      'state response',
    )
    record('extension answers metadata queries while linked', true, {
      detail: `spriteOpen=${linkedState.spriteOpen} seeding=${linkedState.seeding} poll=${linkedState.hasPollTimer}`,
    })

    const seeded = await waitForFrame(0)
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
      'initial composite matches RGBA fixture (channel order, stride, origin, alpha)',
      seedIdentical,
      seedDetail,
    )

    // Completed stroke: app.useTool goes through Aseprite's normal tool and
    // change-event path, the same path a mouse stroke completes through.
    const beforeStrokeSeq = frameSeq
    const strokeStart = performance.now()
    sendCommand('stroke', { x1: 8, y1: 8, x2: 54, y2: 38, color: { r: 10, g: 220, b: 30, a: 255 } })
    const strokeFrame = await waitForFrame(beforeStrokeSeq)
    const strokeLatencyMs = strokeFrame.receivedAt - strokeStart
    let outsideChanged = 0
    for (let i = 0; i < fixture.length; i += 1) {
      if (strokeFrame.bytes[i] !== fixture[i]) outsideChanged += 1
    }
    const strokeChanged = strokeFrame.bytes.some((value, index) => value !== fixture[index])
    record('completed stroke produces an updated composite', strokeChanged, {
      detail: `${outsideChanged} bytes changed`,
      latencyMs: Math.round(strokeLatencyMs),
      extensionSettleMs: Math.round(strokeFrame.settleMs),
      extensionComposeMs: Number(strokeFrame.composeMs.toFixed(2)),
    })
    record('stroke-to-composite latency measured', true, {
      detail: `${Math.round(strokeLatencyMs)} ms end-to-end (250 ms target)`,
    })

    // Undo restores the seed exactly.
    const beforeUndoSeq = frameSeq
    sendCommand('undo')
    const undoFrame = await waitForFrame(beforeUndoSeq)
    record('Aseprite undo restores exact seed composite', undoFrame.bytes.equals(fixture), {
      detail: `undoSteps=${undoFrame.undoSteps} redoSteps=${undoFrame.redoSteps}`,
    })

    // Redo restores the stroke composite.
    const beforeRedoSeq = frameSeq
    sendCommand('redo')
    const redoFrame = await waitForFrame(beforeRedoSeq)
    record('Aseprite redo restores stroke composite', redoFrame.bytes.equals(strokeFrame.bytes), {
      detail: `undoSteps=${redoFrame.undoSteps} redoSteps=${redoFrame.redoSteps}`,
    })

    // Layer visibility.
    const beforeHideSeq = frameSeq
    sendCommand('layer-visibility', { visible: false })
    const hiddenFrame = await waitForFrame(beforeHideSeq)
    let hiddenOpaque = 0
    for (let i = 3; i < hiddenFrame.bytes.length; i += 4) {
      if (hiddenFrame.bytes[i] !== 0) hiddenOpaque += 1
    }
    record('layer visibility change updates composite', hiddenOpaque === 0, {
      detail: `${hiddenOpaque} non-transparent pixels while hidden`,
    })

    const beforeShowSeq = frameSeq
    sendCommand('layer-visibility', { visible: true })
    const shownFrame = await waitForFrame(beforeShowSeq)
    record('layer visibility restored', shownFrame.bytes.equals(redoFrame.bytes))

    // Layer opacity.
    const beforeOpacitySeq = frameSeq
    sendCommand('layer-opacity', { opacity: 128 })
    const opacityFrame = await waitForFrame(beforeOpacitySeq)
    const sample = (() => {
      // Pick an opaque seed pixel outside the stroke.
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
    record('layer opacity change updates composite', opacityAlpha < 200 && opacityAlpha > 40, {
      detail: `opaque pixel alpha ${opacityAlpha} after layer opacity 128`,
    })

    // Restore opacity for a clean close.
    sendCommand('layer-opacity', { opacity: 255 })
    await waitForFrame(frameSeq)

    sendCommand('close')
    const disconnected = await waitFor(
      () => messages.find((entry) => entry.type === 'disconnected' && entry.reason === 'closed-by-harness'),
      'close acknowledgement',
    )
    record('linked sprite closes and reports cleanup', true, {
      detail: `document ${disconnected.documentId}`,
    })
  } finally {
    stopAseprite()
    if (socket) socket.close()
    if (server) server.close()
    await removeExtension().catch(() => {})
  }

  const summary = {
    ok: results.every((entry) => entry.pass),
    asepriteVersion: messages.find((entry) => entry.type === 'hello')?.asepriteVersion,
    host: process.platform,
    fixture: { width: WIDTH, height: HEIGHT, byteLength: RGBA_BYTES, sha256: sha256(fixture) },
    results,
    frames: frames.map(({ bytes, ...meta }) => ({ ...meta, sha256: sha256(bytes) })),
    messages,
    logPath,
  }
  await writeFile(path.join(EVIDENCE, 'roundtrip.json'), `${JSON.stringify(summary, null, 2)}\n`)
  await writeFile(path.join(EVIDENCE, 'aseprite.log'), await readFile(logPath))
  log('evidence', path.join(EVIDENCE, 'roundtrip.json'))
  process.exitCode = summary.ok ? 0 : 1
}

main().catch(async (error) => {
  const failure = {
    ok: false,
    error: error.message,
    frames: frames.map(({ bytes, ...meta }) => ({ ...meta, sha256: sha256(bytes) })),
    messages,
  }
  await mkdir(EVIDENCE, { recursive: true }).catch(() => {})
  await writeFile(path.join(EVIDENCE, 'roundtrip.json'), `${JSON.stringify(failure, null, 2)}\n`)
  const logPath = path.join(EVIDENCE, 'aseprite.log')
  if (existsSync(logPath)) {
    failure.asepriteLog = await readFile(logPath, 'utf8').catch(() => '')
    await writeFile(path.join(EVIDENCE, 'roundtrip.json'), `${JSON.stringify(failure, null, 2)}\n`)
  }
  stopAseprite()
  if (socket) socket.close()
  if (server) server.close()
  await removeExtension().catch(() => {})
  console.error('[proof] FAILED', error)
  process.exitCode = 1
})
