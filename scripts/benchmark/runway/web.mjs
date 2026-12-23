import { preview } from 'vite'
import { remote } from 'webdriverio'
import { archive, reviewQuery } from './archive.mjs'
import { measureEditor } from './editor.mjs'

// Use the production web bundle in dist and an isolated Chrome profile.
const server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
let browser
try {
  browser = await remote({
    logLevel: 'warn',
    capabilities: {
      browserName: 'chrome',
      'goog:chromeOptions': { args: ['--headless=new', '--window-size=1440,1000'] },
    },
  })
  await browser.url(server.resolvedUrls.local[0])
  await measureEditor(browser, 'web-production', archive(), reviewQuery)
} finally {
  try { await browser?.deleteSession() } finally { await server.close() }
}
