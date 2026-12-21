import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..',
)
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-mym', 'wdio')
const MODE = process.env.LOWPOLY_WDIO_FILE_MODE ?? 'success'
const GIF_PATH =
  process.env.LOWPOLY_WDIO_GIF_PATH ??
  path.join(EVIDENCE, `${MODE}-export.gif`)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 120000, label = 'condition' } = {}) {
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

async function appState() {
  return browser.execute(() => {
    const app = document.querySelector('.app')
    return {
      partCount: Number(app?.dataset.partCount ?? 0),
      mode: app?.dataset.editorMode ?? '',
      activeClipId: app?.dataset.animationActiveClipId ?? '',
      animationFrame: Number(app?.dataset.animationFrame ?? 0),
      playing: app?.dataset.animationPlaying === 'true',
      status:
        document.querySelector('.panel-status:not(.panel-status--error)')
          ?.textContent?.trim() ?? '',
      gifState:
        document
          .querySelector('[data-gif-dialog]')
          ?.getAttribute('data-gif-state') ?? '',
      gifSummary:
        document.querySelector('[data-gif-summary]')?.textContent?.trim() ?? '',
      gifProgress:
        document.querySelector('[data-gif-progress]')?.textContent?.trim() ?? '',
      gifPreviewPresent:
        document.querySelector('[data-gif-preview]') !== null,
      gifPhaseExecutor:
        document
          .querySelector('[data-gif-phases]')
          ?.getAttribute('data-gif-phase-executor') ?? '',
      gifDominantPhase:
        document
          .querySelector('[data-gif-phases]')
          ?.getAttribute('data-gif-dominant-phase') ?? '',
      gifMaxQueue: Number(
        document
          .querySelector('[data-gif-phases]')
          ?.getAttribute('data-gif-max-queue') ?? NaN,
      ),
      gifMaxOutstandingFrames: Number(
        document
          .querySelector('[data-gif-phases]')
          ?.getAttribute('data-gif-max-outstanding-frames') ?? NaN,
      ),
      gifMaxQueueBytes: Number(
        document
          .querySelector('[data-gif-phases]')
          ?.getAttribute('data-gif-max-queue-bytes') ?? NaN,
      ),
      gifPhaseText:
        document.querySelector('[data-gif-phases]')?.textContent?.trim() ?? '',
    }
  })
}

async function clickButton(label) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const buttons = await $('button')
    for (const button of buttons) {
      if (!(await button.isDisplayed())) continue
      if ((await button.getText()).trim() !== label) continue
      if (!(await button.isEnabled())) continue
      await button.click()
      return
    }
    // Export formats live behind the Export disclosure (aoz); open it once.
    if (!label.startsWith('Export ') || attempt === 1) break
    const toggle = await $('[data-export-menu-toggle]')
    if (!(await toggle.isExisting())) break
    await toggle.click()
    await sleep(100)
  }
  throw new Error(`enabled button not found: ${label}`)
}

/** Set a React-controlled select/input through its native value setter. */
async function setSelect(selector, valueOrText, { byText = false } = {}) {
  const done = await browser.execute(
    (sel, value, byLabel) => {
      const element = document.querySelector(sel)
      if (!(element instanceof HTMLSelectElement)) return false
      let next = value
      if (byLabel) {
        const option = [...element.options].find(
          (entry) => entry.textContent?.trim() === value,
        )
        if (option === undefined) return false
        next = option.value
      }
      const setter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        'value',
      ).set
      setter.call(element, next)
      element.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    },
    selector,
    valueOrText,
    byText,
  )
  expect(done).toBe(true)
}

async function openFixture() {
  await clickButton('Open')
  await waitFor(
    async () => (await appState()).status.includes('Opened'),
    { timeout: 30000, label: 'open fixture' },
  )
  const state = await appState()
  expect(state.partCount).toBeGreaterThan(0)
  return state
}

