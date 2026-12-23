import { tsImport } from 'tsx/esm/api'
import { measureEditor } from '../../../scripts/benchmark/runway/editor.mjs'

const suite = process.env.MODLER_RUNWAY_PERF === '1' ? describe : describe.skip
suite('Runway performance in a fresh packaged WDIO instance', () => {
  it('samples dense playback in each display mode and measures motion review', async () => {
    const { archive, fixtureName, reviewQuery } = await tsImport('../../../scripts/benchmark/runway/archive.mjs', import.meta.url)
    // F1 B1: only when diagnostics are requested, reload the app URL with
    // the recorder query; the off-path navigation is identical to before.
    if (process.env.MODLER_PERF_DIAGNOSTICS === '1') {
      const url = new URL(await browser.getUrl())
      url.searchParams.set('runwayDiagnostics', '1')
      await browser.url(url.href)
    }
    await measureEditor(browser, 'desktop-wdio', archive(), reviewQuery, {
      dirtyChanges: 'unknown-not-injected-by-desktop-spec',
      fixture: fixtureName,
    })
  })
})
