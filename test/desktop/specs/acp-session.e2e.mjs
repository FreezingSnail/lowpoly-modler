/**
 * Packaged Tauri shell smoke for the local ACP session panel.
 *
 * The test-only desktop binary reads LOWPOLY_ACP_FIXTURE_EXECUTABLE and points
 * the OpenCode profile at the scripted ACP v1 fixture. The fixture mode chooses
 * the normal permission flow or the cancel flow. It is skipped unless the
 * fixture path and an evidence path are supplied, so ordinary desktop tests are
 * unchanged.
 */
import net from 'node:net'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const EVIDENCE = process.env.LOWPOLY_ACP_EVIDENCE
const FIXTURE = process.env.LOWPOLY_ACP_FIXTURE_EXECUTABLE
const MODE = process.env.LOWPOLY_ACP_FIXTURE_MODE ?? 'normal'
const SCREENSHOT_DIR = process.env.LOWPOLY_ACP_SCREENSHOTS
const ENDPOINT = process.env.MODLER_SCENE_SOCKET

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
  socket.write(encodeFrame({ type: 'hello', version: 1, clientName }))
  const attachment = await reader.next()
  return { socket, reader, attachment }
}

async function status() {
  return browser.execute(
    () =>
      document
        .querySelector('[data-agent-session-panel]')
        ?.getAttribute('data-agent-session-status') ?? null,
  )
}

async function waitStatus(expected, label) {
  await browser.waitUntil(async () => (await status()) === expected, {
    timeout: 20000,
    interval: 100,
    timeoutMsg: `agent panel did not show ${label}`,
  })
}

async function waitFor(predicate, label, timeout = 20000) {
  await browser.waitUntil(
    async () => await browser.execute(predicate),
    { timeout, interval: 100, timeoutMsg: `agent panel did not show ${label}` },
  )
}

async function click(selector) {
  await $(selector).click()
}

async function typePrompt(text) {
  await browser.execute((value) => {
    const input = document.querySelector('[data-agent-session-input]')
    if (!(input instanceof HTMLTextAreaElement)) {
      throw new Error('prompt input is missing')
    }
    input.focus()
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )?.set
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, text)
}

async function sendPrompt(text) {
  await typePrompt(text)
  await browser.waitUntil(
    async () =>
      await browser.execute(() => {
        const button = document.querySelector('[data-agent-session-send]')
        return button instanceof HTMLButtonElement && !button.disabled
      }),
    { timeout: 5000, interval: 50, timeoutMsg: 'send button did not enable' },
  )
  await click('[data-agent-session-send]')
}

async function consentToProject() {
  await waitFor(
    () =>
      document.querySelector('[data-agent-session-consent]') !== null &&
      document.querySelector('[data-agent-session-consent]')?.checked === false,
    'an unchecked project consent box',
  )
  await click('[data-agent-session-consent]')
  await waitFor(
    () => document.querySelector('[data-agent-session-consent]')?.checked === true,
    'project consent',
  )
}

async function startSession() {
  await waitFor(
    () => {
      const button = document.querySelector('[data-agent-session-start]')
      return button instanceof HTMLButtonElement && !button.disabled
    },
    'an enabled start action',
  )
  await click('[data-agent-session-start]')
  await waitStatus('ready', 'ready')
}

async function stopSession() {
  await click('[data-agent-session-stop]')
  await waitStatus('stopped', 'stopped')
}

async function verifyMcpPanel() {
  await waitFor(
    () => document.querySelector('[data-agent-access-config]') !== null,
    'the standalone MCP setup panel',
  )
  if (!ENDPOINT) {
    return { exercised: false }
  }
  const host = await connectHost('ACP smoke MCP host')
  await waitFor(
    () =>
      document.querySelectorAll('[data-agent-access-pending]').length === 1,
    'one pending MCP approval',
  )
  await click('[data-agent-access-allow]')
  await waitFor(
    () => document.querySelector('[data-agent-access-grant]') !== null,
    'a connected MCP grant',
  )
  await click('[data-agent-access-disconnect]')
  await waitFor(
    () =>
      document.querySelector('[data-agent-access-grant]') === null &&
      document
        .querySelector('.agent-access-panel')
        ?.getAttribute('data-agent-access-status') === 'disconnected',
    'MCP revoke',
  )
  host.socket.destroy()
  return { exercised: true }
}

