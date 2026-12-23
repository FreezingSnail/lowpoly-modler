import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const OUT = path.resolve(process.env.LOWPOLY_STORM_OUT ?? path.join(ROOT, 'evidence/lowpoly-modler-f9o3.5'))
const PORT = Number(process.env.LOWPOLY_STORM_PORT ?? 4217)
const DEBUG_PORT = Number(process.env.LOWPOLY_STORM_DEBUG_PORT ?? 9377)
const PROFILE = path.join(OUT, 'chromium-profile')
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
mkdirSync(OUT, { recursive: true })
mkdirSync(PROFILE, { recursive: true })

let server
let chrome
let socket
let hostAttempt = { status: 'started', command: 'npm run desktop:test:viewport-storm' }
try {
  server = await createServer({ root: ROOT, server: { host: '127.0.0.1', port: PORT, strictPort: true }, logLevel: 'error' })
  await server.listen()
  chrome = spawn(CHROME, [
    '--headless=new', '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
    `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${PROFILE}`, '--no-first-run',
    '--hide-scrollbars', '--window-size=960,720', 'about:blank',
  ], { stdio: 'ignore' })
  let launchError
  chrome.once('error', error => { launchError = error })
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  let wsUrl
  const deadline = Date.now() + 20000
  while (!wsUrl && Date.now() < deadline) {
    if (launchError) throw launchError
    try {
      const pages = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json())
      wsUrl = pages.find((page) => page.type === 'page')?.webSocketDebuggerUrl
    } catch {}
    if (!wsUrl) await sleep(100)
  }
  if (!wsUrl) throw new Error('Chromium DevTools endpoint unavailable')
  socket = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  let seq = 0
  const pending = new Map()
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    const waiter = pending.get(message.id)
    if (waiter) { pending.delete(message.id); message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result) }
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, { resolve, reject, method }); socket.send(JSON.stringify({ id, method, params }))
  })
  await send('Page.enable')
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/test/desktop/dom/viewport-storm.html` })
  let report
  const runDeadline = Date.now() + 60000
  while (!report && Date.now() < runDeadline) {
    const value = await send('Runtime.evaluate', { expression: 'window.__stormReport ?? null', returnByValue: true })
    report = value.result?.value ?? null
    if (!report) await sleep(100)
  }
  if (!report) throw new Error('Generated storm fixture run timed out')
  const output = { ...report, command: 'npm run desktop:test:viewport-storm', limits: [
    'Headless Chromium SwiftShader software renderer; not representative of discrete GPU performance.',
    'Completed renderer.render cadence is not monitor presentation cadence.',
    'No GPU timer queries are used; CPU work is measured around pose application and render submission. Instrumentation overhead is unavailable because no uninstrumented paired pass is run.',
  ] }
  writeFileSync(path.join(OUT, 'viewport-storm-host-report.json'), `${JSON.stringify(output, null, 2)}\n`)
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
  hostAttempt = { status: 'complete', command: 'npm run desktop:test:viewport-storm' }
} catch (error) {
  let fileFallback = null
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'lowpoly-storm-'))
  try {
    const bundle = path.join(temporary, 'viewport-storm.js')
    const html = path.join(temporary, 'viewport-storm.html')
    execFileSync(path.join(ROOT, 'node_modules/.bin/esbuild'), [
      path.join(ROOT, 'test/desktop/dom/viewport-storm-browser.ts'), '--bundle', '--format=iife', `--outfile=${bundle}`],
    { cwd: ROOT, stdio: 'ignore' })
    writeFileSync(html, `<!doctype html><html><body><pre>running</pre><script src="file://${bundle}"></script></body></html>`)
    const browser = spawnSync(CHROME, ['--headless=new', '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
      `--user-data-dir=${path.join(temporary, 'profile')}`, '--window-size=960,720', '--virtual-time-budget=30000', '--dump-dom', `file://${html}`],
    { encoding: 'utf8', timeout: 60000 })
    const payload = browser.stdout?.match(/<pre>([\s\S]*?)<\/pre>/)?.[1]?.trim()
    const report = payload?.startsWith('{') ? JSON.parse(payload) : null
    fileFallback = {
      method: 'esbuild IIFE + Chromium file URL --dump-dom',
      outcome: browser.status === 0 && report?.kind === 'viewport-storm-host-run' ? 'complete' : 'unavailable',
      exitCode: browser.status,
      signal: browser.signal,
      error: browser.error?.message ?? null,
      outputBytes: Buffer.byteLength(browser.stdout ?? ''),
    }
    if (fileFallback.outcome === 'complete') {
      writeFileSync(path.join(OUT, 'viewport-storm-host-report.json'), JSON.stringify({ ...report, virtualTime: true }, null, 2) + '\n')
    }
  } catch (fallbackError) {
    fileFallback = { method: 'esbuild IIFE + Chromium file URL --dump-dom', outcome: 'unavailable',
      error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError) }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
  hostAttempt = {
    status: fileFallback?.outcome ?? 'unavailable', command: 'npm run desktop:test:viewport-storm',
    error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    fileFallback,
    host: { platform: process.platform, arch: process.arch, node: process.version },
  }
  process.stderr.write(`${hostAttempt.error}\n`)
  if (hostAttempt.status !== 'complete') process.exitCode = 1
} finally {
  writeFileSync(path.join(OUT, 'viewport-storm-browser-attempt.json'), `${JSON.stringify(hostAttempt, null, 2)}\n`)
  socket?.close()
  chrome?.kill('SIGTERM')
  await server?.close()
}
