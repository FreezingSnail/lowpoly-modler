export type SidebarTab = 'parts' | 'animation' | 'agent'

export const SIDEBAR_TABS: readonly SidebarTab[] = ['parts', 'animation', 'agent']
export const WEB_SIDEBAR_TABS: readonly SidebarTab[] = ['parts', 'animation']

export function agentAttentionLabel(count: number): string {
  return count > 0 ? 'Agent, 1 pending request' : 'Agent'
}

export function resolveSidebarTabKey(
  key: string,
  current: SidebarTab,
  tabs: readonly SidebarTab[] = SIDEBAR_TABS,
): SidebarTab | null {
  const index = tabs.indexOf(current)
  if (index < 0) return null
  switch (key) {
    case 'Home':
      return tabs[0]
    case 'End':
      return tabs[tabs.length - 1]
    case 'ArrowLeft':
    case 'ArrowUp':
      return tabs[(index + tabs.length - 1) % tabs.length]
    case 'ArrowRight':
    case 'ArrowDown':
      return tabs[(index + 1) % tabs.length]
    default:
      return null
  }
}
