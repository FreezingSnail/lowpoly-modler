/**
 * Packaged Weld Parts check for lowpoly-modler-adg.10.
 *
 * Gated by LOWPOLY_WELD_PARTS_E2E=1 because it launches the packaged Tauri
 * app (`npm run desktop:test:build` first). Inside the packaged WKWebView —
 * under the real Tauri CSP and custom asset protocol — it builds two
 * overlapping unit boxes through the real Add menu and Transform fields,
 * checks the locked-sibling block, then clicks the real Weld button so the
 * bundled local worker + Manifold WASM run offline and fuse the pair into
 * the last-selected destination as one undoable step (12 -> 10 faces).
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-adg.10')
const RUN = process.env.LOWPOLY_WELD_PARTS_E2E === '1'
const describeOrSkip = RUN ? describe : describe.skip

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 60000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(200)
  }
  throw new Error(
    `timeout waiting for ${label}${last ? `: ${last.message}` : ''}`,
  )
}

async function appSnapshot() {
  return browser.execute(() => {
    const app = document.querySelector('.app')
    return {
      partCount: Number(app?.dataset.partCount ?? 0),
      status:
        document
          .querySelector('.panel-status:not(.panel-status--error)')
          ?.textContent?.trim() ?? '',
    }
  })
}

async function partRowState(id) {
  return browser.execute((partId) => {
    const row = document.querySelector(`[data-part-id="${partId}"]`)
    if (row === null) return null
    return {
      faces: Number(row.getAttribute('data-face-count')),
      position: row.getAttribute('data-position'),
    }
  }, id)
}

async function addBox(label) {
  await $('.add-button').click()
  await waitFor(async () => (await $$('.add-menu button')).length > 0, {
    label: `add menu (${label})`,
  })
  const items = await $$('.add-menu button')
  for (const item of items) {
    if ((await item.getText()).trim() === 'Box') {
      await item.click()
      return
    }
  }
  throw new Error(`add menu Box item not found (${label})`)
}

async function setPartPosition(id, x, y) {
  await browser.execute(
    async (partId, nextX, nextY) => {
      const sleep = (ms) =>
        new Promise((resolve) => setTimeout(resolve, ms))
      const row = document.querySelector(`[data-part-id="${partId}"]`)
      row?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await sleep(120)
      const details = document.querySelector('[data-transform-section]')
      if (details instanceof HTMLDetailsElement) details.open = true
      const setField = async (field, value) => {
        const input = document.querySelector(
          `[data-transform-field="${field}"]`,
        )
        if (!(input instanceof HTMLInputElement)) return false
        input.focus()
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        ).set
        setter.call(input, String(value))
        input.dispatchEvent(new Event('input', { bubbles: true }))
        // Let React commit the draft state before Enter reads it.
        await sleep(90)
        input.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
          }),
        )
        await sleep(60)
        return true
      }
      await setField('position-x', nextX)
      await setField('position-y', nextY)
      return true
    },
    id,
    x,
    y,
  )
  await waitFor(
    async () => {
      const row = await partRowState(id)
      return row !== null && row.position?.startsWith(`${x},${y},`) === true
    },
    { label: `part ${id} at ${x},${y}` },
  )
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

describeOrSkip('packaged Weld Parts action', () => {
  it('welds two overlapping boxes into the destination through the bundled worker', async () => {
    mkdirSync(EVIDENCE, { recursive: true })
    const report = { checks: {} }

    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root',
    })

    await addBox('first')
    await addBox('second')
    await waitFor(
      async () => (await $$('.part-row[data-part-id]')).length === 2,
      { label: 'two box rows' },
    )
    const rows = await $$('.part-row[data-part-id]')
    const firstId = await rows[0].getAttribute('data-part-id')
    const secondId = await rows[1].getAttribute('data-part-id')
    report.ids = { firstId, secondId }

    await setPartPosition(firstId, 0, 0)
    await setPartPosition(secondId, 0.5, 0.5)

    // Select both (last-selected = second box = default Weld destination).
    await browser.execute((a, b) => {
      document
        .querySelector(`[data-part-id="${a}"]`)
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      document
        .querySelector(`[data-part-id="${b}"]`)
        ?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, metaKey: true }),
        )
    }, firstId, secondId)
    await waitFor(
      async () =>
        browser.execute(
          () =>
            document.querySelectorAll('.part-row[aria-pressed="true"]')
              .length === 2,
        ),
      { label: 'both boxes selected' },
    )
    await waitFor(
      async () =>
        (await browser.execute(
          () => document.querySelector('[data-weld-destination]')?.value,
        )) === secondId,
      { label: 'weld destination defaults to last selected' },
    )

    // Locking the destination blocks Weld with the reason beside the button.
    await browser.execute((id) => {
      document
        .querySelector(`[data-part-toggle-lock="${id}"]`)
        ?.click()
    }, secondId)
    await sleep(250)
    report.locked = await browser.execute(() => {
      const button = document.querySelector('[data-weld-parts]')
      return {
        disabled: button?.disabled ?? null,
        title: button?.getAttribute('title') ?? '',
        reason:
          document.querySelector('[data-weld-block-reason]')
            ?.textContent?.trim() ?? '',
      }
    })
    await browser.execute((id) => {
      document
        .querySelector(`[data-part-toggle-lock="${id}"]`)
        ?.click()
    }, secondId)
    await sleep(250)

    await waitFor(
      async () =>
        browser.execute(
          () =>
            document.querySelector('[data-weld-parts]')?.disabled === false,
        ),
      { label: 'weld enabled after unlock' },
    )
    await $('[data-weld-parts]').click()

    await waitFor(
      async () => (await appSnapshot()).partCount === 1,
      { timeout: 180000, label: 'weld applied in packaged webview' },
    )
    await sleep(300)
    const welded = await appSnapshot()
    const destination = await partRowState(secondId)
    const selected = await browser.execute(
      () =>
        [...document.querySelectorAll('.part-row[aria-pressed="true"]')].map(
          (row) => row.getAttribute('data-part-id'),
        ),
    )
    report.welded = { status: welded.status, destination, selected }

    await clickButton('Undo')
    await waitFor(async () => (await appSnapshot()).partCount === 2, {
      label: 'undo weld restores both boxes',
    })
    await clickButton('Redo')
    await waitFor(
      async () => (await appSnapshot()).partCount === 1,
      { label: 'redo weld reapplies the fusion' },
    )
    const redone = await partRowState(secondId)

    report.checks = {
      lockedBlocked:
        report.locked.disabled === true &&
        /Locked/u.test(report.locked.title) &&
        /Locked/u.test(report.locked.reason),
      weldApplied:
        destination !== null && destination.faces === 10,
      destinationSelected:
        selected.length === 1 && selected[0] === secondId,
      statusReportsCounts: /12 → 10 faces/u.test(welded.status),
      undoRedo:
        redone !== null && redone.faces === 10,
    }
    writeFileSync(
      path.join(EVIDENCE, 'weld-parts-tauri.json'),
      JSON.stringify(report, null, 2),
    )

    expect(report.checks.lockedBlocked).toBe(true)
    expect(report.checks.weldApplied).toBe(true)
    expect(report.checks.destinationSelected).toBe(true)
    expect(report.checks.statusReportsCounts).toBe(true)
    expect(report.checks.undoRedo).toBe(true)
  })
})