async function activateClip(name) {
  if ((await appState()).mode !== 'animate') {
    await clickButton('Animate')
  }
  await waitFor(async () => (await appState()).mode === 'animate', {
    timeout: 30000,
    label: 'animate mode',
  })
  await setSelect('[data-animation-clip-picker]', name, { byText: true })
  await waitFor(async () => (await appState()).activeClipId.length > 0, {
    timeout: 30000,
    label: `clip ${name} selected`,
  })
}

/**
 * Minimal container-level GIF parse (no pixel decode): signature, logical
 * screen size, image count, summed graphic-control delays, NETSCAPE loop.
 */
function parseGif(bytes) {
  const ascii = (start, length) =>
    bytes.toString('ascii', start, start + length)
  expect(ascii(0, 6)).toBe('GIF89a')
  const width = bytes.readUInt16LE(6)
  const height = bytes.readUInt16LE(8)
  let offset = 13
  const packed = bytes[offset - 3]
  if ((packed & 0x80) !== 0) {
    offset += 3 * (2 << (packed & 0x07))
  }
  const skipSubBlocks = () => {
    for (;;) {
      const size = bytes[offset]
      offset += 1
      if (size === 0) return
      offset += size
    }
  }
  let frameCount = 0
  let totalDelayCs = 0
  let hasLoop = false
  for (;;) {
    const marker = bytes[offset]
    offset += 1
    if (marker === 0x3b) break
    if (marker === 0x21) {
      const label = bytes[offset]
      offset += 1
      if (label === 0xf9) {
        const size = bytes[offset]
        offset += 1
        totalDelayCs += bytes.readUInt16LE(offset + 1)
        offset += size
        expect(bytes[offset]).toBe(0)
        offset += 1
      } else if (label === 0xff) {
        const size = bytes[offset]
        offset += 1
        const appId = ascii(offset, size)
        offset += size
        if (appId === 'NETSCAPE2.0') hasLoop = true
        skipSubBlocks()
      } else {
        skipSubBlocks()
      }
    } else if (marker === 0x2c) {
      const imagePacked = bytes[offset + 8]
      offset += 9
      if ((imagePacked & 0x80) !== 0) {
        offset += 3 * (2 << (imagePacked & 0x07))
      }
      offset += 1 // LZW minimum code size
      skipSubBlocks()
      frameCount += 1
    } else {
      throw new Error(`unexpected GIF marker 0x${marker.toString(16)}`)
    }
  }
  return { width, height, frameCount, totalDelayCs, hasLoop }
}

async function setRangeValue(selector, value) {
  const ok = await browser.execute(
    (sel, nextValue) => {
      const element = document.querySelector(sel)
      if (!(element instanceof HTMLInputElement)) return false
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      ).set
      setter.call(element, String(nextValue))
      element.dispatchEvent(new Event('input', { bubbles: true }))
      element.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    },
    selector,
    value,
  )
  expect(ok).toBe(true)
}

async function setCheckbox(selector, checked) {
  const ok = await browser.execute(
    (sel, nextChecked) => {
      const element = document.querySelector(sel)
      if (!(element instanceof HTMLInputElement)) return false
      if (element.checked !== nextChecked) {
        element.click()
      }
      return element.checked === nextChecked
    },
    selector,
    checked,
  )
  expect(ok).toBe(true)
}

async function readEncodedPreviewBytes() {
  return browser.execute(async () => {
    const img = document.querySelector('[data-gif-preview]')
    if (!(img instanceof HTMLImageElement)) {
      return { error: 'no encoded preview image' }
    }
    const buffer = await (await fetch(img.src)).arrayBuffer()
    const bytes = new Uint8Array(buffer)
    let binary = ''
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
    }
    const overlay = document.querySelector('[data-gif-guide-overlay]')
    return {
      base64: btoa(binary),
      byteLength: bytes.length,
      guideOverlaySeparate:
        overlay !== null &&
        overlay.parentElement !== null &&
        overlay.parentElement.contains(img) &&
        !overlay.contains(img) &&
        !img.contains(overlay),
    }
  })
}

