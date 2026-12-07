/**
 * Installed-app access-panel smoke.
 *
 * Runs in the packaged Tauri WKWebView and drives a real Unix-socket hello as
 * if it came from an MCP host. It is skipped unless an evidence and endpoint
 * pair are supplied, so ordinary `npm run desktop:test` is unchanged.
 */
import net from 'node:net'
import { writeFileSync } from 'node:fs'
import path from 'node:path'

const EVIDENCE = process.env.LOWPOLY_AGENT_ACCESS_EVIDENCE
const ENDPOINT = process.env.MODLER_SCENE_SOCKET
const SCREENSHOT_DIR = process.env.LOWPOLY_AGENT_ACCESS_SCREENSHOTS

function encodeFrame(value) {
  const payload = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(payload.length, 0)
  return Buffer.concat([header, payload])
}

function frameReader(socket) {
  let buffer = Buffer.alloc(0)
  let pending = null
  let closed = null

  function pump() {
    if (pending === null || buffer.length < 4) return
    const length = buffer.readUInt32BE(0)
    if (buffer.length < 4 + length) return
    const payload = buffer.subarray(4, 4 + length)
    buffer = buffer.subarray(4 + length)
    const waiter = pending
    pending = null
    waiter.resolve(JSON.parse(payload.toString('utf8')))
  }

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    pump()
  })
  socket.on('close', () => {
    closed = new Error('scene socket closed')
    if (pending !== null) {
      const waiter = pending
      pending = null
      waiter.reject(closed)
    }
  })
  socket.on('error', (error) => {
    closed = error
    if (pending !== null) {
      const waiter = pending
      pending = null
      waiter.reject(error)
    }
  })

  return {
    next(timeout = 5000) {
      if (closed !== null) return Promise.reject(closed)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = null
          reject(new Error('timed out waiting for a scene frame'))
        }, timeout)
        pending = {
          resolve: (value) => {
            clearTimeout(timer)
            resolve(value)
          },
          reject: (error) => {
            clearTimeout(timer)
            reject(error)
          },
        }
        pump()
      })
    },
  }
}

async function connectHost(clientName) {
  const socket = net.connect(ENDPOINT)
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const reader = frameReader(socket)
  socket.write(
    encodeFrame({ type: 'hello', version: 1, clientName }),
  )
  const attachment = await reader.next()
  return { socket, reader, attachment }
}

async function waitForPanel(predicate, label) {
  return browser.waitUntil(
    async () => browser.execute(predicate),
    { timeout: 15000, interval: 100, timeoutMsg: `panel did not show ${label}` },
  )
}

