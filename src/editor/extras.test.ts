import { describe, expect, it } from 'vitest'
import {
  createPrimitivePart,
} from './primitives'
import { duplicatePart, mirrorGroup } from './copyPart'
import {
  createGroup,
  createProject,
  validateProjectDocument,
  type GroupRecord,
  type JsonRecord,
  type PartRecord,
} from './document'

/**
 * B3 (lowpoly-modler-opi.3): bounded validated JSON extras on nodes and
 * the project asset contract. Limits: depth ≤ 8 (root record = 1),
 * ≤16 KiB UTF-8 per record, ≤256 KiB project total.
 */

describe('extras validation', () => {
  const docWith = (extras: unknown): ReturnType<typeof validateProjectDocument> => {
    const part = createPrimitivePart({ id: 'p1', name: 'P1', kind: 'box' })
    const withExtras: PartRecord = { ...part, extras: extras as JsonRecord }
    return validateProjectDocument(createProject({ id: 'px', name: 'X', parts: [withExtras] }))
  }

  it('accepts nested arrays, false, zero, null and strings', () => {
    const issues = docWith({
      steeringWheel: true,
      enabled: false,
      count: 0,
      label: null,
      groundContacts: [[0, 0, 0], [1.5, 0, -2]],
      nested: { deep: { values: [false, 0, 'x'] } },
    })
    expect(issues).toEqual([])
  })

  it('depth 8 passes, depth 9 rejects', () => {
    const nest = (depth: number): JsonRecord => {
      let value: JsonRecord = { leaf: 1 }
      for (let i = 1; i < depth; i += 1) value = { level: value }
      return value
    }
    expect(docWith(nest(8))).toEqual([])
    const issues = docWith(nest(9))
    expect(issues.some((i) => i.message.includes('depth'))).toBe(true)
  })

  it('rejects arrays/objects roots that are not records, and non-plain values', () => {
    expect(docWith([1, 2]).some((i) => i.path.includes('extras'))).toBe(true)
    expect(docWith(null).length).toBeGreaterThan(0)
    expect(docWith({ when: undefined }).length).toBeGreaterThan(0)
    expect(docWith({ fn: () => 1 }).length).toBeGreaterThan(0)
    expect(docWith({ big: 10n }).length).toBeGreaterThan(0)
  })

  it('rejects non-finite numbers and circular references', () => {
    expect(docWith({ v: Number.NaN }).length).toBeGreaterThan(0)
    expect(docWith({ v: Number.POSITIVE_INFINITY }).length).toBeGreaterThan(0)
    const circular: Record<string, unknown> = { name: 'loop' }
    circular.self = circular
    expect(docWith(circular).length).toBeGreaterThan(0)
  })

  it('rejects unsafe keys at any depth', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const issues = docWith({ outer: { [key]: 1 } })
      expect(issues.some((i) => i.message.includes(key)), key).toBe(true)
    }
    expect(docWith({ constructorName: 'ok' })).toEqual([])
  })

  it('enforces 16 KiB per record', () => {
    expect(docWith({ data: 'x'.repeat(16 * 1024 - 32) })).toEqual([])
    const issues = docWith({ data: 'x'.repeat(16 * 1024) })
    expect(issues.some((i) => i.message.includes('16'))).toBe(true)
  })

  it('enforces 256 KiB project total across asset + nodes', () => {
    const big: JsonRecord = { data: 'x'.repeat(15 * 1024) }
    const parts = Array.from({ length: 20 }, (_, i) => {
      const part = createPrimitivePart({ id: `pb${i}`, name: `PB${i}`, kind: 'box' })
      return { ...part, extras: big } as PartRecord
    })
    const document = createProject({ id: 'pbig', name: 'Big', parts })
    const issues = validateProjectDocument(document)
    expect(issues.some((i) => i.message.includes('256'))).toBe(true)
  })

  it('absent extras validate clean (old documents)', () => {
    const part = createPrimitivePart({ id: 'p1', name: 'P1', kind: 'box' })
    expect(validateProjectDocument(createProject({ parts: [part] }))).toEqual([])
  })
})

describe('extras copy independence', () => {
  it('duplicatePart deep-clones extras (mutation does not leak)', () => {
    const part = createPrimitivePart({ id: 'src', name: 'Src', kind: 'box' })
    const withExtras: PartRecord = {
      ...part,
      extras: { nested: { values: [1, 2, 3] }, flag: true },
    }
    const document = createProject({ id: 'pdup', name: 'Dup', parts: [withExtras] })
    const result = duplicatePart(document, 'src', { id: 'copy' })
    const copy = result.document.parts.find((p) => p.id === 'copy')!
    expect(copy.extras).toEqual(withExtras.extras)
    expect(copy.extras).not.toBe(withExtras.extras)
    ;(copy.extras!.nested as { values: number[] }).values.push(99)
    expect((withExtras.extras!.nested as { values: number[] }).values).toEqual([1, 2, 3])
  })

  it('mirrorGroup deep-clones group and part extras', () => {
    const group: GroupRecord = {
      ...createGroup({ id: 'g1', name: 'G1' }),
      extras: { trailerPivot: { x: 0 } },
    }
    const part: PartRecord = {
      ...createPrimitivePart({ id: 'mp', name: 'MP', kind: 'box', parentGroupId: 'g1' }),
      extras: { steeringWheel: false },
    }
    const document = createProject({ id: 'pmir', name: 'Mir', groups: [group], parts: [part] })
    const result = mirrorGroup(document, 'g1', 'x', {
      idBySourceId: new Map([
        ['g1', 'g1-mirror'],
        ['mp', 'mp-mirror'],
      ]),
    })
    const copiedGroup = result.document.groups.find((g) => g.id !== 'g1')!
    const copiedPart = result.document.parts.find((p) => p.id !== 'mp')!
    expect(copiedGroup.extras).toEqual({ trailerPivot: { x: 0 } })
    expect(copiedGroup.extras).not.toBe(group.extras)
    expect(copiedPart.extras).toEqual({ steeringWheel: false })
    expect(copiedPart.extras).not.toBe(part.extras)
    ;(copiedPart.extras!.steeringWheel as boolean) = true
    expect(part.extras!.steeringWheel).toBe(false)
  })
})