async function exerciseScrubPreview() {
  const maxValue = await browser.execute(() => {
    const input = document.querySelector('[data-gif-scrubber-range]')
    return input instanceof HTMLInputElement ? Number(input.max) : -1
  })
  expect(maxValue).toBeGreaterThanOrEqual(2)
  const targets = [0, Math.floor(maxValue / 2), maxValue]
  const samples = []
  for (const value of targets) {
    await setRangeValue('[data-gif-scrubber-range]', value)
    await waitFor(
      async () => {
        const state = await browser.execute((expected) => {
          const frame = document.querySelector('[data-gif-draft-source-frame]')
          const root = document.querySelector('[data-gif-preview-frame]')
          const label =
            document.querySelector('[data-gif-scrubber-label]')?.textContent
              ?.trim() ?? ''
          const encoded = document.querySelector('[data-gif-preview]') !== null
          return {
            draftFrame:
              frame?.getAttribute('data-gif-draft-source-frame') ?? '',
            draftState:
              root?.getAttribute('data-gif-draft-state') ?? '',
            label,
            encoded,
          }
        }, value)
        return (
          state.draftFrame === String(value) &&
          state.draftState === 'ready' &&
          state.label.includes(`Source frame ${value}`) &&
          !state.encoded
        )
      },
      { timeout: 60000, label: `clean draft preview frame ${value}` },
    )
    samples.push(
      await browser.execute(() => ({
        label:
          document.querySelector('[data-gif-scrubber-label]')?.textContent
            ?.trim() ?? '',
        sourceFrame:
          document
            .querySelector('[data-gif-draft-preview]')
            ?.getAttribute('data-gif-draft-source-frame') ?? '',
        draftSrc:
          document
            .querySelector('[data-gif-draft-preview]')
            ?.getAttribute('src') ?? '',
      })),
    )
  }
  const beforeGuideSrc = samples[samples.length - 1].draftSrc
  const thirdsDefault = await browser.execute(
    () =>
      document.querySelectorAll('[data-gif-guide-overlay] [data-gif-guide="thirds"]')
        .length,
  )
  expect(thirdsDefault).toBe(4)
  await setCheckbox('[data-gif-guides-safe]', true)
  await waitFor(
    async () =>
      (await browser.execute(
        () =>
          document.querySelector(
            '[data-gif-guide-overlay] [data-gif-guide="safe"]',
          ) !== null,
      )),
    { timeout: 10000, label: 'safe guide overlay' },
  )
  await setCheckbox('[data-gif-guides-thirds]', false)
  const overlayAfterToggle = await browser.execute(() => ({
    thirds:
      document.querySelectorAll('[data-gif-guide-overlay] [data-gif-guide="thirds"]')
        .length,
    safe:
      document.querySelector(
        '[data-gif-guide-overlay] [data-gif-guide="safe"]',
      ) !== null,
    draftSrc:
      document
        .querySelector('[data-gif-draft-preview]')
        ?.getAttribute('src') ?? '',
  }))
  expect(overlayAfterToggle).toEqual({
    thirds: 0,
    safe: true,
    draftSrc: beforeGuideSrc,
  })
  await setCheckbox('[data-gif-guides-safe]', false)
  await setCheckbox('[data-gif-guides-thirds]', true)
  return {
    samples,
    guideToggleKeptDraftSrc: overlayAfterToggle.draftSrc === beforeGuideSrc,
    guideOverlayAfterToggle: {
      thirds: overlayAfterToggle.thirds,
      safe: overlayAfterToggle.safe,
    },
  }
}

