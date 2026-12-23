import { execFileSync } from 'node:child_process'
import { preview } from 'vite'
import { remote } from 'webdriverio'
import { archive, fixtureName, reviewQuery } from './archive.mjs'
import { measureEditor } from './editor.mjs'

// Use the production web bundle in dist and an isolated Chrome profile.
const server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
const diagnostics = process.env.MODLER_PERF_DIAGNOSTICS === '1'
const url = new URL(server.resolvedUrls.local[0])
if (diagnostics) url.searchParams.set('runwayDiagnostics', '1')
let dirtyChanges = 'unknown-git-status-failed'
try {
  const out = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()
  dirtyChanges = out === '' ? 'clean' : `dirty:${out.split('\n').length} paths`
} catch { /* keep honest label */ }
let browser
try {
  browser = await remote({
    logLevel: 'warn',
    capabilities: {
      browserName: 'chrome',
      'goog:chromeOptions': { args: ['--headless=new', '--window-size=1440,1000'] },
    },
  })
  await browser.url(url.href)
  await measureEditor(browser, 'web-production', archive(), reviewQuery, { dirtyChanges, fixture: fixtureName })
} finally {
  try { await browser?.deleteSession() } finally { await server.close() }
}
