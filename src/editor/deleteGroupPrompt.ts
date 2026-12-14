/**
 * Editor confirmation copy for a populated-group deletion.
 *
 * The counts come from the shared `deleteGroupInventory`, so the prompt and
 * the MCP `delete-group-preview` query describe the same descendant scope.
 * Keeping the decision behind a callback lets the editor use a native
 * confirm while tests exercise an explicit cancel without touching a
 * document or session.
 */

import type { DeleteGroupInventory } from './partEdits'

/** One sentence naming the parts, nested groups and tracks a delete removes. */
export function formatDeleteGroupImpact(
  groupName: string,
  inventory: DeleteGroupInventory,
): string {
  const nestedGroups = Math.max(0, inventory.groupIds.length - 1)
  return (
    `Delete "${groupName}" and its contents?\n\n` +
    `${inventory.partIds.length} ${
      inventory.partIds.length === 1 ? 'part' : 'parts'
    }, ${nestedGroups} nested ${
      nestedGroups === 1 ? 'group' : 'groups'
    } and ${inventory.trackCount} animation ${
      inventory.trackCount === 1 ? 'track' : 'tracks'
    } will be removed.\n\nCmd/Ctrl+Z to undo.`
  )
}

/** Ask for confirmation; false means the caller must leave the document alone. */
export function confirmDeleteGroupImpact(
  groupName: string,
  inventory: DeleteGroupInventory,
  confirm: (message: string) => boolean,
): boolean {
  return confirm(formatDeleteGroupImpact(groupName, inventory))
}
