import { tsImport } from 'tsx/esm/api'
import { measureEditor } from '../../../scripts/benchmark/runway/editor.mjs'

const suite = process.env.MODLER_RUNWAY_PERF === '1' ? describe : describe.skip
suite('Runway performance in a fresh packaged WDIO instance', () => {
  it('samples dense playback in each display mode and measures motion review', async () => {
    const { archive, reviewQuery } = await tsImport('../../../scripts/benchmark/runway/archive.mjs', import.meta.url)
    await measureEditor(browser, 'desktop-wdio', archive(), reviewQuery)
  })
})
