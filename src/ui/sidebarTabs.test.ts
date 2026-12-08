import { describe, expect, it } from 'vitest'
import {
  SIDEBAR_TABS,
  resolveSidebarTabKey,
} from './sidebarTabs'

describe('sidebar tabs', () => {
  it('starts with Parts and keeps Agent as the second view', () => {
    expect(SIDEBAR_TABS).toEqual(['parts', 'agent'])
  })

  it('moves forward and wraps with Right/Down', () => {
    expect(resolveSidebarTabKey('ArrowRight', 'parts')).toBe('agent')
    expect(resolveSidebarTabKey('ArrowDown', 'parts')).toBe('agent')
    expect(resolveSidebarTabKey('ArrowRight', 'agent')).toBe('parts')
    expect(resolveSidebarTabKey('ArrowDown', 'agent')).toBe('parts')
  })

  it('moves backward and wraps with Left/Up', () => {
    expect(resolveSidebarTabKey('ArrowLeft', 'agent')).toBe('parts')
    expect(resolveSidebarTabKey('ArrowUp', 'agent')).toBe('parts')
    expect(resolveSidebarTabKey('ArrowLeft', 'parts')).toBe('agent')
    expect(resolveSidebarTabKey('ArrowUp', 'parts')).toBe('agent')
  })

  it('jumps to the first and last tab with Home/End', () => {
    expect(resolveSidebarTabKey('Home', 'agent')).toBe('parts')
    expect(resolveSidebarTabKey('End', 'parts')).toBe('agent')
  })

  it('ignores keys outside the tab pattern', () => {
    expect(resolveSidebarTabKey('Enter', 'parts')).toBeNull()
    expect(resolveSidebarTabKey(' ', 'parts')).toBeNull()
    expect(resolveSidebarTabKey('Tab', 'parts')).toBeNull()
  })
})
