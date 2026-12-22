import { describe, expect, it } from 'vitest'
import {
  SIDEBAR_TAB_LABELS,
  SIDEBAR_TABS,
  WEB_SIDEBAR_TABS,
  agentAttentionLabel,
  resolveSidebarTabKey,
  sidebarAllowsAnimationTab,
  sidebarTabForWorkspaceSwitch,
} from './sidebarTabs'

describe('sidebar tabs', () => {
  it('keeps Parts and desktop-only Agent without the legacy Animation tab', () => {
    expect(SIDEBAR_TABS).toEqual(['parts', 'agent'])
    expect(WEB_SIDEBAR_TABS).toEqual(['parts'])
    expect(SIDEBAR_TAB_LABELS).toEqual({
      parts: 'Parts',
      agent: 'Agent',
    })
    expect(SIDEBAR_TABS).not.toContain('animation')
    expect(WEB_SIDEBAR_TABS).not.toContain('animation')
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

  it('keeps the current inspector tab across workspace switches including Agent', () => {
    expect(sidebarTabForWorkspaceSwitch('animate', 'parts')).toBe('parts')
    expect(sidebarTabForWorkspaceSwitch('animate', 'agent')).toBe('agent')
    expect(sidebarTabForWorkspaceSwitch('model', 'parts')).toBe('parts')
    expect(sidebarTabForWorkspaceSwitch('paint', 'parts')).toBe('parts')
    expect(sidebarTabForWorkspaceSwitch('render', 'parts')).toBe('parts')
    expect(sidebarTabForWorkspaceSwitch('model', 'agent')).toBe('agent')
    expect(sidebarTabForWorkspaceSwitch('paint', 'agent')).toBe('agent')
    expect(sidebarTabForWorkspaceSwitch('render', 'agent')).toBe('agent')
    for (const workspace of ['model', 'paint', 'animate', 'render'] as const) {
      expect(sidebarAllowsAnimationTab(workspace)).toBe(false)
    }
  })

  it('keeps the Agent attention label for pending requests', () => {
    expect(agentAttentionLabel(0)).toBe('Agent')
    expect(agentAttentionLabel(1)).toBe('Agent, 1 pending request')
  })
})
