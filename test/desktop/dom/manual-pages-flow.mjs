/**
 * Pages-equivalent smoke check for the static manual and /app/ web editor.
 *
 * Serves the production dist/ artefact under /lowpoly-modler/, loads the
 * manual home in headless Chrome, exercises navigation, direct reload and
 * client-side search, follows the "Open the web app" CTA to
 * /lowpoly-modler/app/, and runs a real Weld action so the worker and
 * Manifold WASM assets must load under the /app/ base. Fails on any 404,
 * failed request, console error or page exception.
 *
 * Run `npm run build:pages` first, then `npm run test:manual-pages`.
 */
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPagesPreviewServer } from '../../../scripts/build-manual.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const DIST = path.join(ROOT, 'dist')
const OUT = path.join(ROOT, 'evidence', 'lowpoly-modler-bvq.1')
const PROFILE = path.join(OUT, 'chrome-profile')
const CHROME =
  process.env.CHROME_PATH ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function assert(condition, message) {
  if (!condition) throw new Error(`Check failed: ${message}`)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.listeners = new Map()
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id === undefined) {
        const handlers = this.listeners.get(message.method) ?? []
        for (const handler of handlers) handler(message.params)
        return
      }
      const waiter = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (waiter === undefined) return
      if (message.error !== undefined) {
        waiter.reject(new Error(`${waiter.method}: ${message.error.message}`))
      } else {
        waiter.resolve(message.result)
      }
    })
    socket.addEventListener('close', () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error('DevTools socket closed'))
      }
    })
  }

  on(method, handler) {
    const handlers = this.listeners.get(method) ?? []
    handlers.push(handler)
    this.listeners.set(method, handlers)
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

async function waitForEndpoint(port, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json())
      const page = list.find((entry) => entry.type === 'page')
      if (page !== undefined) return page.webSocketDebuggerUrl
    } catch {}
    await sleep(100)
  }
  throw new Error('Chrome DevTools endpoint did not start')
}

