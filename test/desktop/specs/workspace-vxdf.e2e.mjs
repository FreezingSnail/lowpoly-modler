/**
 * Packaged Tauri WKWebView workspace/display smoke for the three vxdf rig
 * fixtures (branching character, mechanical arm, unrigged). The fixture and
 * expected counts arrive through the WDIO environment so one spec covers all
 * three native runs.
 */

const FIXTURE_NAME = process.env.LOWPOLY_WDIO_FIXTURE_NAME ?? 'fixture'

function expectedCount(name) {
  const raw = process.env[name]
  const value = Number(raw)
  if (raw === undefined || !Number.isInteger(value) || value < 0) {
    throw new Error(`missing integer env ${name}`)
  }
  return value
}

const EXPECTED_PARTS = expectedCount('LOWPOLY_WDIO_EXPECT_PARTS')
const EXPECTED_GROUPS = expectedCount('LOWPOLY_WDIO_EXPECT_GROUPS')
const EXPECTED_CLIPS = expectedCount('LOWPOLY_WDIO_EXPECT_CLIPS')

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

async function appSnapshot() {
  return browser.execute(() => {
    const app = document.querySelector('.app')
    const host = document.querySelector('.viewport-host')
    const strip = document.querySelector('[data-viewport-display-strip]')
    const clean = document.querySelector('[data-viewport-display-clean-view]')
    const save = document.querySelector('[data-project-save]')
    return {
      workspace: app?.dataset.workspace ?? '',
      editorMode: app?.dataset.editorMode ?? '',
      renderReturn: app?.dataset.renderReturn ?? '',
      meshMode: app?.dataset.displayMeshMode ?? '',
      grid: app?.dataset.displayGrid ?? '',
      cleanView: app?.dataset.displayCleanView ?? '',
      stripMeshMode: strip?.dataset.meshMode ?? '',
      stripCleanView: strip?.dataset.cleanView ?? '',
      cleanLabel: clean?.textContent?.trim() ?? '',
      rigOverlayVisible: host?.dataset.rigOverlayVisible ?? '',
      rigJointCount: Number(host?.dataset.rigJointCount ?? '0'),
      rigBoneCount: Number(host?.dataset.rigBoneCount ?? '0'),
      status:
        document
          .querySelector('.panel-status:not(.panel-status--error)')
          ?.textContent?.trim() ?? '',
      projectError:
        document.querySelector('[data-project-error]')?.textContent?.trim() ?? '',
      dirty: save?.dataset.projectDirty ?? '',
    }
  })
}

