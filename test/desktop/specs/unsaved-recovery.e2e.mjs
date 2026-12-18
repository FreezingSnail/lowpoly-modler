/**
 * Packaged unsaved-project recovery check for lowpoly-modler-fpi.
 *
 * Gated by LOWPOLY_UNSAVED_RECOVERY_E2E=1 because it launches the packaged
 * Tauri app (`npm run desktop:test:build` first). Inside the packaged
 * WKWebView it makes a dirty edit through the live editor API, forces a
 * renderer reload (`location.reload()`), and asserts the dirty document,
 * revision, selection and recovery banner come back; then discards the
 * recovery explicitly and asserts the snapshot and banner are gone.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-fpi')
const RUN = process.env.LOWPOLY_UNSAVED_RECOVERY_E2E === '1'
const describeOrSkip = RUN ? describe : describe.skip
const PART_ID = 'fpi-packaged-box'
const REFUSAL_PART_ID = 'fpi-packaged-refusal-box'
const STORAGE_KEY = 'lowpoly-modler:unsaved-recovery:v1'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 60000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      if (await fn()) return
    } catch (error) {
      last = error
    }
    await sleep(200)
  }
  throw new Error(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`)
}

const readState = () =>
  browser.execute(
    (partId, storageKey) => {
      const app = document.querySelector('.app')
      const save = document.querySelector('[data-project-save]')
      const view = window.lowpolyEditorApi?.inspect?.() ?? null
      return {
        revision: view?.revision ?? null,
        selection: view?.selection?.partIds ?? [],
        selected: (view?.selection?.partIds ?? []).includes(partId),
        partCount: app?.dataset.partCount ?? null,
        dirty: save?.dataset.projectDirty ?? null,
        recoveredAttr: app?.dataset.unsavedRecovered ?? null,
        banner: document.querySelector('[data-unsaved-recovery]') !== null,
        snapshot: window.localStorage.getItem(storageKey) !== null,
        workerSupported: typeof window.Worker === 'function',
        recoverySyncEncodes: Number(app?.dataset.recoverySyncEncodes ?? NaN),
        recoveryAsyncEncodes: Number(app?.dataset.recoveryAsyncEncodes ?? NaN),
        recoveryStorageWrites: Number(app?.dataset.recoveryStorageWrites ?? NaN),
        recoveryStorageFailures: Number(app?.dataset.recoveryStorageFailures ?? NaN),
        recoveryInFlight: app?.dataset.recoveryInFlight ?? null,
      }
    },
    PART_ID,
    STORAGE_KEY,
  )

describeOrSkip('packaged unsaved-project recovery', () => {
  it('recovers dirty work across a forced WKWebView reload, then discards', async () => {
    mkdirSync(EVIDENCE, { recursive: true })
    const report = { checks: {} }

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

    // A snapshot from an earlier packaged run intentionally recovers on
    // launch (localStorage); discard any such recovery to start clean.
    const initial = await readState()
    if (initial.banner) {
      await browser.execute(() => {
        document.querySelector('[data-unsaved-recovery-discard]')?.click()
      })
      await waitFor(
        async () => {
          const s = await readState()
          return s.dirty === 'false' && !s.banner && !s.snapshot
        },
        { label: 'pre-existing recovery discarded' },
      )
    }
    const clean = await readState()
    report.steps = { initial, clean }
    expect(clean.dirty).toBe('false')
    expect(clean.banner).toBe(false)

    const added = await browser.execute((partId) => {
      const result = window.lowpolyEditorApi.execute({
        dslVersion: 1,
        baseRevision: window.lowpolyEditorApi.inspect().revision,
        commands: [
          {
            type: 'add-part',
            partId,
            primitive: 'box',
            name: 'Packaged Recovery Box',
            position: { x: 0, y: 0, z: 0 },
            scale: { x: 1.6, y: 1.6, z: 1.6 },
            baseColor: [110, 150, 210, 255],
          },
        ],
      })
      return result
    }, PART_ID)
    expect(added?.ok).toBe(true)
    // The part row renders after the commit; select it once it exists.
    await waitFor(
      async () =>
        browser.execute(
          (partId) =>
            document.querySelector(`[data-part-id="${partId}"]`) !== null,
          PART_ID,
        ),
      { label: 'seeded part row' },
    )
    await browser.execute((partId) => {
      document.querySelector(`[data-part-id="${partId}"]`)?.click()
    }, PART_ID)
    await waitFor(async () => (await readState()).selected, {
      label: 'part selected before reload',
    })
    await waitFor(async () => (await readState()).snapshot, {
      label: 'recovery snapshot persisted',
    })
    const preReload = await readState()
    report.steps.preReload = preReload
    expect(preReload.dirty).toBe('true')

    // Forced renderer reload inside the packaged webview.
    await browser.execute(() => window.location.reload())
    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root after reload',
    })
    await waitFor(
      async () =>
        browser.execute(
          () => document.querySelector('[data-unsaved-recovery]') !== null,
        ),
      { label: 'recovery banner after reload' },
    )
    const recovered = await readState()
    report.steps.afterReload = recovered
    report.checks = {
      revisionPreserved: recovered.revision === preReload.revision,
      dirtyPreserved: recovered.dirty === 'true',
      partPreserved: recovered.partCount === '1',
      selectionPreserved: recovered.selected,
      bannerShown: recovered.banner === true && recovered.recoveredAttr === 'true',
      normalDebounceZeroUiThreadEncodes:
        !preReload.workerSupported || preReload.recoverySyncEncodes === 0,
    }
    writeFileSync(
      path.join(EVIDENCE, 'wdio-packaged.json'),
      `${JSON.stringify(report, null, 2)}\n`,
    )
    expect(report.checks.revisionPreserved).toBe(true)
    expect(report.checks.dirtyPreserved).toBe(true)
    expect(report.checks.partPreserved).toBe(true)
    expect(report.checks.selectionPreserved).toBe(true)
    expect(report.checks.bannerShown).toBe(true)
    expect(report.checks.normalDebounceZeroUiThreadEncodes).toBe(true)

    // Explicit discard clears the snapshot and starts a fresh session.
    await browser.execute(() => {
      document.querySelector('[data-unsaved-recovery-discard]')?.click()
    })
    await waitFor(
      async () => {
        const s = await readState()
        return s.dirty === 'false' && s.partCount === '0' && !s.banner && !s.snapshot
      },
      { label: 'discard clears recovery' },
    )
    const discarded = await readState()
    report.steps.afterDiscard = discarded
    expect(discarded.partCount).toBe('0')

    // Storage refusal: no snapshot is written and a dirty unload is blocked.
    await browser.execute((storageKey) => {
      window.__lowpolyRecoveryOriginalSetItem = Storage.prototype.setItem
      const original = window.__lowpolyRecoveryOriginalSetItem
      Storage.prototype.setItem = function (key, value) {
        if (key === storageKey) {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError')
        }
        return original.call(this, key, value)
      }
    }, STORAGE_KEY)
    const refusalEdit = await browser.execute((partId) => {
      return window.lowpolyEditorApi.execute({
        dslVersion: 1,
        baseRevision: window.lowpolyEditorApi.inspect().revision,
        commands: [
          {
            type: 'add-part',
            partId,
            primitive: 'box',
            name: 'Packaged Refusal Box',
            position: { x: 0, y: 0, z: 0 },
            scale: { x: 1.6, y: 1.6, z: 1.6 },
            baseColor: [110, 150, 210, 255],
          },
        ],
      })
    }, REFUSAL_PART_ID)
    expect(refusalEdit?.ok).toBe(true)
    await waitFor(
      async () => {
        const s = await readState()
        return s.recoveryStorageFailures >= 1 && !s.snapshot
      },
      { label: 'storage refusal recorded in packaged app' },
    )
    const refusalState = await readState()
    const refusalUnloadBlocked = await browser.execute(() => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    })
    report.steps.storageRefusal = {
      state: refusalState,
      unloadBlocked: refusalUnloadBlocked,
    }
    expect(refusalState.dirty).toBe('true')
    expect(refusalState.snapshot).toBe(false)
    expect(refusalUnloadBlocked).toBe(true)

    await browser.execute(() => {
      Storage.prototype.setItem = window.__lowpolyRecoveryOriginalSetItem
      delete window.__lowpolyRecoveryOriginalSetItem
      document.querySelector('[data-project-save]')?.click()
    })
    await waitFor(
      async () => (await readState()).dirty === 'false',
      { label: 'refusal edit saved clean' },
    )
    await sleep(700)
    const afterSave = await readState()
    report.steps.afterSave = afterSave
    expect(afterSave.snapshot).toBe(false)
    expect(afterSave.recoveryInFlight).toBe('false')

    report.result = 'pass'
    writeFileSync(
      path.join(EVIDENCE, 'wdio-packaged.json'),
      `${JSON.stringify(report, null, 2)}\n`,
    )
  })
})
