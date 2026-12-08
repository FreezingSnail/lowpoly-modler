/**
 * Focused browser probe for the sprite-sheet export dialog.
 *
 * Uses the repository's installed Vite and local Chrome (no extra packages):
 * - starts the development Vite server so React runs its StrictMode effect
 *   replay and the real dialog component is used;
 * - launches headless Chrome with a DevTools endpoint at 1024 × 768;
 * - waits for the harness page to report pass/fail;
 * - writes evidence under `evidence/lowpoly-modler-cv6.4/`.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-cv6.4')
const HARNESS = '/test/desktop/dom/turntable-dialog.html'
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PROFILE_DIR = path.join(EVIDENCE, 'chrome-profile')

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.waiters = new Map()
    this.handlers = new Map()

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
        return
      }

      const waiters = this.waiters.get(message.method)
      if (waiters !== undefined && waiters.length > 0) {
        waiters.shift()(message.params)
      }
      for (const handler of this.handlers.get(message.method) ?? []) {
        handler(message.params)
      }
    })

    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error(`${waiter.method}: DevTools socket closed`))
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

  waitFor(method, timeout = 20000) {
    return new Promise((resolve, reject) => {
      const list = this.waiters.get(method) ?? []
      const timer = setTimeout(() => {
        const index = list.indexOf(onEvent)
        if (index !== -1) list.splice(index, 1)
        reject(new Error(`Timed out waiting for DevTools event ${method}`))
      }, timeout)
      const onEvent = (params) => {
        clearTimeout(timer)
        resolve(params)
      }
      list.push(onEvent)
      this.waiters.set(method, list)
    })
  }

  on(method, handler) {
    const handlers = this.handlers.get(method) ?? []
    handlers.push(handler)
    this.handlers.set(method, handlers)
  }

  close() {
    this.socket.close()
  }
}

async function openSocket(url) {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  return new Cdp(socket)
}

async function waitForDevToolsPort(timeout = 20000) {
  const file = path.join(PROFILE_DIR, 'DevToolsActivePort')
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (existsSync(file)) {
      const [line] = readFileSync(file, 'utf8').split('\n')
      const port = Number(line)
      if (Number.isInteger(port) && port > 0) {
        return port
      }
    }
    await sleep(50)
  }
  throw new Error('Chrome did not create a DevToolsActivePort file')
}

async function main() {
  if (!existsSync(CHROME)) {
    throw new Error(
      `Chrome not found at ${CHROME}. Set CHROME_PATH to an installed Chrome.`,
    )
  }

  mkdirSync(EVIDENCE, { recursive: true })
  rmSync(PROFILE_DIR, { recursive: true, force: true })

  let server
  let chrome
  let cdp
  const exceptions = []

  try {
    server = await createServer({
      configFile: path.join(ROOT, 'vite.config.ts'),
      root: ROOT,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    })
    await server.listen()
    const address = server.httpServer?.address()
    if (address === null || address === undefined || typeof address === 'string') {
      throw new Error('Vite did not expose a TCP address')
    }
    const url = `http://127.0.0.1:${address.port}${HARNESS}`

    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        `--user-data-dir=${PROFILE_DIR}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    const chromeStderr = []
    chrome.stderr?.on('data', (chunk) => {
      chromeStderr.push(String(chunk))
    })
    const exited = new Promise((resolve) => {
      chrome.once('exit', (code, signal) => resolve({ code, signal }))
    })

    const port = await waitForDevToolsPort()
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const page = targets.find((target) => target.type === 'page')
    if (page === undefined) {
      throw new Error('Chrome exposed no page target')
    }

    cdp = await openSocket(page.webSocketDebuggerUrl)
    cdp.on('Runtime.exceptionThrown', (event) => {
      exceptions.push(
        event.exceptionDetails?.exception?.description ??
          event.exceptionDetails?.text ??
          'unknown page exception',
      )
    })
    cdp.on('Log.entryAdded', (event) => {
      if (event.entry?.level === 'error') {
        exceptions.push(event.entry.text)
      }
    })
    await cdp.send('Runtime.enable')
    await cdp.send('Log.enable')
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1024,
      height: 768,
      deviceScaleFactor: 1,
      mobile: false,
    })

    const loaded = cdp.waitFor('Page.loadEventFired')
    await cdp.send('Page.navigate', { url })
    await loaded

    const deadline = Date.now() + 30000
    let result = null
    while (Date.now() < deadline) {
      const evaluated = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const result = document.getElementById('result');
          return result === null
            ? { status: 'pending', text: document.body.innerText.slice(0, 1200) }
            : { status: result.dataset.status ?? 'pending', text: result.textContent ?? '' };
        })()`,
        returnByValue: true,
      })
      result = evaluated.result?.value ?? null
      if (result?.status === 'pass' || result?.status === 'fail') {
        break
      }
      await sleep(100)
    }

    const evidence = {
      url,
      chrome: CHROME,
      status: result?.status ?? 'timeout',
      result: result?.text ?? null,
      exceptions,
      chromeStderr: chromeStderr.join('').slice(-4000),
    }
    writeFileSync(
      path.join(EVIDENCE, 'dom-dialog.json'),
      `${JSON.stringify(evidence, null, 2)}\n`,
    )

    if (result?.status !== 'pass') {
      const exit = await Promise.race([exited, sleep(2000).then(() => null)])
      throw new Error(
        [
          `Turntable dialog DOM harness did not pass (status: ${result?.status ?? 'timeout'}).`,
          result?.text ?? 'No harness result was written.',
          exceptions.length > 0 ? `Page exceptions:\n${exceptions.join('\n')}` : '',
          exit !== null ? `Chrome exited early: ${JSON.stringify(exit)}` : '',
          chromeStderr.join('').slice(-2000),
        ]
          .filter((line) => line.length > 0)
          .join('\n'),
      )
    }

    const parsed = JSON.parse(result.text)
    console.log('Turntable dialog DOM harness passed.')
    console.log(`Evidence: ${path.join(EVIDENCE, 'dom-dialog.json')}`)
    console.log(JSON.stringify(parsed, null, 2))
  } finally {
    try {
      cdp?.close()
    } catch {
      // The browser may already be gone.
    }
    if (chrome !== undefined && chrome.exitCode === null) {
      chrome.kill('SIGTERM')
      await Promise.race([
        new Promise((resolve) => chrome.once('exit', resolve)),
        sleep(3000),
      ])
      if (chrome.exitCode === null) {
        chrome.kill('SIGKILL')
      }
    }
    if (server !== undefined) {
      await server.close()
    }
    rmSync(PROFILE_DIR, { recursive: true, force: true })
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
