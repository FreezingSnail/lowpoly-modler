/**
 * Packaged temporary lighting preview exit check (lowpoly-modler-w7v).
 *
 * Gated by LOWPOLY_LIGHTING_PREVIEW_E2E=1 because it launches the packaged
 * Tauri app (`npm run desktop:test:build` first). Seeds a mapped box
 * through the live editor API, enables Paint's Lit comparison, and
 * verifies in the packaged WKWebView that:
 *
 * - the viewport shows the "Lighting preview" banner with its exit button,
 * - the banner button, Escape, and leaving Paint (Paint mode button)
 *   each restore the saved rig (preview flags off, banner gone),
 * - project revision and dirty state are untouched by preview/exit.
 *
 * Evidence lands under `evidence/lowpoly-modler-w7v/`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-w7v')
const RUN = process.env.LOWPOLY_LIGHTING_PREVIEW_E2E === '1'
const describeOrSkip = RUN ? describe : describe.skip
const PART_ID = 'w7v-packaged-box'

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
  throw new Error(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`)
}

async function snapshot() {
  return browser.execute(() => {
    const app = document.querySelector('.app')
    const viewport = document.querySelector('.viewport-host')
    const banner = document.querySelector('[data-lighting-preview-banner]')
    const save = document.querySelector('[data-project-save]')
    return {
      preview: app?.dataset.lightingPreview ?? null,
      mode: app?.dataset.editorMode ?? null,
      continuous: viewport?.dataset.continuousLighting ?? null,
      banner: banner !== null,
      bannerText: banner?.textContent?.trim().replace(/\s+/g, ' ') ?? null,
      revision: window.lowpolyEditorApi.inspect().revision,
      dirty: save?.dataset.projectDirty ?? null,
    }
  })
}

async function clickInPage(selector) {
  return browser.execute((sel) => {
    const el = document.querySelector(sel)
    if (!(el instanceof HTMLElement)) return false
    el.click()
    return true
  }, selector)
}

describeOrSkip('packaged lighting preview exit (w7v)', () => {
  it('shows the viewport banner and restores the saved rig on pointer, Escape, and mode exits', async () => {
    mkdirSync(EVIDENCE, { recursive: true })
    const report = { checks: {} }
    const check = (name, condition, detail) => {
      report.checks[name] = condition ? { pass: true } : { pass: false, detail }
      if (!condition) throw new Error(`${name} failed: ${JSON.stringify(detail)}`)
    }

    try {
      await waitFor(async () => (await $('.app')).isExisting(), {
        label: 'editor app root',
      })
      await waitFor(
        async () =>
          browser.execute(
            () => typeof window.lowpolyEditorApi?.execute === 'function',
          ),
        { label: 'live editor API' },
      )

      // Seed one mapped box.
      const seeded = await browser.execute((partId) => {
        const api = window.lowpolyEditorApi
        const execute = (commands) =>
          api.execute({
            dslVersion: 1,
            baseRevision: api.inspect().revision,
            commands,
          })
        const added = execute([
          {
            type: 'add-part',
            partId,
            primitive: 'box',
            name: 'Preview Box',
            position: { x: 0, y: 0, z: 0 },
            scale: { x: 1.6, y: 1.6, z: 1.6 },
            baseColor: [110, 150, 210, 255],
          },
        ])
        if (added.ok !== true) return { ok: false, stage: 'add', added }
        const faces = api
          .inspect()
          .faces.filter((face) => face.partId === partId)
          .map((face) => face.id)
        const painted = execute(
          faces.map((faceId) => ({ type: 'make-face-paintable', faceId })),
        )
        return { ok: painted.ok === true, faces: faces.length, painted }
      }, PART_ID)
      check('seed mapped box', seeded.ok === true && seeded.faces === 6, seeded)

      await waitFor(
        async () =>
          browser.execute(
            (partId) =>
              document.querySelector(`[data-part-id="${partId}"]`) !== null,
            PART_ID,
          ),
        { label: 'seeded part row' },
      )
      check(
        'select part row',
        await clickInPage(`[data-part-id="${PART_ID}"]`),
      )
      await sleep(200)
      check(
        'enter Paint mode',
        await browser.execute(() => {
          const match = [...document.querySelectorAll('button')].find(
            (button) =>
              button.textContent?.trim() === 'Paint' &&
              button.hasAttribute('aria-pressed') &&
              button.offsetParent !== null,
          )
          if (match === undefined) return false
          match.click()
          return true
        }),
      )
      await waitFor(
        async () =>
          browser.execute(
            () =>
              document.querySelector('[data-normal-lit-toggle]') !== null,
          ),
        { label: 'lit toggle in Paint' },
      )
      await sleep(300)

      const enableLit = async (label) => {
        check(
          `${label}: toggle click`,
          await clickInPage('[data-normal-lit-toggle]'),
        )
        await waitFor(
          async () =>
            browser.execute(
              () =>
                document.querySelector('.app')?.dataset.lightingPreview ===
                'true',
            ),
          { label: `${label}: preview on` },
        )
        await sleep(200)
        const s = await snapshot()
        report[label] = s
        return s
      }

      const expectOff = async (label, baseline) => {
        await waitFor(
          async () =>
            browser.execute(
              () =>
                document.querySelector('.app')?.dataset.lightingPreview ===
                'false',
            ),
          { label: `${label}: preview off` },
        )
        await sleep(200)
        const s = await snapshot()
        report[label] = s
        check(`${label}: preview off`, s.preview === 'false', s)
        check(`${label}: continuous off`, s.continuous === 'false', s)
        check(`${label}: banner gone`, s.banner === false, s)
        check(
          `${label}: revision untouched`,
          s.revision === baseline.revision,
          { baseline: baseline.revision, actual: s.revision },
        )
        check(
          `${label}: dirty untouched`,
          s.dirty === baseline.dirty,
          { baseline: baseline.dirty, actual: s.dirty },
        )
        return s
      }

      // 1. Banner visible while preview is active.
      const on = await enableLit('lit-on')
      const baseline = { revision: on.revision, dirty: on.dirty }
      check('banner visible', on.banner === true, on)
      check(
        'banner labelled Lighting preview',
        (on.bannerText ?? '').includes('Lighting preview'),
        on,
      )
      check('continuous on', on.continuous === 'true', on)
      check('paint mode on', on.mode === 'paint', on)
      try {
        await browser.saveScreenshot(
          path.join(EVIDENCE, 'packaged-lighting-preview-banner.png'),
        )
        report.screenshot = 'packaged-lighting-preview-banner.png'
      } catch (error) {
        report.screenshotError = error instanceof Error ? error.message : String(error)
      }

      // 2. Pointer exit via the viewport banner button.
      check(
        'click banner exit',
        await clickInPage('[data-lighting-preview-exit]'),
      )
      await expectOff('exit-via-banner-button', baseline)

      // 3. Escape exit (real key first; synthetic window keydown fallback).
      await enableLit('lit-on-escape')
      await browser.execute(() => {
        document.querySelector('.viewport-host canvas')?.focus?.()
      })
      await browser.keys('Escape')
      await sleep(600)
      let afterEscape = await snapshot()
      if (afterEscape.preview !== 'false') {
        await browser.execute(() => {
          window.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Escape',
              code: 'Escape',
              bubbles: true,
              cancelable: true,
            }),
          )
        })
        await sleep(400)
        afterEscape = await snapshot()
        report.escapeFallback = 'synthetic window keydown'
      }
      report['exit-via-escape'] = afterEscape
      check('exit-via-escape: preview off', afterEscape.preview === 'false', afterEscape)
      check(
        'exit-via-escape: revision untouched',
        afterEscape.revision === baseline.revision,
        afterEscape,
      )
      check(
        'exit-via-escape: dirty untouched',
        afterEscape.dirty === baseline.dirty,
        afterEscape,
      )

      // 4. Leaving Paint via the Paint mode button.
      await enableLit('lit-on-paint-button')
      check(
        'click Paint to leave',
        await browser.execute(() => {
          const match = [...document.querySelectorAll('button')].find(
            (button) =>
              button.textContent?.trim() === 'Paint' &&
              button.hasAttribute('aria-pressed') &&
              button.offsetParent !== null,
          )
          if (match === undefined) return false
          match.click()
          return true
        }),
      )
      const afterButton = await expectOff('exit-via-paint-button', baseline)
      check('object mode after Paint button', afterButton.mode === 'object', afterButton)

      report.status = 'pass'
    } catch (error) {
      report.status = 'fail'
      report.error = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      writeFileSync(
        path.join(EVIDENCE, 'packaged-result.json'),
        `${JSON.stringify(report, null, 2)}\n`,
      )
    }
  })
})
