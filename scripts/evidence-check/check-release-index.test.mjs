import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  checkReleaseIndex,
  checkReleaseIndexAt,
  CINEMATICS_REL,
  DEPENDENCIES_REL,
  EVIDENCE_75_REL,
  RELEASE_INDEX_REL,
  roadmapIds,
} from './check-release-index.mjs'

const ROOT = process.cwd()
const rel = (p) => join(ROOT, p)
const files = {
  [DEPENDENCIES_REL]: readFileSync(rel(DEPENDENCIES_REL), 'utf8'),
  [RELEASE_INDEX_REL]: readFileSync(rel(RELEASE_INDEX_REL), 'utf8'),
  [EVIDENCE_75_REL]: existsSync(rel(EVIDENCE_75_REL))
    ? readFileSync(rel(EVIDENCE_75_REL), 'utf8')
    : '',
}
const reader = (p) => files[p] ?? (existsSync(rel(p)) ? readFileSync(rel(p), 'utf8') : null)

function patched(relPath, fn) {
  return {
    readFile: (p) => {
      if (p === relPath) return fn(files[relPath] ?? reader(p) ?? '')
      return reader(p)
    },
  }
}

describe('I4 release evidence index checker', () => {
  it('parses exactly 54 roadmap IDs from dependencies.md', () => {
    expect(roadmapIds(files[DEPENDENCIES_REL])).toHaveLength(54)
  })

  it('passes on the real release index and evidence record', () => {
    const result = checkReleaseIndex(ROOT)
    expect(result.issues).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.counts.roadmap).toBe(54)
    expect(result.counts.ledger).toBe(54)
    expect(result.counts.gates).toBe(5)
    expect(result.counts.unavailable).toBeGreaterThanOrEqual(11)
  })

  it('fails when a roadmap ID is removed from the ledger', () => {
    const result = checkReleaseIndexAt(
      patched(RELEASE_INDEX_REL, (text) =>
        text.replace('| `lowpoly-modler-5pss.4.8` (A8) |', '| `lowpoly-modler-5pss.4.8-REMOVED` (A8) |'),
      ),
    )
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.includes('Missing ledger row for roadmap ID lowpoly-modler-5pss.4.8')))
      .toBe(true)
  })

  it('fails when a ledger evidence file does not exist', () => {
    const result = checkReleaseIndexAt(
      patched(RELEASE_INDEX_REL, (text) =>
        text.replace('`evidence/7.2.md`, `evidence/7.6.md`', '`evidence/99.99.md`'),
      ),
    )
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.includes('99.99.md'))).toBe(true)
  })

  it('fails on an unknown scoped claim label', () => {
    const result = checkReleaseIndexAt(
      patched(RELEASE_INDEX_REL, (text) =>
        text.replace('| `TESTED headless` | Typed clip property lanes', '| `SHIPPED` | Typed clip property lanes'),
      ),
    )
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.includes('not in allowed vocabulary'))).toBe(true)
  })

  it('rejects a fabricated TESTED Unity host claim', () => {
    const result = checkReleaseIndexAt(
      patched(RELEASE_INDEX_REL, (text) =>
        text.replace(
          '| `UNAVAILABLE` (Unity host) / `contract-only` |',
          '| `TESTED Godot (headless SceneTree)` (Unity host) |',
        ),
      ),
    )
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.includes('TESTED claim for Unity lacks measured host import evidence')))
      .toBe(true)
  })

  it('rejects a Godot TESTED claim without the measured version pin', () => {
    const result = checkReleaseIndexAt(
      patched(`${CINEMATICS_REL}/evidence/6.5.md`, (text) =>
        text.replaceAll('4.7.2.stable.official.ed1daf0bf', 'UNPINNED'),
      ),
    )
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.includes('measured host version pin'))).toBe(true)
  })

  it('rejects a TESTED status inside the UNAVAILABLE pending index', () => {
    const result = checkReleaseIndexAt(
      patched(RELEASE_INDEX_REL, (text) =>
        text.replace('| `UNAVAILABLE` (open) | Named host GPU', '| `TESTED headless` (open) | Named host GPU'),
      ),
    )
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.includes('UNAVAILABLE index row asserts TESTED'))).toBe(true)
  })

  it('rejects a missing gate row', () => {
    const result = checkReleaseIndexAt(
      patched(RELEASE_INDEX_REL, (text) => text.replace('| **I4** |', '| **I9** |')),
    )
    expect(result.ok).toBe(false)
    expect(result.issues.some((i) => i.includes('Missing gate row I4'))).toBe(true)
  })
})