describe('installed ACP session panel', function () {
  before(function () {
    if (!EVIDENCE || !FIXTURE) this.skip()
  })

  it(`drives the visible panel through the ${MODE} fixture`, async function () {
    const evidence = {
      mode: MODE,
      fixture: FIXTURE,
      mcp: null,
      steps: [],
    }

    try {
      await waitFor(
        () => document.querySelector('[data-agent-session-panel]') !== null,
        'the agent session panel',
        20000,
      )
    } catch (error) {
      const debug = await browser.execute(() => ({
        url: location.href,
        title: document.title,
        hasDesktopScene: document.querySelector('.agent-access-panel') !== null,
        panelSections: Array.from(document.querySelectorAll('.panel-section')).map(
          (node) => node.querySelector('h3')?.textContent ?? '',
        ),
        body: document.body.innerText.slice(0, 1200),
        html: document.documentElement.outerHTML.slice(0, 1600),
        scripts: Array.from(document.scripts).map((script) => script.src),
        root: document.querySelector('#root')?.innerHTML.slice(0, 400) ?? null,
      }))
      throw new Error(`${error.message}\n${JSON.stringify(debug)}`)
    }
    await consentToProject()
    await waitFor(
      () => {
        const button = document.querySelector('[data-agent-session-start]')
        return button instanceof HTMLButtonElement && !button.disabled
      },
      'a bound start action',
    )
    evidence.initialStatus = await status()
    expect(evidence.initialStatus).toBe('idle')
    expect(
      await browser.execute(
        () => document.querySelector('[data-agent-session-profile-path]') !== null,
      ),
    ).toBe(true)

    evidence.mcp = await verifyMcpPanel()
    evidence.steps.push('mcp-panel')

    if (MODE === 'cancel') {
      await startSession()
      evidence.steps.push('start')
      await sendPrompt('Working')
      await waitFor(
        () =>
          Array.from(
            document.querySelectorAll('[data-agent-session-message="agent"]'),
          ).some((node) => node.textContent?.includes('Working')),
        'the streamed working reply',
      )
      await click('[data-agent-session-cancel]')
      await waitStatus('ready', 'turn cancellation')
      evidence.partialAfterCancel = await browser.execute(() =>
        Array.from(
          document.querySelectorAll('[data-agent-session-message="agent"]'),
        )
          .map((node) => node.textContent?.trim() ?? '')
          .join(' '),
      )
      expect(evidence.partialAfterCancel).toContain('Working')
      evidence.steps.push('cancel-turn')
      await stopSession()
      evidence.steps.push('stop-child')
      evidence.finalStatus = await status()
      expect(evidence.finalStatus).toBe('stopped')
    } else {
      await startSession()
      evidence.steps.push('start')

      // Typing must stay in the composer; the app undo shortcut is ignored.
      await typePrompt('Hello z')
      await browser.keys(['Meta', 'z'])
      evidence.afterShortcut = await browser.execute(() => ({
        active: document.activeElement?.getAttribute('data-agent-session-input') !== null,
        draft: document.querySelector('[data-agent-session-input]')?.value ?? '',
        globalStatus: Array.from(document.querySelectorAll('.panel-status')).map(
          (node) => node.textContent?.trim() ?? '',
        ),
      }))
      expect(evidence.afterShortcut.active).toBe(true)
      expect(evidence.afterShortcut.globalStatus.join(' ')).not.toContain('Undo')
      evidence.steps.push('typing-isolated')

      await browser.waitUntil(
        async () =>
          await browser.execute(() => {
            const button = document.querySelector('[data-agent-session-send]')
            return button instanceof HTMLButtonElement && !button.disabled
          }),
        { timeout: 5000, interval: 50, timeoutMsg: 'send did not enable' },
      )
      await click('[data-agent-session-send]')
      await waitFor(
        () =>
          Array.from(
            document.querySelectorAll('[data-agent-session-message="agent"]'),
          ).some((node) => node.textContent?.includes('Hello')),
        'the streamed reply',
      )
      await waitFor(
        () => document.querySelector('[data-tool-status="inProgress"]') !== null,
        'tool progress',
      )
      evidence.permission = await browser.execute(() => {
        const card = document.querySelector('[data-agent-session-permission]')
        return {
          permissionId: card?.getAttribute('data-permission-id') ?? null,
          title: card?.textContent?.trim() ?? '',
          options: Array.from(
            document.querySelectorAll('[data-agent-session-option-id]'),
          ).map((node) => node.getAttribute('data-agent-session-option-id')),
        }
      })
      expect(evidence.permission.options).toEqual(['allow-once', 'reject-once'])
      expect(evidence.permission.title).toContain('Echo input')

      await click('[data-agent-session-option-id="reject-once"]')
      await waitFor(
        () => document.querySelector('[data-agent-session-permission]') === null,
        'permission clearing',
      )
      await waitStatus('ready', 'the rejected permission turn')
      await waitFor(
        () => document.querySelector('[data-tool-status="completed"]') !== null,
        'completed tool status',
      )
      evidence.steps.push('reject-permission')

      await stopSession()
      evidence.steps.push('stop-child')

      // A deliberate restart gets a fresh fixture child and the allow path.
      await startSession()
      await sendPrompt('Hello')
      await waitFor(
        () => document.querySelector('[data-agent-session-option-id="allow-once"]') !== null,
        'a second permission',
      )
      await click('[data-agent-session-option-id="allow-once"]')
      await waitFor(
        () =>
          Array.from(
            document.querySelectorAll('[data-agent-session-message="agent"]'),
          ).some((node) => node.textContent?.includes('Done')),
        'the allowed turn completion',
      )
      await waitStatus('ready', 'the allowed turn')
      evidence.steps.push('restart-allow')

      await browser.execute(() => {
        const open = Array.from(document.querySelectorAll('button')).find(
          (button) =>
            button.textContent?.trim() === 'Open' &&
            button instanceof HTMLElement &&
            button.offsetParent !== null &&
            !button.hasAttribute('disabled'),
        )
        open?.click()
      })
      await waitStatus('idle', 'a project replacement reset')
      evidence.replacementTranscript = await browser.execute(
        () => document.querySelectorAll('[data-agent-session-message]').length,
      )
      expect(evidence.replacementTranscript).toBe(0)
      evidence.finalStatus = await status()
      expect(evidence.finalStatus).toBe('idle')
      await waitFor(
        () => document.querySelector('[data-agent-session-start]') !== null,
        'a restart after project replacement',
      )
      evidence.steps.push('replacement')
    }

    if (SCREENSHOT_DIR) {
      await browser.saveScreenshot(path.join(SCREENSHOT_DIR, `acp-${MODE}.png`))
    }
    mkdirSync(path.dirname(EVIDENCE), { recursive: true })
    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
  })
})
