/**
 * Desktop sidebar tab model.
 *
 * The sidebar keeps both tab bodies mounted so switching views preserves the
 * Parts scroll position and the Agent session state (draft, transcript,
 * active ACP process). Only the tab strip is desktop-only; the browser layout
 * keeps its single scrolling sidebar plus Bridge access.
 */

export type SidebarTab = 'parts' | 'agent'

export const SIDEBAR_TABS: readonly SidebarTab[] = ['parts', 'agent']

export function agentAttentionLabel(count: number): string {
  return count > 0 ? 'Agent, 1 pending request' : 'Agent'
}

export function resolveSidebarTabKey(key: string, current: SidebarTab): SidebarTab | null {
  switch (key) {
    case 'Home':
      return SIDEBAR_TABS[0]
    case 'End':
      return SIDEBAR_TABS[SIDEBAR_TABS.length - 1]
    case 'ArrowLeft':
    case 'ArrowUp':
    case 'ArrowRight':
    case 'ArrowDown':
      return current === 'parts' ? 'agent' : 'parts'
    default:
      return null
  }
}
