/**
 * On-demand intersection feedback workflow.
 *
 * Gated by LOWPOLY_INTERSECTIONS_E2E=1 because it launches the packaged Tauri
 * app. Builds the front-wheel/frame case through the live editor API, selects
 * both rows, runs the read-only check, and asserts the pair row, red helper
 * state attributes, and unchanged revision/transforms.
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-55z.8')
const RUN = process.env.LOWPOLY_INTERSECTIONS_E2E === '1'
const describeOrSkip = RUN ? describe : describe.skip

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

async function feedbackState() {
  return browser.execute(() => {
    const app = document.querySelector('.app')
    const pair = document.querySelector('[data-intersection-pair]')
    return {
      revision: window.lowpolyEditorApi.inspect().revision,
      pairCount: Number(app?.dataset.intersectionPairCount ?? 0),
      scope: app?.dataset.intersectionScope ?? '',
      focusedPair: app?.dataset.focusedIntersectionPair ?? '',
      summary:
        document.querySelector('[data-intersection-summary]')?.textContent?.trim() ??
        '',
      pair: pair === null
        ? null
        : {
            id: pair.getAttribute('data-intersection-pair'),
            triangles: Number(pair.getAttribute('data-intersection-triangles')),
            axis: pair.getAttribute('data-intersection-axis'),
            depth: Number(pair.getAttribute('data-intersection-depth')),
          },
      pairButtonPressed:
        pair?.querySelector('[data-focus-intersection-pair]')?.getAttribute('aria-pressed') ??
        '',
    }
  })
}

describeOrSkip('on-demand intersection feedback', () => {
  it('checks the front-wheel/frame pair without mutating the scene', async () => {
    mkdirSync(EVIDENCE, { recursive: true })
    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root',
    })
    expect(await $('[data-intersection-results]').isExisting()).toBe(false)

    const start = await inspect()
    const batch = await browser.execute((baseRevision) => {
      return window.lowpolyEditorApi.execute({
        dslVersion: 1,
        baseRevision,
        label: 'front wheel frame intersection case',
        commands: [
          {
            type: 'add-part',
            primitive: 'car-body',
            name: 'Frame',
            position: { x: 0, y: 0, z: 0 },
          },
          {
            type: 'add-part',
            primitive: 'cylinder',
            name: 'Front Wheel',
            position: { x: 0.32, y: 0.1, z: 0.62 },
            scale: { x: 0.25, y: 0.25, z: 0.25 },
          },
        ],
      })
    }, start.revision)
    expect(batch.ok).toBe(true)

    await waitFor(async () => (await $$('[data-part-id]')).length === 2, {
      label: 'two added parts',
    })
    const parts = (await inspect()).parts
    const frame = parts.find((part) => part.name === 'Frame')
    const wheel = parts.find((part) => part.name === 'Front Wheel')
    expect(frame).toBeTruthy()
    expect(wheel).toBeTruthy()
    const before = await inspect()
    const wheelPosition = wheel.position

    await browser.execute((ids) => {
      const first = document.querySelector(`[data-part-id="${ids[0]}"]`)
      const second = document.querySelector(`[data-part-id="${ids[1]}"]`)
      first?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      second?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, metaKey: true }),
      )
    }, [frame.id, wheel.id])

    await waitFor(
      async () => (await inspect()).selection.partIds.length === 2,
      { label: 'both parts selected' },
    )

    await $('[data-check-intersections="selection"]').click()
    await waitFor(async () => (await $('[data-intersection-results]')).isExisting(), {
      label: 'intersection results',
    })

    const state = await feedbackState()
    expect(state.scope).toBe('selection')
    expect(state.pairCount).toBe(1)
    expect(state.pair).not.toBeNull()
    expect(state.pair.triangles).toBeGreaterThan(0)
    expect(['x', 'y', 'z']).toContain(state.pair.axis)
    expect(state.pair.depth).toBeGreaterThan(0)
    expect(state.summary).toContain('Frame')
    expect(state.summary).toContain('Front Wheel')
    expect(state.summary).toContain('triangles')
    expect(state.summary).toContain('separate on')
    expect(state.focusedPair).toBe(state.pair.id)
    expect(state.pairButtonPressed).toBe('true')
    expect(state.revision).toBe(before.revision)

    const after = await inspect()
    expect(after.revision).toBe(before.revision)
    expect(after.parts.find((part) => part.id === wheel.id).position).toEqual(
      wheelPosition,
    )
    await browser.saveScreenshot(
      path.join(EVIDENCE, 'front-wheel-frame-selection.png'),
    )

    await $(`[data-focus-intersection-pair="${state.pair.id}"]`).click()
    await sleep(250)
    const focused = await feedbackState()
    expect(focused.revision).toBe(before.revision)
    expect(focused.focusedPair).toBe(state.pair.id)
    await browser.saveScreenshot(
      path.join(EVIDENCE, 'front-wheel-frame-focused.png'),
    )

    await $('[data-check-intersections="scene"]').click()
    await waitFor(
      async () => (await feedbackState()).scope === 'scene',
      { label: 'scene-scope check' },
    )
    expect((await feedbackState()).pairCount).toBe(1)
    expect((await inspect()).revision).toBe(before.revision)
  })

  it('pages a dense selected scope without mutating the scene', async () => {
    const start = await inspect()
    const boxCount = 22
    const batch = await browser.execute(
      ({ baseRevision, count }) => {
        return window.lowpolyEditorApi.execute({
          dslVersion: 1,
          baseRevision,
          label: 'dense selected intersection scope',
          commands: Array.from({ length: count }, (_, index) => ({
            type: 'add-part',
            primitive: 'box',
            name: `Overlap Box ${index}`,
            position: { x: 0, y: 0, z: 0 },
          })),
        })
      },
      { baseRevision: start.revision, count: boxCount },
    )
    expect(batch.ok).toBe(true)
    await waitFor(
      async () => (await inspect()).parts.length >= boxCount + 2,
      { label: 'dense overlap boxes' },
    )
    const before = await inspect()
    const ids = before.parts
      .filter((part) => part.name.startsWith('Overlap Box '))
      .map((part) => part.id)
    expect(ids).toHaveLength(boxCount)

    const paged = await browser.execute(
      ({ selectedIds, selectedFirst }) => {
        const walk = (nodeIds) => {
          const query = { kind: 'intersections', nodeIds }
          const pages = []
          let cursor
          for (let guard = 0; guard < 10; guard += 1) {
            const page = window.lowpolyEditorApi.inspectDetails({
              ...query,
              ...(cursor === undefined ? {} : { cursor }),
            })
            pages.push({
              count: page.items.length,
              nextCursor: page.nextCursor,
              pairIds: page.items.map((item) => item.pairId),
              statuses: page.items.map((item) => item.status),
              triangleCounts: page.items.map(
                (item) => item.triangleIntersections,
              ),
            })
            if (page.nextCursor === null) break
            cursor = page.nextCursor
          }
          return pages
        }
        return {
          dense: walk(selectedIds),
          single: walk([selectedFirst]),
          revision: window.lowpolyEditorApi.inspect().revision,
        }
      },
      { selectedIds: ids, selectedFirst: ids[0] },
    )

    // 22 overlapping boxes -> 231 unique selected pairs, four pages.
    const dense = paged.dense
    expect(dense.map((page) => page.count)).toEqual([64, 64, 64, 39])
    expect(dense.map((page) => page.nextCursor)).toEqual([
      { revision: before.revision, offset: 64 },
      { revision: before.revision, offset: 128 },
      { revision: before.revision, offset: 192 },
      null,
    ])
    const densePairs = dense.flatMap((page) => page.pairIds)
    expect(new Set(densePairs).size).toBe(231)
    expect(dense.flatMap((page) => page.statuses)).toEqual(
      Array.from({ length: 231 }, () => 'intersecting'),
    )
    for (const count of dense.flatMap((page) => page.triangleCounts)) {
      expect(count).toBeGreaterThan(0)
    }

    // A single selected box is tested against the whole scene and never
    // exceeds the selected-scope n-1 bound.
    const singlePairs = paged.single.flatMap((page) => page.pairIds)
    expect(singlePairs.length).toBeGreaterThanOrEqual(boxCount - 1)
    expect(singlePairs.length).toBeLessThanOrEqual(before.parts.length - 1)
    for (const pairId of singlePairs) {
      expect(pairId.split('::')).toContain(ids[0])
    }
    expect(paged.revision).toBe(before.revision)
    expect((await inspect()).revision).toBe(before.revision)
  })
})
