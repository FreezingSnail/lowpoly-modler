import { afterEach, describe, expect, it, vi } from 'vitest'
import { isDesktopRuntime } from './runtime'

const tauriGlobal = globalThis as typeof globalThis & {
  isTauri?: boolean
}

afterEach(() => {
  delete tauriGlobal.isTauri
  vi.restoreAllMocks()
})

describe('isDesktopRuntime', () => {
  it('reports browser mode when the Tauri marker is absent', () => {
    expect(isDesktopRuntime()).toBe(false)
  })

  it('reports desktop mode when the Tauri marker is present', () => {
    tauriGlobal.isTauri = true
    expect(isDesktopRuntime()).toBe(true)
  })
})