describe('installed project access panel', function () {
  before(function () {
    if (!EVIDENCE || !ENDPOINT) this.skip()
  })

  it('approves one host, serves repeated tools, revokes, and drops on replacement', async function () {
    try {
      await browser.waitUntil(
        async () =>
          await browser.execute(
            () =>
              document.querySelector('.agent-access-panel, .bridge-panel') !==
              null,
          ),
        {
          timeout: 20000,
          interval: 100,
          timeoutMsg: 'neither access panel mounted',
        },
      )
    } catch (error) {
      const debug = await browser.execute(() => ({
        url: location.href,
        title: document.title,
        body: document.body.innerHTML.slice(0, 800),
        tauri: typeof window.__TAURI_INTERNALS__,
        isTauri: typeof window.isTauri,
      }))
      throw new Error(`${error.message}\n${JSON.stringify(debug)}`)
    }
    const evidence = {
      endpoint: ENDPOINT,
      legacyBridgeMounted: await browser.execute(
        () => document.querySelector('.bridge-panel') !== null,
      ),
      initialStatus: await browser.execute(
        () =>
          document
            .querySelector('[data-agent-access-panel], .agent-access-panel')
            ?.getAttribute('data-agent-access-status') ?? null,
      ),
    }
    expect(evidence.legacyBridgeMounted).toBe(false)
    expect(evidence.initialStatus).toBe('disconnected')

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () => document.querySelector('[data-agent-access-config]') !== null,
        ),
      {
        timeout: 10000,
        interval: 100,
        timeoutMsg: 'packaged setup command did not reach the panel',
      },
    )
    evidence.setupConfig = await browser.execute(
      () =>
        document.querySelector('[data-agent-access-config]')?.textContent ?? '',
    )
    const setup = JSON.parse(evidence.setupConfig)
    expect(setup.mcp.servers.lowpoly_modler.type).toBe('local')
    expect(setup.mcp.servers.lowpoly_modler.codemode).toBe(false)
    expect(setup.mcp.servers.lowpoly_modler.command[0].endsWith('/modler-mcp')).toBe(
      true,
    )

    const first = await connectHost('OpenCode smoke host')
    const denied = await connectHost('Denied smoke host')
    expect(first.attachment.type).toBe('attachment')
    expect(first.attachment.state).toBe('pending')
    expect(denied.attachment.state).toBe('pending')
    evidence.attachmentId = first.attachment.attachmentId
    evidence.deniedAttachmentId = denied.attachment.attachmentId
    evidence.pendingCode = first.attachment.code

    await waitForPanel(
      () =>
        document.querySelectorAll('[data-agent-access-pending]').length === 2 &&
        document.querySelector('.agent-access-panel')?.getAttribute(
          'data-agent-access-status',
        ) === 'pending',
      'two pending approvals',
    )
    evidence.pendingView = await browser.execute(() => {
      const panel = document.querySelector('.agent-access-panel')
      return {
        status: panel?.getAttribute('data-agent-access-status') ?? null,
        requests: Array.from(
          document.querySelectorAll('[data-agent-access-pending]'),
        ).map((pending) => ({
          attachmentId: pending.getAttribute('data-attachment-id'),
          text: pending.textContent?.trim() ?? '',
          allowDisabled:
            pending
              .querySelector('[data-agent-access-allow]')
              ?.hasAttribute('disabled') ?? null,
        })),
      }
    })
    expect(evidence.pendingView.requests).toHaveLength(2)
    expect(
      evidence.pendingView.requests.map((item) => item.attachmentId),
    ).toEqual(
      expect.arrayContaining([
        evidence.attachmentId,
        evidence.deniedAttachmentId,
      ]),
    )
    expect(evidence.pendingView.requests.every((item) => item.allowDisabled === false)).toBe(
      true,
    )
    expect(evidence.pendingView.requests.map((item) => item.text).join(' ')).toContain(
      'OpenCode smoke host',
    )

    // Keyboard Deny: focus the named request's native button and press Enter.
    await browser.execute((attachmentId) => {
      const button = document.querySelector(
        `[data-agent-access-pending][data-attachment-id="${attachmentId}"] [data-agent-access-deny]`,
      )
      if (button instanceof HTMLElement) button.focus()
    }, evidence.deniedAttachmentId)
    await browser.keys('Enter')
    await waitForPanel(
      () =>
        document.querySelectorAll('[data-agent-access-pending]').length === 1,
      'one remaining request after keyboard deny',
    )
    evidence.remainingAfterDeny = await browser.execute(() =>
      Array.from(document.querySelectorAll('[data-agent-access-pending]')).map(
        (pending) => pending.getAttribute('data-attachment-id'),
      ),
    )
    expect(evidence.remainingAfterDeny).toEqual([evidence.attachmentId])
    denied.socket.destroy()

    // Keyboard Allow: the remaining request stays selected by its exact id.
    await browser.execute((attachmentId) => {
      const button = document.querySelector(
        `[data-agent-access-pending][data-attachment-id="${attachmentId}"] [data-agent-access-allow]`,
      )
      if (button instanceof HTMLElement) button.focus()
    }, evidence.attachmentId)
    await browser.keys('Enter')
    await waitForPanel(
      () =>
        document.querySelector('[data-agent-access-grant]') !== null &&
        document.querySelector('.agent-access-panel')?.getAttribute(
          'data-agent-access-status',
        ) === 'connected',
      'connected grant',
    )
    evidence.connectedView = await browser.execute(() => {
      const grant = document.querySelector('[data-agent-access-grant]')
      return {
        status: document
          .querySelector('.agent-access-panel')
          ?.getAttribute('data-agent-access-status') ?? null,
        grantId: grant?.getAttribute('data-grant-id') ?? null,
        text: grant?.textContent?.trim() ?? '',
        disconnectDisabled: document
          .querySelector('[data-agent-access-disconnect]')
          ?.hasAttribute('disabled') ?? null,
      }
    })
    expect(evidence.connectedView.text).toContain('OpenCode smoke host')

    const results = []
    for (const id of ['smoke-inspect-1', 'smoke-inspect-2']) {
      first.socket.write(encodeFrame({ type: 'request', id, action: 'inspect' }))
      const reply = await first.reader.next()
      results.push(reply)
    }
    evidence.repeatedRequests = results.map((reply) => ({
      type: reply.type,
      id: reply.id,
      hasParts: Array.isArray(reply.data?.parts),
    }))
    expect(evidence.repeatedRequests.every((reply) => reply.type === 'result')).toBe(
      true,
    )

    if (SCREENSHOT_DIR) {
      await browser.saveScreenshot(path.join(SCREENSHOT_DIR, '01-connected.png'))
    }

    await $('[data-agent-access-disconnect]').click()
    await waitForPanel(
      () =>
        document.querySelector('[data-agent-access-grant]') === null &&
        document.querySelector('.agent-access-panel')?.getAttribute(
          'data-agent-access-status',
        ) === 'disconnected',
      'disconnect',
    )
    evidence.revokedStatus = await browser.execute(
      () =>
        document
          .querySelector('.agent-access-panel')
          ?.getAttribute('data-agent-access-status') ?? null,
    )
    first.socket.destroy()

    const second = await connectHost('Replacement smoke host')
    expect(second.attachment.state).toBe('pending')
    await waitForPanel(
      () => document.querySelector('[data-agent-access-pending]') !== null,
      'second pending approval',
    )
    await $('[data-agent-access-allow]').click()
    await waitForPanel(
      () => document.querySelector('[data-agent-access-grant]') !== null,
      'second connected grant',
    )

    const opened = await browser.execute(() => {
      const buttons = Array.from(document.querySelectorAll('button'))
      const open = buttons.find(
        (button) =>
          button.textContent?.trim() === 'Open' &&
          button instanceof HTMLElement &&
          button.offsetParent !== null &&
          !button.hasAttribute('disabled'),
      )
      open?.click()
      return open !== null
    })
    expect(opened).toBe(true)
    await browser.waitUntil(
      async () =>
        (await browser.execute(
          () =>
            document
              .querySelector('.agent-access-panel')
              ?.getAttribute('data-agent-access-status') ?? null,
        )) === 'disconnected',
      {
        timeout: 15000,
        interval: 100,
        timeoutMsg: 'panel did not disconnect after project replacement',
      },
    )
    evidence.replacementStatus = await browser.execute(
      () =>
        document
          .querySelector('.agent-access-panel')
          ?.getAttribute('data-agent-access-status') ?? null,
    )
    evidence.replacementProject =
      await browser.execute(
        () => document.querySelector('[data-agent-access-project]')?.textContent?.trim() ?? '',
      )
    second.socket.destroy()

    if (SCREENSHOT_DIR) {
      await browser.saveScreenshot(path.join(SCREENSHOT_DIR, '02-disconnected.png'))
    }
    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
  })
})
