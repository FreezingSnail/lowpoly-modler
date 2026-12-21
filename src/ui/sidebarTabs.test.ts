import { describe, expect, it } from 'vitest'
import { SIDEBAR_TABS, WEB_SIDEBAR_TABS, resolveSidebarTabKey } from './sidebarTabs'

describe('sidebar tabs', () => {
  it('offers animation next to Parts on both platforms and keeps Agent desktop-only', () => {
    expect(SIDEBAR_TABS).toEqual(['parts', 'animation', 'agent'])
    expect(WEB_SIDEBAR_TABS).toEqual(['parts', 'animation'])
  })

  for (const tabs of [SIDEBAR_TABS, WEB_SIDEBAR_TABS]) {
    it(`wraps and jumps within ${tabs.join(', ')}`, () => {
      tabs.forEach((tab, index) => {
        for (const key of ['ArrowRight', 'ArrowDown']) {
          expect(resolveSidebarTabKey(key, tab, tabs)).toBe(tabs[(index + 1) % tabs.length])
        }
        for (const key of ['ArrowLeft', 'ArrowUp']) {
          expect(resolveSidebarTabKey(key, tab, tabs)).toBe(tabs[(index + tabs.length - 1) % tabs.length])
        }
        expect(resolveSidebarTabKey('Home', tab, tabs)).toBe('parts')
        expect(resolveSidebarTabKey('End', tab, tabs)).toBe(tabs[tabs.length - 1])
      })
    })
  }

  it('leaves activation and tabbing to native buttons', () => {
    for (const key of ['Enter', ' ', 'Tab']) {
      expect(resolveSidebarTabKey(key, 'parts')).toBeNull()
    }
  })
})
