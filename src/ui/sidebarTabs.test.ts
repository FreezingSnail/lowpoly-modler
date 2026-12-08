import { describe, expect, it } from 'vitest'
import {
  SIDEBAR_TABS,
  agentAttentionCount,
  agentAttentionLabel,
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

  it('counts actionable Agent requests for the tab badge', () => {
    expect(agentAttentionCount({ permission: false, access: false })).toBe(0)
    expect(agentAttentionCount({ permission: true, access: false })).toBe(1)
    expect(agentAttentionCount({ permission: false, access: true })).toBe(1)
    expect(agentAttentionCount({ permission: true, access: true })).toBe(2)
    expect(agentAttentionLabel(0)).toBe('')
    expect(agentAttentionLabel(1)).toBe('1 pending request')
    expect(agentAttentionLabel(2)).toBe('2 pending requests')
  })
})
