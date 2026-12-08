/**
 * Installed-app ACP smoke against real OpenCode.
 *
 * The Tauri core hosts OpenCode over ACP and passes the bundled `modler-mcp`
 * child through `session/new` with a one-use attachment ticket. One prompt must
 * inspect, resize one known part and inspect again. The spec records canonical
 * revisions and stable ids, verifies one Undo restores the scene, ends the
 * session, switches project and confirms no old grant remains.
 */
import { writeFileSync } from 'node:fs'
import path from 'node:path'

const EVIDENCE = process.env.LOWPOLY_ACP_OPENCODE_EVIDENCE
const TIMEOUT_MS = Number(process.env.LOWPOLY_ACP_OPENCODE_TIMEOUT_MS ?? 240000)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 30000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(150)
  }
  throw new Error(
    `timeout waiting for ${label}${last ? `: ${last.message}` : ''}`,
  )
}

async function inspect() {
  return browser.execute(() => window.lowpolyEditorApi.inspect())
}

async function clickButton(label) {
  const buttons = await $$('button')
  for (const button of buttons) {
    if (!(await button.isDisplayed())) continue
    if ((await button.getText()).trim() !== label) continue
    if (!(await button.isEnabled())) continue
    await button.click()
    return
  }
  throw new Error(`enabled button not found: ${label}`)
}

/**
 * The desktop sidebar now starts on Parts. Open Agent before interacting with
 * the session controls; older builds without the tab strip keep working.
 */
async function openAgentTab() {
  const tab = await $('[data-sidebar-tab="agent"]')
  if (!(await tab.isExisting())) return
  if ((await tab.getAttribute('aria-selected')) !== 'true') {
    await tab.click()
  }
  await browser.waitUntil(
    async () =>
      await browser.execute(
        () =>
          document
            .querySelector('[data-sidebar-panel="agent"]')
            ?.hasAttribute('hidden') === false,
      ),
    { timeout: 5000, interval: 50, timeoutMsg: 'the Agent tab did not open' },
  )
}

async function panel() {
  return browser.execute(() => {
    const node = document.querySelector('[data-agent-session-panel]')
    return {
      exists: node !== null,
      status: node?.getAttribute('data-agent-session-status') ?? null,
      error: document.querySelector('[data-agent-session-error]')?.textContent?.trim() ?? null,
      consent:
        document.querySelector('[data-agent-session-consent]')?.checked ?? null,
      messages: Array.from(
        document.querySelectorAll('[data-agent-session-message]'),
      ).map((item) => ({
        role: item.getAttribute('data-agent-session-message'),
        text: item.textContent?.trim() ?? '',
      })),
      tools: Array.from(document.querySelectorAll('[data-agent-session-tool]')).map(
        (item) => ({
          title: item.textContent?.trim() ?? '',
          status: item.getAttribute('data-tool-status'),
        }),
      ),
      pendingPermission:
        document.querySelector('[data-agent-session-permission]') !== null,
      grant:
        document.querySelector('[data-agent-access-grant]')?.getAttribute(
          'data-grant-id',
        ) ?? null,
    }
  })
}

async function allowAgentPermission() {
  const clicked = await browser.execute(() => {
    const cards = Array.from(
      document.querySelectorAll('[data-agent-session-permission]'),
    )
    if (cards.length === 0) return false
    const buttons = Array.from(
      document.querySelectorAll('[data-agent-session-option-id]'),
    )
    const allow = buttons.find((button) =>
      (button.getAttribute('data-agent-session-option-id') ?? '').includes(
        'allow',
      ),
    )
    if (allow instanceof HTMLElement) {
      allow.click()
      return true
    }
    return false
  })
  if (clicked) {
    await sleep(200)
  }
  return clicked
}

