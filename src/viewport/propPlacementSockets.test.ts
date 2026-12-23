import { describe, expect, it } from 'vitest'
import { createProject } from '../editor/document'
import { buildProp } from '../editor/propCatalog'
import { planPropInsert } from '../editor/propInsert'
import { commitPropInsert } from '../editor/propInsert'
import { EditorSession } from '../editor/session'
import { planSocketFit } from '../scene/socketFit'
import { applyPropSocketAttachment, findPropSocketAttachments } from './propPlacementSockets'

describe('transient prop socket attachments', () => {
  it.each(['right-grip-hand', 'detailed-right-grip', 'detailed-left-support'])('fits %s to a handle using the shared socket pose', (hand) => {
    const base = buildProp('handle')
    const plan = planPropInsert(base, buildProp(hand), 'hand')
    const result = findPropSocketAttachments(plan)
    expect(result.unavailable).toEqual([])
    expect(result.attachments).toHaveLength(1)
    const attached = applyPropSocketAttachment(plan, result.attachments[0]!)
    const root = attached.document.groups.find((group) => group.id === attached.rootId)!
    expect(root.position).toEqual(result.attachments[0]!.plan.position)
    expect(root.rotation).toEqual(result.attachments[0]!.plan.rotation)
    expect(attached.base).toBe(base)
    expect(plan.document.groups.find((group) => group.id === plan.rootId)!.position)
      .not.toEqual(root.position)
  })

  it('commits an attached hand as one undoable prop insertion', () => {
    const base = buildProp('handle')
    const session = new EditorSession(base)
    const plan = planPropInsert(base, buildProp('right-grip-hand'), 'hand')
    const option = findPropSocketAttachments(plan).attachments[0]!
    commitPropInsert(session, applyPropSocketAttachment(plan, option))
    expect(session.document.parts).toHaveLength(base.parts.length + buildProp('right-grip-hand').parts.length)
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(base)
  })

  it('offers multiple matching targets for an explicit choice', () => {
    const first = planPropInsert(createProject(), buildProp('handle'), 'first')
    const second = planPropInsert(first.document, buildProp('handle'), 'second')
    const plan = planPropInsert(second.document, buildProp('left-support-hand'), 'hand')
    const matches = findPropSocketAttachments(plan).attachments
    expect(matches).toHaveLength(2)
    expect(new Set(matches.map((match) => match.targetSocketId)).size).toBe(2)
  })

  it('keeps incompatible, missing-hint, and locked targets out of attachment choices', () => {
    const axleBase = buildProp('wheel')
    const handPlan = planPropInsert(axleBase, buildProp('open-hand'), 'hand')
    const incompatible = findPropSocketAttachments(handPlan)
    expect(incompatible.attachments).toEqual([])
    expect(incompatible.unavailable.some((item) => item.message.includes('Does not match'))).toBe(true)

    const handle = buildProp('handle')
    const targetId = handle.parts[0]!.id
    const locked = planPropInsert(handle, buildProp('right-grip-hand'), 'hand')
    const blocked = findPropSocketAttachments(locked, new Set([targetId]))
    expect(blocked.attachments).toEqual([])
    expect(blocked.unavailable.some((item) => item.message === 'Target assembly is locked.')).toBe(true)
  })

  it('reports no candidates when the scene has no authored sockets', () => {
    const plan = planPropInsert(createProject(), buildProp('right-grip-hand'), 'hand')
    expect(findPropSocketAttachments(plan)).toEqual({attachments:[],unavailable:[]})
  })

  it('fits four wheels to the authored chassis corners without rescaling', () => {
    const chassis = buildProp('cart-chassis')
    const targets = chassis.groups.filter((group) => group.extras?.socket !== undefined)
    expect(targets).toHaveLength(4)
    let document = chassis
    for (const [index, target] of targets.entries()) {
      const plan = planPropInsert(document, buildProp('wheel'), `wheel-${index}`)
      const attachment = findPropSocketAttachments(plan).attachments
        .find((candidate) => candidate.targetSocketId === target.id)
      expect(attachment, target.name).toBeDefined()
      const attached = applyPropSocketAttachment(plan, attachment!)
      const result = planSocketFit(attached.document, {
        movingRootId: attached.rootId,
        movingSocketId: attachment!.movingSocketId,
        targetSocketId: target.id,
      })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.residual.distanceM).toBeLessThan(1e-6)
        expect(result.residual.angleDegrees).toBeLessThan(1e-4)
      }
      document = attached.document
    }
  })

  it('rejects stale moving or target socket references before building a preview', () => {
    const plan = planPropInsert(buildProp('handle'), buildProp('right-grip-hand'), 'hand')
    const attachment = findPropSocketAttachments(plan).attachments[0]!
    expect(() => applyPropSocketAttachment(plan, {...attachment, targetSocketId:'missing'}))
      .toThrow('Target socket is no longer available.')
    expect(() => applyPropSocketAttachment(plan, {...attachment, movingSocketId:'missing'}))
      .toThrow('Moving socket no longer exists.')
  })
})
