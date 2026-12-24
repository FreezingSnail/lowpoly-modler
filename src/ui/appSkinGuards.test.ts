import { describe, expect, it } from 'vitest'
import { armDocument, boundArmDocument } from '../editor/partSkin.fixture'
import { EditorSession } from '../editor/session'
import type { SkinTopologyOperation } from '../editor/partSkin'
import { skinNodeBlockReason } from './appSkinGuards'

/** Mirror App.tsx call-site shape: guard first, session.apply only when allowed. */
function guardedApply(
  session: EditorSession,
  nodeIds: readonly string[],
  operation: SkinTopologyOperation,
): { applied: boolean; reason: string | null } {
  const reason = skinNodeBlockReason(session.document, nodeIds, operation)
  if (reason !== null) return { applied: false, reason }
  const applied = session.apply((doc) => ({
    ...doc,
    parts: doc.parts.map((p) => p.id === 'part-arm' ? { ...p, name: `${p.name}!` } : p),
  }))
  return { applied, reason }
}

const APP_CASES: Array<{ label: string; nodeIds: readonly string[]; operation: SkinTopologyOperation }> = [
  { label: 'transform start', nodeIds: ['part-arm'], operation: 'rest-move' },
  { label: 'transform field', nodeIds: ['part-arm'], operation: 'rest-move' },
  { label: 'pivot', nodeIds: ['part-arm'], operation: 'rest-move' },
  { label: 'join faces', nodeIds: ['part-arm'], operation: 'merge' },
  { label: 'drop', nodeIds: ['part-arm'], operation: 'rest-move' },
  { label: 'align', nodeIds: ['part-arm'], operation: 'rest-move' },
  { label: 'pull-face', nodeIds: ['part-arm'], operation: 'pull-face' },
]

describe('App skin guards (extracted skinNodeBlockReason)', () => {
  it.each(APP_CASES)('$label refuses skinned selection with no session mutation', ({ nodeIds, operation }) => {
    const session = new EditorSession(boundArmDocument())
    const before = session.document
    const { applied, reason } = guardedApply(session, nodeIds, operation)
    expect(reason).not.toBeNull()
    expect(applied).toBe(false)
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it.each(APP_CASES)('$label allows unskinned selection', ({ nodeIds, operation }) => {
    expect(skinNodeBlockReason(armDocument(), nodeIds, operation)).toBeNull()
    const session = new EditorSession(armDocument())
    const { applied, reason } = guardedApply(session, nodeIds, operation)
    expect(reason).toBeNull()
    expect(applied).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
  })

  it('group selection expands to skinned descendants (pivot on containing group)', () => {
    const bound = boundArmDocument()
    const parented = {
      ...bound,
      parts: bound.parts.map((p) => p.id === 'part-arm' ? { ...p, parentGroupId: 'g-shoulder' } : p),
    }
    expect(skinNodeBlockReason(parented, ['g-shoulder'], 'rest-move')).toMatch(/"part-arm"/)
    const plain = armDocument()
    const plainParented = {
      ...plain,
      parts: plain.parts.map((p) => p.id === 'part-arm' ? { ...p, parentGroupId: 'g-shoulder' } : p),
    }
    expect(skinNodeBlockReason(plainParented, ['g-shoulder'], 'rest-move')).toBeNull()
  })

  it('unknown / empty selections are allowed on both docs', () => {
    for (const doc of [armDocument(), boundArmDocument()]) {
      expect(skinNodeBlockReason(doc, [], 'rest-move')).toBeNull()
      expect(skinNodeBlockReason(doc, ['no-such-node'], 'rest-move')).toBeNull()
    }
  })
})
