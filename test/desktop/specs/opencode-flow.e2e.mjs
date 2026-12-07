/**
 * Real OpenCode MCP smoke against an installed app bundle.
 *
 * OpenCode is spawned as a separate process with a scratch project config that
 * launches the bundled `modler-mcp` helper. The packaged WKWebView approves the
 * resulting attachment, then the spec verifies one revision-checked edit and
 * exactly one Undo step. It is skipped unless evidence, scratch and helper
 * paths are supplied, so `npm run desktop:test` stays offline.
 */
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'

const EVIDENCE = process.env.LOWPOLY_OPENCODE_EVIDENCE
const SCRATCH = process.env.LOWPOLY_OPENCODE_SCRATCH
const HELPER = process.env.LOWPOLY_OPENCODE_HELPER
const BIN = process.env.LOWPOLY_OPENCODE_BIN ?? 'opencode'
const MODEL = process.env.LOWPOLY_OPENCODE_MODEL ?? 'opencode/deepseek-v4.1-flash-free'
const TIMEOUT_MS = Number(process.env.LOWPOLY_OPENCODE_TIMEOUT_MS ?? 180000)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 20000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`)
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

function spawnOpenCode(prompt) {
  const env = { ...process.env }
  delete env.OPENCODE
  delete env.OPENCODE_SESSION_ID
  delete env.OPENCODE_TERMINAL
  const child = spawn(
    BIN,
    [
      'run',
      '--agent',
      'build',
      '--model',
      MODEL,
      '--format',
      'json',
      '--auto',
      '--title',
      'Modler MCP installed smoke',
      prompt,
    ],
    {
      cwd: SCRATCH,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const output = { stdout: '', stderr: '' }
  child.stdout.on('data', (chunk) => {
    output.stdout += chunk.toString('utf8')
  })
  child.stderr.on('data', (chunk) => {
    output.stderr += chunk.toString('utf8')
  })
  const exited = new Promise((resolve) => {
    child.on('error', (error) => resolve({ code: null, signal: null, error: error.message }))
    child.on('close', (code, signal) => resolve({ code, signal, error: null }))
  })
  return { child, output, exited }
}

function parseEvents(stdout) {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'))
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

describe('real OpenCode scene MCP flow', function () {
  before(function () {
    if (!EVIDENCE || !SCRATCH || !HELPER) this.skip()
  })

  it('approves OpenCode, applies one revision-checked edit and one Undo restores it', async function () {
    await waitFor(async () => (await $('.app')).isExisting(), { label: 'editor app root' })
    await waitFor(
      async () =>
        await browser.execute(
          () => document.querySelector('[data-agent-access-status]') !== null,
        ),
      { label: 'project access panel' },
    )

    await clickButton('Open')
    await waitFor(
      async () =>
        (await browser.execute(
          () => document.querySelector('.panel-status')?.textContent ?? '',
        )).includes('Opened'),
      { label: 'fixture open' },
    )
    const before = await inspect()
    expect(before.parts.length).toBeGreaterThan(0)
    const part = before.parts[0]
    const beforeScales = before.parts.map((entry) => [entry.id, entry.scale])

    const prompt = [
      'You are testing the Lowpoly Modler MCP scene tools in an installed desktop app.',
      'Use only the MCP tools named inspect_scene and apply_edits. Do not run shell commands, do not read or write files, and do not call any other tool.',
      'First call inspect_scene on an empty object.',
      'The first call can return approval-required while the user is approving this connection. If it does, wait 3 seconds and call inspect_scene again, up to 12 attempts, until it succeeds.',
      `After a successful inspection, call apply_edits exactly once with dslVersion set to the JSON number 1 (not the string "1"), baseRevision ${before.revision} as a number, label "OpenCode installed smoke resize", and one command: {"type":"resize-part","partId":"${part.id}","axis":"y","factor":1.25}.`,
      'Then call inspect_scene once more and stop. Do not make any other edit.',
      'In your final message, list the tool names you called and summarize the revision values.',
    ].join(' ')

    const run = spawnOpenCode(prompt)
    const evidence = {
      openCodeVersion: (process.env.LOWPOLY_OPENCODE_VERSION ?? '').trim(),
      model: MODEL,
      helper: '<installed app>/Contents/MacOS/modler-mcp',
      scratch: '<scratch project>',
      prompt,
      before: {
        revision: before.revision,
        partId: part.id,
        partName: part.name,
        scale: part.scale,
      },
      approvals: [],
      events: [],
      output: { stdout: '', stderr: '' },
      after: null,
      afterUndo: null,
      oneUndoRestores: null,
    }

    const deadline = Date.now() + TIMEOUT_MS
    let exit = null
    while (Date.now() < deadline && exit === null) {
      const pending = await browser.execute(() =>
        Array.from(document.querySelectorAll('[data-agent-access-pending]')).map(
          (item) => ({
            attachmentId: item.getAttribute('data-attachment-id'),
            text: item.textContent?.trim() ?? '',
          }),
        ),
      )
      if (pending.length > 0 && evidence.approvals.length === 0) {
        evidence.approvals.push(pending[0])
        await browser.execute((attachmentId) => {
          const button = document.querySelector(
            `[data-agent-access-pending][data-attachment-id="${attachmentId}"] [data-agent-access-allow]`,
          )
          if (button instanceof HTMLElement) button.focus()
        }, pending[0].attachmentId)
        await browser.keys('Enter')
      }
      exit = await Promise.race([run.exited, sleep(250).then(() => null)])
    }
    if (exit === null) {
      run.child.kill('SIGTERM')
      throw new Error('OpenCode did not finish before the approval/flow timeout')
    }

    evidence.exit = exit
    evidence.output.stdout = run.output.stdout
    evidence.output.stderr = run.output.stderr
    evidence.events = parseEvents(run.output.stdout)
    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
    expect(exit.code).toBe(0)
    expect(evidence.approvals).toHaveLength(1)

    const after = await inspect()
    evidence.after = {
      revision: after.revision,
      scale: after.parts.find((entry) => entry.id === part.id)?.scale ?? null,
    }
    expect(after.revision).toBe(before.revision + 1)
    expect(after.parts.find((entry) => entry.id === part.id)?.scale.y).toBeCloseTo(
      part.scale.y * 1.25,
      8,
    )

    const toolResults = evidence.events
      .filter((event) => event.type === 'tool' || event.part?.type === 'tool')
      .map((event) => event.part ?? event)
    evidence.toolNames = toolResults.map(
      (event) => event.tool ?? event.name ?? event.state?.input?.tool ?? null,
    )

    await clickButton('Undo')
    const afterUndo = await inspect()
    evidence.afterUndo = {
      revision: afterUndo.revision,
      scales: afterUndo.parts.map((entry) => [entry.id, entry.scale]),
    }
    expect(afterUndo.revision).toBe(after.revision + 1)
    expect(afterUndo.parts.map((entry) => [entry.id, entry.scale])).toEqual(beforeScales)
    evidence.oneUndoRestores = true

    const panel = await browser.execute(() => ({
      status:
        document
          .querySelector('.agent-access-panel')
          ?.getAttribute('data-agent-access-status') ?? null,
      grant:
        document
          .querySelector('[data-agent-access-grant]')
          ?.getAttribute('data-grant-id') ?? null,
    }))
    evidence.panelAfter = panel

    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
  })
})