async function main() {
  if (!existsSync(CHROME)) {
    throw new Error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`)
  }
  if (!existsSync(path.join(DIST, 'index.html')) || !existsSync(path.join(DIST, 'app/index.html'))) {
    throw new Error('dist/ is missing the combined Pages build; run `npm run build:pages` first.')
  }
  mkdirSync(OUT, { recursive: true })
  rmSync(PROFILE, { recursive: true, force: true })
  mkdirSync(PROFILE, { recursive: true })

  const preview = createPagesPreviewServer({ distDir: DIST })
  const { url: manualUrl, port: previewPort } = await preview.listen(0)
  const cdpsPort = await freePort()
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--enable-unsafe-swiftshader',
      '--use-angle=swiftshader',
      `--remote-debugging-port=${cdpsPort}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
      '--hide-scrollbars',
      'about:blank',
    ],
    { stdio: 'ignore' },
  )

  const report = {
    issue: 'lowpoly-modler-bvq.1',
    previewOrigin: `http://127.0.0.1:${previewPort}`,
    basePath: '/lowpoly-modler/',
    startedAt: new Date().toISOString(),
    checks: {},
    manual: {},
    app: {},
    weld: {},
    browserErrors: [],
    requests: [],
  }

  let cdp = null
  const browserErrors = []
  const evaluate = async (expression) => {
    const result = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    })
    if (result.exceptionDetails !== undefined) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          'evaluation failed',
      )
    }
    return result.result.value
  }
  const waitFor = async (expression, label, timeout = 30000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      try {
        if (await evaluate(expression)) return
      } catch {
        // Navigation may replace the execution context; retry.
      }
      await sleep(120)
    }
    throw new Error(`timeout waiting for ${label}`)
  }
  const click = (selector) =>
    evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)})
      if (node === null) return false
      node.click()
      return true
    })()`)
  const pathIs = (expected) =>
    `location.pathname === ${JSON.stringify(expected)}`

  const addBox = async () => {
    assert(await click('.add-button'), 'Add button present')
    await waitFor(`document.querySelectorAll('.add-menu button').length > 0`, 'add menu')
    const clicked = await evaluate(`(() => {
      const button = [...document.querySelectorAll('.add-menu button')]
        .find((entry) => entry.textContent?.trim() === 'Box')
      if (button === undefined) return false
      button.click()
      return true
    })()`)
    assert(clicked, 'Box menu item clicked')
  }

  try {
    const wsUrl = await waitForEndpoint(cdpsPort)
    const socket = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', reject, { once: true })
    })
    cdp = new Cdp(socket)
    cdp.on('Runtime.exceptionThrown', (params) => {
      const description =
        params.exceptionDetails?.exception?.description ??
        params.exceptionDetails?.text ??
        'unknown exception'
      browserErrors.push(`exception: ${description}`)
    })
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type !== 'error') return
      const text = params.args
        .map((arg) => arg.value ?? arg.description ?? '')
        .join(' ')
      browserErrors.push(`console.error: ${text}`)
    })
    cdp.on('Log.entryAdded', (params) => {
      if (params.entry?.level !== 'error') return
      browserErrors.push(
        `log.error: ${params.entry.text}${params.entry.url ? ` (${params.entry.url})` : ''}`,
      )
    })
    cdp.on('Network.responseReceived', (params) => {
      if (params.response.status >= 400) {
        browserErrors.push(`http ${params.response.status}: ${params.response.url}`)
      }
    })
    cdp.on('Network.loadingFailed', (params) => {
      if (params.canceled) return
      browserErrors.push(`request failed: ${params.errorText}`)
    })

    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Network.enable')
    await cdp.send('Log.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await cdp.send('Page.navigate', { url: manualUrl })
    await waitFor(
      `document.querySelector('[data-manual-app-cta]') !== null && document.readyState === 'complete'`,
      'manual home page',
    )

    const homeState = await evaluate(`(() => {
      const cta = document.querySelector('[data-manual-app-cta]')
      const search = document.getElementById('manual-search-input')
      const sidebar = document.getElementById('manual-sidebar')
      const headings = [...document.querySelectorAll('main h1')].map((node) => node.textContent?.trim() ?? '')
      return {
        title: document.title,
        h1: headings[0] ?? '',
        h1Count: headings.length,
        ctaHref: cta?.getAttribute('href') ?? '',
        ctaResolved: cta?.href ?? '',
        searchPresent: search !== null,
        sidebarLinks: sidebar?.querySelectorAll('a').length ?? 0,
        sectionCards: document.querySelectorAll('.section-card').length,
        pagerLinks: document.querySelectorAll('#manual-pager a').length,
        footerPresent: document.getElementById('manual-footer') !== null,
        stylesheet: getComputedStyle(document.body).fontFamily,
      }
    })()`)
    report.manual.home = homeState
    report.checks.homeDesign =
      homeState.title.includes('Lowpoly Modler') &&
      homeState.h1.length > 0 &&
      homeState.h1Count === 1
    report.checks.homeCtaRelative =
      homeState.ctaHref === 'app/' &&
      homeState.ctaResolved === `http://127.0.0.1:${previewPort}/lowpoly-modler/app/`
    report.checks.homeNavigation =
      homeState.searchPresent &&
      homeState.sidebarLinks >= 11 &&
      homeState.sectionCards === 10 &&
      homeState.pagerLinks >= 1 &&
      homeState.footerPresent

    // Keyboard search: focus the real input, type with Input.insertText, then Escape.
    await evaluate(`document.getElementById('manual-search-input')?.focus()`)
    await cdp.send('Input.insertText', { text: 'relief' })
    await waitFor(
      `(() => {
        const results = document.getElementById('manual-search-results')
        return results !== null && !results.hidden && results.querySelectorAll('a').length > 0
      })()`,
      'search results',
    )
    const searchState = await evaluate(`(() => {
      const results = document.getElementById('manual-search-results')
      const links = [...results.querySelectorAll('a')]
      return {
        inputValue: document.getElementById('manual-search-input')?.value ?? '',
        count: links.length,
        titles: links.map((link) => link.querySelector('.result-title')?.textContent?.trim() ?? ''),
        hrefs: links.map((link) => link.getAttribute('href') ?? ''),
      }
    })()`)
    report.manual.search = searchState
    report.checks.homeSearch =
      searchState.inputValue === 'relief' &&
      searchState.count > 0 &&
      searchState.hrefs.some((href) => href.includes('normal-relief/')) &&
      searchState.titles.every((title) => title.length > 0)
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    })
    await waitFor(
      `(() => {
        const input = document.getElementById('manual-search-input')
        const results = document.getElementById('manual-search-results')
        return input?.value === '' && results?.hidden === true
      })()`,
      'search cleared with Escape',
    )

    // Follow sidebar navigation, then reload the direct URL (no SPA routing).
    assert(
      await click('#manual-sidebar a[href$="getting-started/"]'),
      'Getting started nav link clicked',
    )
    await waitFor(
      `${pathIs('/lowpoly-modler/getting-started/')} && document.querySelector('main h1')?.textContent?.trim() === 'Getting started'`,
      'getting started page',
    )
    await cdp.send('Page.reload', { ignoreCache: true })
    await waitFor(
      `${pathIs('/lowpoly-modler/getting-started/')} && document.querySelector('main h1')?.textContent?.trim() === 'Getting started' && document.querySelector('.manual-breadcrumb') !== null`,
      'getting started reload',
    )
    const sectionState = await evaluate(`(() => ({
      title: document.title,
      h1: document.querySelector('main h1')?.textContent?.trim() ?? '',
      breadcrumb: document.getElementById('manual-breadcrumb')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
      stylesheetHref: document.querySelector('link[rel="stylesheet"]')?.getAttribute('href') ?? '',
      appLink: document.querySelector('.manual-header__cta')?.getAttribute('href') ?? '',
      prevLink: document.querySelector('#manual-pager a[rel="prev"]')?.getAttribute('href') ?? '',
      nextLink: document.querySelector('#manual-pager a[rel="next"]')?.getAttribute('href') ?? '',
    }))()`)
    report.manual.section = sectionState
    report.checks.directReload =
      sectionState.h1 === 'Getting started' &&
      sectionState.stylesheetHref === '../assets/manual.css' &&
      sectionState.appLink === '../app/' &&
      sectionState.prevLink === '../' &&
      sectionState.nextLink === '../tutorials/'

    // Back home via the brand link, then follow the primary CTA to /app/.
    assert(await click('.manual-brand'), 'brand link clicked')
    await waitFor(
      `${pathIs('/lowpoly-modler/')} && document.querySelector('[data-manual-app-cta]') !== null`,
      'home via brand',
    )
    assert(await click('[data-manual-app-cta]'), 'app CTA clicked')
    await waitFor(
      `${pathIs('/lowpoly-modler/app/')} && document.querySelector('.app') !== null && document.querySelector('[data-project-file-input]') !== null`,
      'app boots at /app/',
      45000,
    )
    const appState = await evaluate(`(() => ({
      pathname: location.pathname,
      title: document.title,
      modes: [...document.querySelectorAll('[data-mode]')].map((node) => node.getAttribute('data-mode')),
      partCount: document.querySelector('.app')?.getAttribute('data-part-count') ?? '',
      status: document.querySelector('.titlebar-status')?.textContent?.trim() ?? '',
    }))()`)
    report.app.boot = appState
    report.checks.appBoots =
      appState.pathname === '/lowpoly-modler/app/' &&
      appState.title.includes('Lowpoly Modler') &&
      appState.partCount === '0' &&
      appState.modes.includes('object') &&
      appState.modes.includes('shape') &&
      appState.modes.includes('paint') &&
      appState.modes.includes('animate')

    // Real Weld action: two primitives selected through the UI, fused by the
    // bundled module worker + Manifold WASM.
    await addBox()
    await waitFor(`document.querySelector('.app')?.getAttribute('data-part-count') === '1'`, 'first box')
    await addBox()
    await waitFor(`document.querySelector('.app')?.getAttribute('data-part-count') === '2'`, 'second box')
    const partIds = await evaluate(
      `[...document.querySelectorAll('[data-part-id]')].map((node) => node.getAttribute('data-part-id'))`,
    )
    assert(partIds.length === 2, `expected 2 parts, saw ${partIds.length}`)
    // The Add menu spaces new primitives apart; overlap the second box with
    // the first through the live editor API so the Weld union has connected
    // operands, then drive the real Weld action through the UI below.
    const overlap = await evaluate(`(() => {
      const api = window.lowpolyEditorApi
      if (api === undefined || api === null) return { ok: false, reason: 'missing API' }
      const snapshot = api.inspect()
      const first = snapshot.parts.find((part) => part.id === ${JSON.stringify(partIds[0])})
      const second = snapshot.parts.find((part) => part.id === ${JSON.stringify(partIds[1])})
      if (first === undefined || second === undefined) return { ok: false, reason: 'missing parts' }
      const result = api.execute({
        dslVersion: 1,
        baseRevision: snapshot.revision,
        commands: [
          {
            type: 'transform-part',
            partId: second.id,
            position: {
              x: first.position.x + 0.4,
              y: first.position.y,
              z: first.position.z,
            },
          },
        ],
      })
      return {
        ok: result.ok === true,
        revision: result.revision ?? null,
        issues: result.ok === false ? result.issues : [],
      }
    })()`)
    assert(overlap.ok, `overlap transform failed: ${JSON.stringify(overlap)}`)
    await sleep(150)
    assert(
      await click(`[data-part-id="${partIds[0]}"]`),
      'first part row clicked',
    )
    const metaSelected = await evaluate(`(() => {
      const row = document.querySelector('[data-part-id=${JSON.stringify(partIds[1])}]')
      if (row === null) return false
      row.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
      return true
    })()`)
    assert(metaSelected, 'second part meta-clicked')
    await waitFor(
      `document.querySelectorAll('.part-row[aria-pressed="true"]').length === 2`,
      'two parts selected',
    )
    await waitFor(
      `document.querySelector('[data-weld-parts]') !== null && document.querySelector('[data-weld-parts]').disabled === false`,
      'Weld enabled',
    )
    assert(await click('[data-weld-parts]'), 'Weld clicked')
    await waitFor(
      `document.querySelector('.app')?.getAttribute('data-part-count') === '1' || ['error', 'cancelled'].includes(document.querySelector('[data-weld-outcome]')?.getAttribute('data-weld-outcome-tone') ?? '')`,
      'Weld result',
      60000,
    )
    await sleep(200)
    const weldState = await evaluate(`(() => ({
      tone: document.querySelector('[data-weld-outcome]')?.getAttribute('data-weld-outcome-tone') ?? '',
      message: document.querySelector('[data-weld-outcome]')?.textContent?.trim() ?? '',
      partCount: document.querySelector('.app')?.getAttribute('data-part-count') ?? '',
      selectedIds: [...document.querySelectorAll('.part-row[aria-pressed="true"]')].map((row) => row.getAttribute('data-part-id')),
      footer: document.querySelector('[data-panel-footer]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
    }))()`)
    report.weld = weldState
    report.checks.weldSucceeds =
      weldState.partCount === '1' &&
      weldState.selectedIds.length === 1 &&
      /Welded 2 parts/u.test(weldState.footer) &&
      weldState.tone !== 'error' &&
      weldState.tone !== 'cancelled'
    report.manualStates = {
      homeTitle: homeState.title,
      sectionTitle: sectionState.title,
      appModes: appState.modes,
    }
    report.app.weld = weldState
    await sleep(250)
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error)
  } finally {
    try {
      cdp?.close()
    } catch {}
    chrome.kill('SIGTERM')
    await preview.close()
    await sleep(200)
    rmSync(PROFILE, { recursive: true, force: true })
  }

  report.requests = preview.requests.map((entry) => ({
    path: entry.path,
    status: entry.status,
    method: entry.method,
  }))
  report.browserErrors = browserErrors
  const appAssetRequests = preview.requests.filter(
    (entry) => entry.path.startsWith('/lowpoly-modler/app/assets/') && entry.status === 200,
  )
  report.checks.noMissingAssets =
    preview.requests.every((entry) => entry.status < 400) &&
    browserErrors.length === 0
  report.checks.weldWorkerAssetsLoaded =
    appAssetRequests.some((entry) => /\/weldKernel\.worker-.*\.js$/u.test(entry.path)) &&
    appAssetRequests.some((entry) => /\/manifold-.*\.wasm$/u.test(entry.path))
  report.checks.noConsoleErrors = browserErrors.length === 0
  report.finishedAt = new Date().toISOString()

  writeFileSync(path.join(OUT, 'pages-smoke.json'), `${JSON.stringify(report, null, 2)}\n`)
  console.log(
    JSON.stringify(
      {
        checks: report.checks,
        manual: {
          title: report.manual.home?.title,
          ctaHref: report.manual.home?.ctaHref,
          searchHits: report.manual.search?.count,
          sectionH1: report.manual.section?.h1,
        },
        app: report.app.boot,
        weld: report.weld,
        browserErrors: report.browserErrors,
        error: report.error,
        evidence: path.relative(ROOT, path.join(OUT, 'pages-smoke.json')),
      },
      null,
      2,
    ),
  )

  const failedChecks = Object.entries(report.checks).filter(([, value]) => value !== true)
  if (report.error !== undefined || failedChecks.length > 0) {
    console.error(
      `manual-pages smoke failed${report.error ? `: ${report.error}` : ''}${failedChecks.length > 0 ? `; checks: ${failedChecks.map(([name]) => name).join(', ')}` : ''}`,
    )
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
})
