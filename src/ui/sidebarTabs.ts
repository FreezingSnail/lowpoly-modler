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

/**
 * Actionable requests that live behind the Agent tab.
 *
 * The Agent body stays mounted while Parts is visible, so these flags come
 * from the panels' live client snapshots and let the tab strip advertise work
 * without stealing the editor view.
 */
export interface AgentAttention {
  permission: boolean
  access: boolean
}

export function agentAttentionCount(attention: AgentAttention): number {
  return (attention.permission ? 1 : 0) + (attention.access ? 1 : 0)
}

export function agentAttentionLabel(count: number): string {
  if (count <= 0) {
    return ''
  }
  return `${count} pending request${count === 1 ? '' : 's'}`
}

/**
 * Resolve an arrow/Home/End key to the tab that should receive focus.
 *
 * Selection follows focus (the ARIA tabs pattern), so the caller both selects
 * the returned tab and focuses its button. Keys outside the tab pattern return
 * null and are left for the browser.
 */
export function resolveSidebarTabKey(
  key: string,
  current: SidebarTab,
): SidebarTab | null {
  const index = SIDEBAR_TABS.indexOf(current)
  if (index < 0) {
    return null
  }

  switch (key) {
    case 'ArrowLeft':
    case 'ArrowUp':
      return SIDEBAR_TABS[(index - 1 + SIDEBAR_TABS.length) % SIDEBAR_TABS.length]
    case 'ArrowRight':
    case 'ArrowDown':
      return SIDEBAR_TABS[(index + 1) % SIDEBAR_TABS.length]
    case 'Home':
      return SIDEBAR_TABS[0]
    case 'End':
      return SIDEBAR_TABS[SIDEBAR_TABS.length - 1]
    default:
      return null
  }
}