async function inspectDocument() {
  return browser.execute(() => {
    const api = window.lowpolyEditorApi
    const inspection = api.inspect()
    const clips = api.inspectDetails({ kind: 'clips' })
    return {
      revision: inspection.revision,
      parts: inspection.parts.length,
      groups: inspection.groups.length,
      clips: clips.items.length,
    }
  })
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

describe(`packaged workspace fixture smoke (${FIXTURE_NAME})`, () => {
  it('loads the fixture and keeps display/workspace operations session-only', async () => {
    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root',
    })

    const discardRecovery = await $('[data-unsaved-recovery-discard]')
    if (await discardRecovery.isExisting()) {
      await discardRecovery.click()
      await waitFor(
        async () => {
          const snapshot = await appSnapshot()
          return (
            (await $('[data-unsaved-recovery-discard]')).isExisting() === false &&
            snapshot.dirty === 'false'
          )
        },
        { label: 'recovered session discarded clean' },
      )
    }

    await clickButton('Open')
    let dismissedDirty = false
    await waitFor(
      async () => {
        const snapshot = await appSnapshot()
        if (snapshot.status.includes('Opened')) return true
        if (dismissedDirty) return false
        const discard = await $('[data-dirty-project-discard]')
        if ((await discard.isExisting()) && (await discard.isDisplayed())) {
          dismissedDirty = true
          await discard.click()
        }
        return false
      },
      { label: 'open fixture' },
    )

    const opened = await appSnapshot()
    expect(opened.projectError).toBe('')
    expect(opened.dirty).toBe('false')

    const baseline = await inspectDocument()
    expect(baseline.parts).toBe(EXPECTED_PARTS)
    expect(baseline.groups).toBe(EXPECTED_GROUPS)
    expect(baseline.clips).toBe(EXPECTED_CLIPS)

    expect(opened.workspace).toBe('model')
    expect(opened.editorMode).toBe('object')
    expect(await $('[data-viewport-display-strip]').isDisplayed()).toBe(true)
    expect(opened.meshMode).toBe('solid')
    expect(opened.grid).toBe('true')

    await $('[data-viewport-display-wireframe]').click()
    await waitFor(
      async () => {
        const snapshot = await appSnapshot()
        return (
          snapshot.meshMode === 'solid-wireframe' &&
          snapshot.stripMeshMode === 'solid-wireframe'
        )
      },
      { label: 'wireframe display on' },
    )
    await $('[data-viewport-display-wireframe]').click()
    await waitFor(
      async () => {
        const snapshot = await appSnapshot()
        return (
          snapshot.meshMode === 'solid' && snapshot.stripMeshMode === 'solid'
        )
      },
      { label: 'wireframe display off' },
    )

    await $('[data-viewport-display-clean-view]').click()
    await waitFor(
      async () => {
        const snapshot = await appSnapshot()
        return (
          snapshot.cleanView === 'true' &&
          snapshot.stripCleanView === 'true' &&
          snapshot.cleanLabel === 'Exit Clean View'
        )
      },
      { label: 'clean view on' },
    )
    await $('[data-viewport-display-clean-view]').click()
    await waitFor(
      async () => {
        const snapshot = await appSnapshot()
        return (
          snapshot.cleanView === 'false' &&
          snapshot.stripCleanView === 'false' &&
          snapshot.cleanLabel === 'Clean View' &&
          snapshot.grid === 'true'
        )
      },
      { label: 'clean view off' },
    )

    await $('[data-workspace-tab="animate"]').click()
    await waitFor(
      async () => {
        const snapshot = await appSnapshot()
        return (
          snapshot.workspace === 'animate' && snapshot.editorMode === 'animate'
        )
      },
      { label: 'animate workspace' },
    )
    const timeline = await $('[data-animation-timeline]')
    await waitFor(
      async () => (await timeline.isExisting()) && (await timeline.isDisplayed()),
      { label: 'animation timeline visible' },
    )
    const rigTree = await $('[data-rig-tree]')
    await waitFor(
      async () => (await rigTree.isExisting()) && (await rigTree.isDisplayed()),
      { label: 'rig tree visible' },
    )

    await $('[data-viewport-display-options-trigger]').click()
    await waitFor(
      async () => (await $('[data-viewport-display-options]')).isExisting(),
      { label: 'display options open' },
    )
    await $('[data-viewport-display-bones]').click()
    await $('[data-viewport-display-options-trigger]').click()

    const rigged = FIXTURE_NAME !== 'unrigged'
    await waitFor(
      async () => {
        const snapshot = await appSnapshot()
        if (snapshot.rigOverlayVisible !== 'true') return false
        return rigged
          ? snapshot.rigJointCount > 0 && snapshot.rigBoneCount > 0
          : snapshot.rigJointCount === 0 && snapshot.rigBoneCount === 0
      },
      { label: 'rig overlay counts' },
    )
    const rigSnapshot = await appSnapshot()
    if (rigged) {
      expect(rigSnapshot.rigJointCount).toBeGreaterThan(0)
      expect(rigSnapshot.rigBoneCount).toBeGreaterThan(0)
    } else {
      expect(rigSnapshot.rigJointCount).toBe(0)
      expect(rigSnapshot.rigBoneCount).toBe(0)
    }

    await $('[data-workspace-tab="render"]').click()
    await waitFor(
      async () => {
        const snapshot = await appSnapshot()
        return (
          snapshot.workspace === 'render' &&
          snapshot.editorMode === 'object' &&
          snapshot.renderReturn === 'animate'
        )
      },
      { label: 'render workspace' },
    )
    const exitRender = await $('[data-workspace-render-return]')
    await waitFor(async () => exitRender.isDisplayed(), {
      label: 'exit render control',
    })
    await exitRender.click()
    await waitFor(
      async () => {
        const snapshot = await appSnapshot()
        return (
          snapshot.workspace === 'animate' &&
          snapshot.editorMode === 'animate' &&
          snapshot.renderReturn === ''
        )
      },
      { label: 'return from render' },
    )

    const finalState = await appSnapshot()
    expect(finalState.projectError).toBe('')
    expect(finalState.dirty).toBe('false')
    const finalInspect = await inspectDocument()
    expect(finalInspect.revision).toBe(baseline.revision)
    expect(finalInspect.parts).toBe(EXPECTED_PARTS)
    expect(finalInspect.groups).toBe(EXPECTED_GROUPS)
    expect(finalInspect.clips).toBe(EXPECTED_CLIPS)
  })
})
