import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { decode as officialDecode, encode as officialEncode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'

import {
  FACE_ALLOWED_COLUMNS,
  PART_ALLOWED_COLUMNS,
  SUMMARY_GROUP_COLUMNS,
  TOON_ADAPTER_VERSION,
  TOON_CODEC_VERSION,
  TOON_COLOR_LABEL,
  TOON_KEEP_REASONS,
  TOON_LABEL,
  TOON_MAX_CANONICAL_BYTES,
  TOON_MIN_ROWS,
  TOON_SPEC_VERSION,
  decodeProjectedInspection,
  projectInspection,
  structuralEqual,
} from './toon-adapter.mjs'

const SPEC_ROOT = fileURLToPath(
  new URL('../../node_modules/@toon-format/spec/', import.meta.url),
)
const TOON_PACKAGE_ROOT = fileURLToPath(
  new URL('../../node_modules/@toon-format/toon/', import.meta.url),
)

function summaryCanonical(rows, extra = {}) {
  return {
    kind: 'summary',
    revision: 7,
    projectName: 'Synthetic Heliograph',
    generation: 'generation-a',
    selection: { partCount: 0, groupCount: rows.length, faceCount: 0 },
    totals: {
      partCount: 12,
      groupCount: rows.length,
      faceCount: 30,
      paintableFaceCount: 20,
      clipCount: 2,
      materialCount: 1,
    },
    groups: rows,
    nextCursor: null,
    ...extra,
  }
}

function partsCanonical(rows, extra = {}) {
  return {
    kind: 'parts',
    revision: 7,
    scope: { groupId: null, partId: null, includeDescendants: false },
    items: rows,
    nextCursor: null,
    ...extra,
  }
}

function facesCanonical(rows, extra = {}) {
  return {
    kind: 'faces',
    revision: 7,
    scope: { groupId: null, partId: null, includeDescendants: false },
    items: rows,
    nextCursor: null,
    ...extra,
  }
}

function groupRows(count = 4) {
  return Array.from({ length: count }, (_, index) => ({
    groupId: `group-${index}`,
    parentGroupId: index === 0 ? null : `group-${index - 1}`,
    partCount: index + 1,
    groupCount: index,
    faceCount: index * 2,
    paintableFaceCount: index,
  }))
}

function partRows(count = 4) {
  return Array.from({ length: count }, (_, index) => ({
    id: `part-${index}`,
    name: `Part ${index}`,
    parentGroupId: index === 0 ? null : `group-${index % 2}`,
  }))
}

function faceRows(count = 6) {
  return Array.from({ length: count }, (_, index) => ({
    id: `part-b3d25cde-face-${index}`,
    partId: 'part-b3d25cde-7422-40cf-bf00-fa82660ba1cb',
    baseColor: [10 + index, 20 + index, 30 + index, 255 - index],
  }))
}

function originalText(value) {
  return JSON.stringify(value)
}

function chosenText(original, decision) {
  return decision.action === 'replace' ? decision.text : original
}

describe('pinned official TOON 4.4 codec and spec fixtures', () => {
  it('pins the official package and spec versions', () => {
    const toonPackage = JSON.parse(
      readFileSync(`${TOON_PACKAGE_ROOT}package.json`, 'utf8'),
    )
    const specPackage = JSON.parse(
      readFileSync(`${SPEC_ROOT}package.json`, 'utf8'),
    )
    expect(toonPackage.version).toBe('4.4.0')
    expect(specPackage.version).toBe('4.4.0')
    expect(TOON_CODEC_VERSION).toBe('4.4.0')
    expect(TOON_SPEC_VERSION).toBe('4.4')
    expect(TOON_ADAPTER_VERSION).toBe('toon-adapter-c5-v1')
  })

  it('decodes every valid provided spec fixture and re-encodes losslessly', () => {
    const validDir = `${SPEC_ROOT}examples/valid/`
    const files = readdirSync(validDir).filter((name) => name.endsWith('.toon'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const text = readFileSync(`${validDir}${file}`, 'utf8')
      const value = officialDecode(text, { strict: true })
      const reencoded = officialEncode(value)
      expect(structuralEqual(officialDecode(reencoded, { strict: true }), value)).toBe(
        true,
      )
    }
  })

  it('rejects every invalid provided spec fixture in strict mode', () => {
    const invalidDir = `${SPEC_ROOT}examples/invalid/`
    const files = readdirSync(invalidDir).filter((name) => name.endsWith('.toon'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const text = readFileSync(`${invalidDir}${file}`, 'utf8')
      expect(() => officialDecode(text, { strict: true })).toThrow()
    }
  })

  it('matches every official conversion fixture including nested field groups', () => {
    const conversionsDir = `${SPEC_ROOT}examples/conversions/`
    const jsonFiles = readdirSync(conversionsDir).filter((name) =>
      name.endsWith('.json'),
    )
    expect(jsonFiles).toContain('nested-field-groups.json')
    for (const jsonFile of jsonFiles) {
      const base = jsonFile.replace(/\.json$/, '')
      const expected = JSON.parse(
        readFileSync(`${conversionsDir}${jsonFile}`, 'utf8'),
      )
      const toonText = readFileSync(`${conversionsDir}${base}.toon`, 'utf8')
      expect(
        structuralEqual(officialDecode(toonText, { strict: true }), expected),
      ).toBe(true)
      const encoded = officialEncode(expected).trimEnd()
      expect(
        structuralEqual(officialDecode(encoded, { strict: true }), expected),
      ).toBe(true)
      if (base === 'nested-field-groups') {
        expect(encoded).toContain(
          'orders[3]{id,customer{name,country},total}:',
        )
      }
    }
  })

  it('uses official nested-field groups for adapter transforms and color rows', () => {
    const rows = Array.from({ length: 6 }, (_, index) => ({
      id: `part-b3d25cde-transform-${index}`,
      name: `Transform row ${index}`,
      position: { x: index, y: index + 0.25, z: index === 0 ? 0 : -index },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    }))
    const canonical = partsCanonical(rows)
    const original = originalText(canonical)
    const decision = projectInspection('parts', canonical, original, {
      allowedColumns: ['name', 'position', 'rotation', 'scale', 'pivot'],
    })
    expect(decision.action).toBe('replace')
    expect(decision.text.split('\n')[0]).toBe(TOON_LABEL)
    expect(decision.text).toContain('position{x,y,z}')
    expect(decision.text).toContain('rotation{x,y,z,w}')
    expect(
      structuralEqual(decodeProjectedInspection('parts', decision.text), canonical),
    ).toBe(true)

    const colors = facesCanonical(faceRows(6))
    const colorOriginal = originalText(colors)
    const colorDecision = projectInspection('faces', colors, colorOriginal, {
      allowedColumns: ['baseColor'],
    })
    expect(colorDecision.action).toBe('replace')
    expect(colorDecision.text.split('\n')[0]).toBe(TOON_COLOR_LABEL)
    expect(colorDecision.text).toContain('baseColor{r,g,b,a}')
    expect(
      structuralEqual(
        decodeProjectedInspection('faces', colorDecision.text),
        colors,
      ),
    ).toBe(true)
  })
})

describe('pure guarded TOON adapter', () => {
  it('replaces eligible summary group pages and preserves all metadata and order', () => {
    const rows = groupRows(4)
    const canonical = summaryCanonical(rows)
    const original = originalText(canonical)
    const decision = projectInspection('summary', canonical, original)
    expect(decision).toMatchObject({
      action: 'replace',
      inputBytes: Buffer.byteLength(original, 'utf8'),
    })
    expect(decision.outputBytes).toBe(Buffer.byteLength(decision.text, 'utf8'))
    expect(decision.inputBytes - decision.outputBytes).toBeGreaterThanOrEqual(64)
    expect(decision.text.split('\n')[0]).toBe(TOON_LABEL)
    expect(decision.text).not.toContain('baseColor fields')
    const decoded = decodeProjectedInspection('summary', decision.text)
    expect(structuralEqual(decoded, canonical)).toBe(true)
    expect(Object.keys(decoded)).toEqual(Object.keys(canonical))
    expect(decoded.groups.map((row) => row.groupId)).toEqual(
      rows.map((row) => row.groupId),
    )
    expect(decoded.nextCursor).toBeNull()
  })

  it('preserves numeric-looking ids and string literals as data', () => {
    const rows = [
      { id: '001', name: 'null', parentGroupId: null },
      { id: '1e3', name: 'true', parentGroupId: '007' },
      { id: '0', name: 'false', parentGroupId: '000' },
      { id: '9007199254740993', name: '12345', parentGroupId: '1.0' },
    ]
    const canonical = partsCanonical(rows)
    const original = originalText(canonical)
    const decision = projectInspection('parts', canonical, original, {
      allowedColumns: ['name', 'parentGroupId'],
    })
    expect(decision.action).toBe('replace')
    const decoded = decodeProjectedInspection('parts', decision.text)
    expect(structuralEqual(decoded, canonical)).toBe(true)
    for (let index = 0; index < rows.length; index += 1) {
      expect(typeof decoded.items[index].id).toBe('string')
      expect(decoded.items[index].id).toBe(rows[index].id)
      expect(decoded.items[index].name).toBe(rows[index].name)
    }
  })

  it('keeps control characters, delimiters, Unicode and quotes exact as data', () => {
    const rows = [
      {
        id: 'face-control-0',
        partId: 'part-delimiters',
        materialId: 'line\u0000nul\u0007bell\nnew\r\tback\\quote"',
      },
      {
        id: 'face-control-1',
        partId: 'part-delimiters',
        materialId: 'comma,pipe|tab\tcolon:brace{}bracket[] # comment',
      },
      {
        id: 'face-control-2',
        partId: 'part-delimiters',
        materialId: '日本語 😀 é — Δ',
      },
      {
        id: 'face-control-3',
        partId: 'part-delimiters',
        materialId: 'null',
      },
      {
        id: 'face-control-4',
        partId: 'part-delimiters',
        materialId: '- item: not markup',
      },
      {
        id: 'face-control-5',
        partId: 'part-delimiters',
        materialId: '001',
      },
    ]
    const canonical = facesCanonical(rows)
    const original = originalText(canonical)
    const decision = projectInspection('faces', canonical, original, {
      allowedColumns: ['materialId'],
    })
    expect(decision.action).toBe('replace')
    expect(decision.text.split('\n')[0]).toBe(TOON_LABEL)
    const decoded = decodeProjectedInspection('faces', decision.text)
    expect(structuralEqual(decoded, canonical)).toBe(true)
    expect(decoded.items.map((row) => row.materialId)).toEqual(
      rows.map((row) => row.materialId),
    )
  })

  it('preserves null versus absent fields without adding columns', () => {
    const withNull = partsCanonical([
      { id: 'part-a', name: 'Alpha', parentGroupId: null },
      { id: 'part-b', name: 'Beta', parentGroupId: null },
      { id: 'part-c', name: 'Gamma', parentGroupId: null },
      { id: 'part-d', name: 'Delta', parentGroupId: null },
    ])
    const nullOriginal = originalText(withNull)
    const nullDecision = projectInspection('parts', withNull, nullOriginal, {
      allowedColumns: ['name', 'parentGroupId'],
    })
    expect(nullDecision.action).toBe('replace')
    const nullDecoded = decodeProjectedInspection('parts', nullDecision.text)
    expect(structuralEqual(nullDecoded, withNull)).toBe(true)
    expect(nullDecoded.items.every((row) => row.parentGroupId === null)).toBe(true)

    const absent = partsCanonical([
      { id: 'part-alpha', name: 'Alpha' },
      { id: 'part-beta', name: 'Beta' },
      { id: 'part-gamma', name: 'Gamma' },
      { id: 'part-delta', name: 'Delta' },
      { id: 'part-epsilon', name: 'Epsilon' },
      { id: 'part-zeta', name: 'Zeta' },
    ])
    const absentOriginal = originalText(absent)
    const absentDecision = projectInspection('parts', absent, absentOriginal, {
      allowedColumns: ['name'],
    })
    expect(absentDecision.action).toBe('replace')
    const absentDecoded = decodeProjectedInspection('parts', absentDecision.text)
    expect(structuralEqual(absentDecoded, absent)).toBe(true)
    expect(
      absentDecoded.items.every(
        (row) => !Object.prototype.hasOwnProperty.call(row, 'parentGroupId'),
      ),
    ).toBe(true)

    const mixed = partsCanonical([
      { id: 'part-alpha', name: 'Alpha', parentGroupId: null },
      { id: 'part-beta', name: 'Beta' },
      { id: 'part-gamma', name: 'Gamma', parentGroupId: null },
      { id: 'part-delta', name: 'Delta', parentGroupId: null },
      { id: 'part-epsilon', name: 'Epsilon', parentGroupId: null },
      { id: 'part-zeta', name: 'Zeta', parentGroupId: null },
    ])
    const mixedOriginal = originalText(mixed)
    const mixedDecision = projectInspection('parts', mixed, mixedOriginal, {
      allowedColumns: ['name', 'parentGroupId'],
    })
    expect(mixedDecision).toEqual({ action: 'keep', reason: 'non-uniform-rows' })
    expect(chosenText(mixedOriginal, mixedDecision)).toBe(mixedOriginal)
  })

  it('preserves exact nested transform values including round-off', () => {
    const rows = Array.from({ length: 4 }, (_, index) => ({
      id: `part-render-${index}`,
      name: `Mesh ${index}`,
      position: {
        x: 0.1 + 0.2,
        y: 1.2345678901234567,
        z: index === 1 ? 1e-7 : -0.00000123,
      },
      rotation: {
        x: 0.1234567890123457,
        y: -0.3333333333333333,
        z: 0.0000000000000001,
        w: 0.5,
      },
      scale: { x: 1.0000001, y: 2, z: 0.30000000000000004 },
      pivot: { x: 0, y: 0, z: 0 },
    }))
    const canonical = partsCanonical(rows)
    const original = originalText(canonical)
    const decision = projectInspection('parts', canonical, original, {
      allowedColumns: ['name', 'position', 'rotation', 'scale', 'pivot'],
    })
    expect(decision.action).toBe('replace')
    const decoded = decodeProjectedInspection('parts', decision.text)
    expect(structuralEqual(decoded, canonical)).toBe(true)
    expect(decoded.items[0].position.x).toBe(0.1 + 0.2)
    expect(decoded.items[1].rotation.x).toBe(0.1234567890123457)

    const unsafe = partsCanonical(
      Array.from({ length: 4 }, (_, index) => ({
        id: `part-unsafe-${index}`,
        name: 'Unsafe',
        position: { x: 9007199254740992, y: index, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      })),
    )
    const unsafeOriginal = originalText(unsafe)
    const unsafeDecision = projectInspection('parts', unsafe, unsafeOriginal, {
      allowedColumns: ['name', 'position', 'rotation', 'scale', 'pivot'],
    })
    expect(unsafeDecision).toEqual({ action: 'keep', reason: 'invalid-number' })
    expect(chosenText(unsafeOriginal, unsafeDecision)).toBe(unsafeOriginal)
  })

  it('maps face baseColor RGBA arrays to ordered named components and back', () => {
    const rows = faceRows(6)
    const canonical = facesCanonical(rows)
    const original = originalText(canonical)
    const decision = projectInspection('faces', canonical, original, {
      allowedColumns: ['baseColor'],
    })
    expect(decision.action).toBe('replace')
    expect(decision.text.split('\n')[0]).toBe(TOON_COLOR_LABEL)
    expect(decision.text).toContain('baseColor{r,g,b,a}')
    const body = decision.text.slice(decision.text.indexOf('\n') + 1)
    const mapped = officialDecode(body, { strict: true })
    expect(mapped.items[0].baseColor).toEqual({ r: 10, g: 20, b: 30, a: 255 })
    expect(Object.keys(mapped.items[0].baseColor)).toEqual(['r', 'g', 'b', 'a'])
    const decoded = decodeProjectedInspection('faces', decision.text)
    expect(structuralEqual(decoded, canonical)).toBe(true)
    expect(decoded.items[0].baseColor).toEqual([10, 20, 30, 255])
  })

  it('omits the RGBA hint when face color projection is not used', () => {
    const rows = Array.from({ length: 6 }, (_, index) => ({
      id: `part-b3d25cde-face-${index}`,
      partId: 'part-b3d25cde-7422-40cf-bf00-fa82660ba1cb',
      textureId: index % 2 === 0 ? null : 'project-atlas',
      paintable: index % 2 === 0,
      materialId: index % 3 === 0 ? 'mat-1' : null,
    }))
    const canonical = facesCanonical(rows)
    const original = originalText(canonical)
    const decision = projectInspection('faces', canonical, original, {
      allowedColumns: ['textureId', 'paintable', 'materialId'],
    })
    expect(decision.action).toBe('replace')
    expect(decision.text.split('\n')[0]).toBe(TOON_LABEL)
    expect(decision.text).not.toContain('RGBA')
    expect(
      structuralEqual(decodeProjectedInspection('faces', decision.text), canonical),
    ).toBe(true)
  })

  it('rejects partial, mixed and invalid baseColor rows unchanged', () => {
    const validRows = faceRows(6)
    const invalidCases = [
      validRows.map((row, index) =>
        index === 0 ? { ...row, baseColor: row.baseColor.slice(0, 3) } : row,
      ),
      validRows.map((row, index) =>
        index === 1 ? { ...row, baseColor: [...row.baseColor, 1] } : row,
      ),
      validRows.map((row, index) =>
        index === 2 ? { ...row, baseColor: [1.5, 2, 3, 4] } : row,
      ),
      validRows.map((row, index) =>
        index === 2 ? { ...row, baseColor: [-1, 2, 3, 4] } : row,
      ),
      validRows.map((row, index) =>
        index === 2 ? { ...row, baseColor: [1, 2, 3, 256] } : row,
      ),
      validRows.map((row, index) =>
        index === 2 ? { ...row, baseColor: null } : row,
      ),
      validRows.map((row, index) =>
        index === 2 ? { ...row, baseColor: 'rgba' } : row,
      ),
      validRows.map((row, index) => {
        if (index !== 2) return row
        const { baseColor: _removed, ...rest } = row
        return rest
      }),
    ]
    for (const rows of invalidCases) {
      const canonical = facesCanonical(rows)
      const original = originalText(canonical)
      const decision = projectInspection('faces', canonical, original, {
        allowedColumns: ['baseColor'],
      })
      expect(decision.action).toBe('keep')
      expect(TOON_KEEP_REASONS).toContain(decision.reason)
      expect(chosenText(original, decision)).toBe(original)
    }
  })

  it('keeps pages with fewer than four rows empty or singleton unchanged', () => {
    for (const count of [0, 1, 3]) {
      const canonical = partsCanonical(partRows(count))
      const original = originalText(canonical)
      const decision = projectInspection('parts', canonical, original, {
        allowedColumns: ['name', 'parentGroupId'],
      })
      expect(decision).toEqual({ action: 'keep', reason: 'too-few-rows' })
      expect(chosenText(original, decision)).toBe(original)
    }
    const summaryThree = summaryCanonical(groupRows(3))
    const summaryOriginal = originalText(summaryThree)
    expect(
      projectInspection('summary', summaryThree, summaryOriginal),
    ).toEqual({ action: 'keep', reason: 'too-few-rows' })
  })

  it('applies the byte and ratio savings floor including the label', () => {
    const idsOnly = partsCanonical(
      Array.from({ length: 4 }, (_, index) => ({ id: `p${index}` })),
    )
    const idsOriginal = originalText(idsOnly)
    const idsDecision = projectInspection('parts', idsOnly, idsOriginal, {
      allowedColumns: [],
    })
    expect(idsDecision).toEqual({
      action: 'keep',
      reason: 'insufficient-savings',
    })
    expect(chosenText(idsOriginal, idsDecision)).toBe(idsOriginal)

    const canonical = partsCanonical(partRows(4))
    const canonicalOriginal = originalText(canonical)
    const decision = projectInspection('parts', canonical, canonicalOriginal, {
      allowedColumns: ['name', 'parentGroupId'],
    })
    expect(decision.action).toBe('replace')
    const savings = decision.inputBytes - decision.outputBytes
    expect(savings).toBeGreaterThanOrEqual(64)
    expect(savings).toBeGreaterThanOrEqual(0.1 * decision.inputBytes)

    // Long row payloads keep byte savings small relative to the whole page,
    // so the 10% floor rejects a candidate that still saves more than 64 bytes.
    const longRows = Array.from({ length: 4 }, (_, index) => ({
      id: `part-b3d25cde-long-${index}`,
      name: `${String(index).repeat(1200)}-${index}`,
      parentGroupId: null,
    }))
    const longCanonical = partsCanonical(longRows)
    const longOriginal = originalText(longCanonical)
    const longDecision = projectInspection(
      'parts',
      longCanonical,
      longOriginal,
      { allowedColumns: ['name', 'parentGroupId'] },
    )
    expect(longDecision).toEqual({
      action: 'keep',
      reason: 'insufficient-savings',
    })
    expect(chosenText(longOriginal, longDecision)).toBe(longOriginal)
  })

  it('handles an oversized first row without truncation and rejects oversized input', () => {
    const longName = `first-row-${'x'.repeat(5000)}`
    const rows = [
      { id: 'part-long-0', name: longName, parentGroupId: null },
      { id: 'part-long-1', name: 'Short 1', parentGroupId: null },
      { id: 'part-long-2', name: 'Short 2', parentGroupId: null },
      { id: 'part-long-3', name: 'Short 3', parentGroupId: null },
    ]
    const canonical = partsCanonical(rows)
    const original = originalText(canonical)
    const decision = projectInspection('parts', canonical, original, {
      allowedColumns: ['name', 'parentGroupId'],
    })
    if (decision.action === 'replace') {
      expect(decision.outputBytes).toBe(Buffer.byteLength(decision.text, 'utf8'))
      const decoded = decodeProjectedInspection('parts', decision.text)
      expect(structuralEqual(decoded, canonical)).toBe(true)
      expect(decoded.items[0].name).toBe(longName)
      expect(decoded.items[0].name.length).toBe(longName.length)
    } else {
      expect(decision).toEqual({
        action: 'keep',
        reason: 'insufficient-savings',
      })
      expect(chosenText(original, decision)).toBe(original)
    }

    const oversized = partsCanonical([
      {
        id: 'part-huge',
        name: 'y'.repeat(TOON_MAX_CANONICAL_BYTES + 100),
        parentGroupId: null,
      },
      { id: 'part-huge-1', name: 'a', parentGroupId: null },
      { id: 'part-huge-2', name: 'b', parentGroupId: null },
      { id: 'part-huge-3', name: 'c', parentGroupId: null },
    ])
    const oversizedOriginal = originalText(oversized)
    const oversizedDecision = projectInspection(
      'parts',
      oversized,
      oversizedOriginal,
      { allowedColumns: ['name', 'parentGroupId'] },
    )
    expect(oversizedDecision).toEqual({
      action: 'keep',
      reason: 'input-too-large',
    })
    expect(chosenText(oversizedOriginal, oversizedDecision)).toBe(
      oversizedOriginal,
    )
  })

  it('passes unsupported, malformed and corrupt inputs through unchanged', () => {
    const canonical = partsCanonical(partRows(4))
    const original = originalText(canonical)
    const cases = [
      {
        kind: 'clips',
        canonical,
        original,
        options: {},
        reason: 'unsupported-kind',
      },
      {
        kind: 'parts',
        canonical: null,
        original,
        options: {},
        reason: 'unsupported-shape',
      },
      {
        kind: 'parts',
        canonical: { ...canonical, extra: true },
        original,
        options: {},
        reason: 'unsupported-shape',
      },
      {
        kind: 'parts',
        canonical: { ...canonical, kind: 'faces' },
        original,
        options: {},
        reason: 'unsupported-shape',
      },
      {
        kind: 'parts',
        canonical: {
          ...canonical,
          scope: { groupId: 'g', partId: 'p', includeDescendants: false },
        },
        original,
        options: {},
        reason: 'unsupported-shape',
      },
      {
        kind: 'parts',
        canonical: {
          ...canonical,
          nextCursor: { revision: 7, offset: -1 },
        },
        original,
        options: {},
        reason: 'unsupported-shape',
      },
      {
        kind: 'parts',
        canonical: {
          ...canonical,
          items: partRows(4).map((row, index) =>
            index === 0 ? { ...row, unknown: 1 } : row,
          ),
        },
        original,
        options: {},
        reason: 'unsupported-columns',
      },
      {
        kind: 'parts',
        canonical,
        original,
        options: { allowedColumns: ['name', 'not-a-field'] },
        reason: 'unsupported-columns',
      },
      {
        kind: 'parts',
        canonical,
        original,
        options: { allowedColumns: ['name'] },
        reason: 'unsupported-columns',
      },
      {
        kind: 'parts',
        canonical,
        original: 42,
        options: {},
        reason: 'invalid-input',
      },
      {
        kind: 'parts',
        canonical,
        original,
        options: { allowedColumns: 'name' },
        reason: 'unsupported-columns',
      },
      {
        kind: 'parts',
        canonical,
        original,
        options: { maxDurationMs: 0 },
        reason: 'invalid-input',
      },
    ]
    for (const testCase of cases) {
      const decision = projectInspection(
        testCase.kind,
        testCase.canonical,
        testCase.original,
        testCase.options,
      )
      expect(decision).toEqual({
        action: 'keep',
        reason: testCase.reason,
      })
      expect(chosenText(testCase.original, decision)).toBe(testCase.original)
    }

    const cyclic = partsCanonical(partRows(4))
    cyclic.self = cyclic
    const cyclicOriginal = '{"cycle":true}'
    expect(projectInspection('parts', cyclic, cyclicOriginal)).toEqual({
      action: 'keep',
      reason: 'invalid-input',
    })

    const badCodecCases = [
      {
        codec: {
          encode: () => {
            throw new Error('encode failed')
          },
          decode: officialDecode,
        },
        reason: 'encode-failed',
      },
      {
        codec: {
          encode: officialEncode,
          decode: () => {
            throw new Error('decode failed')
          },
        },
        reason: 'decode-failed',
      },
      {
        codec: {
          encode: officialEncode,
          decode: () => ({ different: true }),
        },
        reason: 'roundtrip-mismatch',
      },
    ]
    for (const bad of badCodecCases) {
      const decision = projectInspection('parts', canonical, original, {
        allowedColumns: ['name', 'parentGroupId'],
        codec: bad.codec,
      })
      expect(decision).toEqual({ action: 'keep', reason: bad.reason })
      expect(chosenText(original, decision)).toBe(original)
    }

    const timedOut = projectInspection('parts', canonical, original, {
      allowedColumns: ['name', 'parentGroupId'],
      maxDurationMs: 1e-9,
    })
    expect(timedOut).toEqual({ action: 'keep', reason: 'time-limit' })
  })

  it('rejects malformed labeled TOON documents in the reconstruction helper', () => {
    const canonical = facesCanonical(faceRows(6))
    const original = originalText(canonical)
    const decision = projectInspection('faces', canonical, original, {
      allowedColumns: ['baseColor'],
    })
    expect(decision.action).toBe('replace')
    expect(() =>
      decodeProjectedInspection('faces', decision.text.replace('TOON 4.4', 'TOON 9')),
    ).toThrow()
    const newline = decision.text.indexOf('\n')
    const body = decision.text.slice(newline + 1)
    const corrupt = `${decision.text.slice(0, newline)}\n${body.replace(
      /\[(\d+)\]/,
      (_, count) => `[${Number(count) + 1}]`,
    )}`
    expect(() => decodeProjectedInspection('faces', corrupt)).toThrow()
    expect(() =>
      decodeProjectedInspection('parts', `${TOON_COLOR_LABEL}\n${body}`),
    ).toThrow()
  })

  it('keeps exported column allowlists aligned with helper inspection fields', () => {
    expect(SUMMARY_GROUP_COLUMNS).toEqual([
      'groupId',
      'parentGroupId',
      'partCount',
      'groupCount',
      'faceCount',
      'paintableFaceCount',
    ])
    expect(PART_ALLOWED_COLUMNS).toEqual([
      'id',
      'name',
      'parentGroupId',
      'position',
      'rotation',
      'scale',
      'pivot',
      'bounds',
    ])
    expect(FACE_ALLOWED_COLUMNS).toEqual([
      'id',
      'partId',
      'baseColor',
      'textureId',
      'paintable',
      'materialId',
    ])
    expect(TOON_MIN_ROWS).toBe(4)
  })
})