async function runExportCase({ clipName, expectSummaryParts }) {
  await clickButton('Export GIF')
  await waitFor(async () => (await appState()).gifState !== '', {
    timeout: 30000,
    label: 'gif dialog open',
  })
  const clipValue = await browser.execute((name) => {
    const select = document.querySelector('[data-gif-clip]')
    if (!(select instanceof HTMLSelectElement)) return ''
    const option = [...select.options].find(
      (entry) => entry.textContent?.trim() === name,
    )
    return option?.value ?? ''
  }, clipName)
  expect(clipValue.length).toBeGreaterThan(0)
  // The dialog defaults to the workspace-active clip.
  expect(clipValue).toBe((await appState()).activeClipId)

  // 256px keeps the packaged capture fast; assertions use the planned dims.
  await setSelect('[data-gif-size]', '256')
  await waitFor(
    async () => {
      const { gifSummary } = await appState()
      return expectSummaryParts.every((part) => gifSummary.includes(part))
    },
    { timeout: 30000, label: `gif summary for ${clipName}` },
  )
  const summary = (await appState()).gifSummary
  const frameAtOpen = (await appState()).animationFrame

  // Scrub clean output previews at the first/middle/last planned samples,
  // toggle UI-only guides, then encode once below.
  const scrub = await exerciseScrubPreview()
  expect((await appState()).animationFrame).toBe(frameAtOpen)
  const encodedPreviewBefore = await (async () => {
    await $('[data-gif-export]').click()
    await waitFor(
      async () => {
        const state = await appState()
        return state.gifState === 'ready' && state.gifPreviewPresent
      },
      { timeout: 180000, label: `gif encoded preview for ${clipName}` },
    )
    const bytes = await readEncodedPreviewBytes()
    const phaseState = await appState()
    expect(['worker', 'main']).toContain(phaseState.gifPhaseExecutor)
    expect(phaseState.gifMaxQueue).toBeGreaterThanOrEqual(1)
    expect(phaseState.gifMaxQueue).toBeLessThanOrEqual(
      phaseState.gifMaxOutstandingFrames,
    )
    expect(phaseState.gifMaxQueueBytes).toBeGreaterThan(0)
    expect(phaseState.gifDominantPhase.length).toBeGreaterThan(0)
    expect(phaseState.gifPhaseText).toContain('Encode phases:')
    return {
      ...bytes,
      phases: {
        executor: phaseState.gifPhaseExecutor,
        dominantPhase: phaseState.gifDominantPhase,
        maxQueue: phaseState.gifMaxQueue,
        maxOutstandingFrames: phaseState.gifMaxOutstandingFrames,
        maxQueueBytes: phaseState.gifMaxQueueBytes,
        text: phaseState.gifPhaseText,
      },
    }
  })()
  if (encodedPreviewBefore.error) {
    throw new Error(encodedPreviewBefore.error)
  }

  rmSync(GIF_PATH, { force: true })
  await $('[data-gif-save]').click()
  await waitFor(
    async () => {
      const state = await appState()
      return state.gifState === '' && state.status.includes('Exported')
    },
    { timeout: 60000, label: `native gif save for ${clipName}` },
  )
  expect(existsSync(GIF_PATH)).toBe(true)
  const bytes = readFileSync(GIF_PATH)
  const previewBytes = Buffer.from(encodedPreviewBefore.base64, 'base64')
  // The encoded GIF bytes fetched from the displayed preview URL are exactly
  // the bytes written by the save flow.
  expect(previewBytes.equals(bytes)).toBe(true)
  const parsed = parseGif(bytes)
  // Keep the loop-case bytes as durable evidence beside the JSON.
  const evidenceGif = path.join(
    EVIDENCE,
    clipName === 'ArmWave' ? 'armwave-loop.gif' : 'doorswing-once.gif',
  )
  writeFileSync(evidenceGif, bytes)
  return {
    summary,
    parsed,
    evidenceGif: path.relative(ROOT, evidenceGif),
    byteLength: bytes.length,
    previewBytesEqualSaved: previewBytes.equals(bytes),
    previewBytesFetched: encodedPreviewBefore.byteLength,
    guideOverlaySeparateFromSavedImage:
      encodedPreviewBefore.guideOverlaySeparate,
    phases: encodedPreviewBefore.phases,
    scrub,
  }
}

