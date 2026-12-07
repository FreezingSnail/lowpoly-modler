import { writeFileSync } from 'node:fs'
import path from 'node:path'

const EVIDENCE = process.env.LOWPOLY_MCP_SETUP_EVIDENCE
const EXPECTED_APP = process.env.LOWPOLY_MCP_EXPECTED_APP

describe('bundled MCP setup command', function () {
  before(function () {
    if (!EVIDENCE) this.skip()
  })

  it('returns a verified space-safe executable argv', async () => {
    await browser.execute(() => {
      window.__mcpSetupResult = null
      const invoke = window.__TAURI__?.core?.invoke
      if (!invoke) {
        window.__mcpSetupResult = { ok: false, error: 'global Tauri invoke is unavailable' }
        return
      }
      invoke('mcp_setup_command').then(
        (value) => {
          window.__mcpSetupResult = { ok: true, value }
        },
        (error) => {
          window.__mcpSetupResult = { ok: false, error: String(error) }
        },
      )
    })
    const envelope = await browser.waitUntil(
      () => browser.execute(() => window.__mcpSetupResult),
      { timeout: 5000, interval: 50, timeoutMsg: 'mcp_setup_command did not respond' },
    )
    const result = envelope.value
    expect(envelope.ok).toBe(true)
    writeFileSync(EVIDENCE, `${JSON.stringify(result, null, 2)}\n`)
    expect(result.status).toBe('ready')
    expect(Array.isArray(result.args)).toBe(true)
    expect(result.args).toEqual([])
    expect(result.development).toBe(false)
    expect(result.executable.endsWith('/modler-mcp')).toBe(true)
    expect(result.executable.includes(' ')).toBe(true)
    if (EXPECTED_APP) {
      expect(result.executable).toBe(path.join(path.dirname(EXPECTED_APP), 'modler-mcp'))
    }
  })
})
