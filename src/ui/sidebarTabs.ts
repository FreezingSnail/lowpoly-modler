import type { Workspace } from './workspaceState'

export type SidebarTab = 'parts' | 'agent'

export const SIDEBAR_TABS: readonly SidebarTab[] = ['parts', 'agent']
export const WEB_SIDEBAR_TABS: readonly SidebarTab[] = ['parts']

/** Visible inspector tab labels; shared by the tab strip and probes. */
export const SIDEBAR_TAB_LABELS: Readonly<Record<SidebarTab, string>> = {
  parts: 'Parts',
  agent: 'Agent',
}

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

/**
 * Which inspector tab a workspace switch keeps visible. Animate owns the
 * lower timeline dock and shows rig/key controls beside the Parts tree, so
 * no workspace needs the legacy Animation sidebar tab. Agent stays selected
 * if it was already open; otherwise Parts returns.
 */
export function sidebarTabForWorkspaceSwitch(
  workspace: Workspace,
  current: SidebarTab,
): SidebarTab {
  void workspace
  return current
}

/**
 * Legacy compatibility for the removed Animation sidebar tab. Animate now
 * owns the lower timeline dock, so no workspace exposes that tab.
 */
export function sidebarAllowsAnimationTab(workspace: Workspace): boolean {
  void workspace
  return false
}