describe(`packaged animated GIF export (${MODE})`, () => {
  if (MODE !== 'success') {
    it('is covered by the success session', () => {})
    return
  }

  before(() => {
    mkdirSync(EVIDENCE, { recursive: true })
  })

  it('exports looping and play-once clips through native save', async () => {
    await waitFor(async () => (await $('.app')).isExisting(), {
      timeout: 30000,
      label: 'editor app root',
    })
    const opened = await openFixture()
    await activateClip('ArmWave')
    await $('[data-animation-play]').click()
    await waitFor(async () => {
      const state = await appState()
      return state.playing && state.animationFrame > 0
    }, { label: 'timeline advancing before GIF export' })

    // Repeated dismissal must return ownership to exactly one playhead.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await clickButton('Export GIF')
      await waitFor(async () => (await appState()).gifState !== '', {
        label: 'GIF dialog responds during playback',
      })
      const frozen = (await appState()).animationFrame
      await browser.pause(160)
      expect((await appState()).animationFrame).toBe(frozen)
      await $('[data-gif-cancel]').click()
      await waitFor(async () => {
        const state = await appState()
        return state.gifState === '' && state.playing && state.animationFrame !== frozen
      }, { label: 'playback resumes after cancel' })
    }

    // ArmWave: endFrame 24, loop=true → frames 0..23 (24), delays sum to
    // 100 cs = 1.00 s, NETSCAPE infinite loop present.
    const loopCase = await runExportCase({
      clipName: 'ArmWave',
      expectSummaryParts: ['256 × 256 px', '24 frames', '1.00 s', 'loops'],
    })
    expect(loopCase.parsed).toEqual({
      width: 256,
      height: 256,
      frameCount: 24,
      totalDelayCs: 100,
      hasLoop: true,
    })

    const resumedFrame = (await appState()).animationFrame
    await waitFor(async () => {
      const state = await appState()
      return state.playing && state.animationFrame !== resumedFrame
    }, { label: 'timeline resumes after GIF save' })
    await $('[data-animation-play]').click()

    // DoorSwing: endFrame 24, loop=false → frames 0..24 (25), delays sum
    // to 104 cs ≈ 1.04 s, no loop metadata.
    await activateClip('DoorSwing')
    const onceCase = await runExportCase({
      clipName: 'DoorSwing',
      expectSummaryParts: ['256 × 256 px', '25 frames', 'plays once'],
    })
    expect(onceCase.parsed).toEqual({
      width: 256,
      height: 256,
      frameCount: 25,
      totalDelayCs: 104,
      hasLoop: false,
    })

    const after = await appState()
    expect(after.partCount).toBe(opened.partCount)

    writeFileSync(
      path.join(EVIDENCE, 'success.json'),
      `${JSON.stringify(
        {
          mode: MODE,
          gifPath: path.relative(ROOT, GIF_PATH),
          size: 256,
          loopCase: {
            clip: 'ArmWave',
            planned: { frames: 24, durationSeconds: 1.0, repeat: true },
            summary: loopCase.summary,
            parsed: loopCase.parsed,
            evidenceGif: loopCase.evidenceGif,
            byteLength: loopCase.byteLength,
            previewBytesEqualSaved: loopCase.previewBytesEqualSaved,
            previewBytesFetched: loopCase.previewBytesFetched,
            guideOverlaySeparateFromSavedImage:
              loopCase.guideOverlaySeparateFromSavedImage,
            phases: loopCase.phases,
            scrub: loopCase.scrub,
          },
          onceCase: {
            clip: 'DoorSwing',
            planned: { frames: 25, durationSeconds: 25 / 24, repeat: false },
            summary: onceCase.summary,
            parsed: onceCase.parsed,
            evidenceGif: onceCase.evidenceGif,
            byteLength: onceCase.byteLength,
            previewBytesEqualSaved: onceCase.previewBytesEqualSaved,
            previewBytesFetched: onceCase.previewBytesFetched,
            guideOverlaySeparateFromSavedImage:
              onceCase.guideOverlaySeparateFromSavedImage,
            phases: onceCase.phases,
            scrub: onceCase.scrub,
          },
          partCountBefore: opened.partCount,
          partCountAfter: after.partCount,
        },
        null,
        2,
      )}\n`,
    )
  })
})