describe('installed ACP OpenCode scene flow', function () {
  before(function () {
    if (!EVIDENCE) this.skip()
  })

  it('consents once, inspects, edits, re-inspects, undoes and ends the session', async function () {
    const evidence = {
      openCodeVersion: (process.env.LOWPOLY_OPENCODE_VERSION ?? '').trim(),
      executable: process.env.LOWPOLY_OPENCODE_BIN ?? 'opencode',
      modelConfig: process.env.OPENCODE_CONFIG_CONTENT ?? null,
      before: null,
      prompt: null,
      permissions: 0,
      finalPanel: null,
      after: null,
      afterUndo: null,
      oneUndoRestores: null,
      stopped: null,
      projectSwitch: null,
    }
    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)

    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root',
    })
    await waitFor(
      async () => (await panel()).exists,
      { label: 'agent session panel' },
    )

    // Open the deterministic example project through the packaged app.
    await clickButton('Open')
    const before = await waitFor(
      async () => {
        const value = await inspect()
        return value.parts.length > 0 ? value : null
      },
      { label: 'example project parts' },
    )
    const part = before.parts[0]
    evidence.before = {
      revision: before.revision,
      partId: part.id,
      partName: part.name,
      scale: part.scale,
    }

    await openAgentTab()

    const consent = await browser.execute(() => {
      const box = document.querySelector('[data-agent-session-consent]')
      if (!(box instanceof HTMLInputElement)) return false
      if (!box.checked) box.click()
      return box.checked
    })
    expect(consent).toBe(true)
    await clickButton('Start session')
    await waitFor(
      async () => {
        const state = await panel()
        if (state.error !== null) {
          throw new Error(`agent start failed: ${state.error}`)
        }
        return state.status === 'ready'
      },
      { timeout: 60000, label: 'ACP session ready' },
    )

    const prompt = [
      'You are testing the Lowpoly Modler MCP scene tools from an ACP session hosted by the desktop app.',
      'Use only the MCP tools named inspect_scene and apply_edits. Do not run shell commands, do not read or write files, and do not call any other tool.',
      `First call inspect_scene. The open project revision should be ${before.revision}.`,
      `Then call apply_edits exactly once with dslVersion as the JSON number 1, baseRevision ${before.revision} as a number, label "ACP OpenCode smoke resize", and one command: {"type":"resize-part","partId":"${part.id}","axis":"y","factor":1.1}.`,
      'Then call inspect_scene once more and stop. Do not make any other edit.',
      'In your final message list the tool names and the revision values you saw.',
    ].join(' ')
    evidence.prompt = prompt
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
    }, prompt)
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const button = document.querySelector('[data-agent-session-send]')
          return button instanceof HTMLButtonElement && !button.disabled
        }),
      { timeout: 10000, interval: 100, timeoutMsg: 'send did not enable' },
    )
    await $('[data-agent-session-send]').click()

    const deadline = Date.now() + TIMEOUT_MS
    let after = null
    while (Date.now() < deadline) {
      if (await allowAgentPermission()) {
        evidence.permissions += 1
      }
      const state = await panel()
      if (state.error !== null) {
        writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
        throw new Error(`agent failed: ${state.error}`)
      }
      const current = await inspect()
      if (
        current.revision > before.revision &&
        state.status === 'ready' &&
        !state.pendingPermission
      ) {
        after = current
        break
      }
      await sleep(250)
    }
    evidence.finalPanel = await panel()
    if (after === null) {
      writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
      throw new Error('OpenCode did not complete one edit before the timeout')
    }

    evidence.after = {
      revision: after.revision,
      scale: after.parts.find((entry) => entry.id === part.id)?.scale ?? null,
      tools: evidence.finalPanel.tools,
      messages: evidence.finalPanel.messages,
    }
    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
    expect(after.revision).toBe(before.revision + 1)
    expect(after.parts.find((entry) => entry.id === part.id)?.scale.y).toBeCloseTo(
      part.scale.y * 1.1,
      6,
    )

    await clickButton('Undo')
    const afterUndo = await inspect()
    evidence.afterUndo = {
      revision: afterUndo.revision,
      scales: afterUndo.parts.map((entry) => [entry.id, entry.scale]),
    }
    const normalized = (value) =>
      value.parts.map((entry) => [
        entry.id,
        entry.scale.x,
        entry.scale.y,
        entry.scale.z,
      ])
    evidence.oneUndoRestores =
      afterUndo.revision === after.revision + 1 &&
      JSON.stringify(normalized(afterUndo)) === JSON.stringify(normalized(before))
    evidence.beforeScales = normalized(before)
    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
    expect(evidence.oneUndoRestores).toBe(true)

    await clickButton('Stop session')
    await waitFor(
      async () => {
        const state = await panel()
        return state.status === 'stopped' || state.status === 'idle'
      },
      { timeout: 30000, label: 'session stopped' },
    )
    evidence.stopped = await panel()

    // Re-open the same disposable project. This advances the project
    // generation and must leave no old scene grant or agent session.
    await clickButton('Open')
    await waitFor(
      async () => {
        const state = await panel()
        return state.status === 'idle' && state.grant === null
      },
      { timeout: 30000, label: 'project switch cleared the old agent' },
    )
    evidence.projectSwitch = await panel()
    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
    expect(evidence.projectSwitch.grant).toBeNull()
  })
})
