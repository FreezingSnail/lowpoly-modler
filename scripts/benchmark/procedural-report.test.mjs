import { describe, expect, it } from 'vitest'
import { auditReport } from './procedural-report.mjs'
import { compareNormalizedScenes, compareProceduralPackages } from './procedural-parity.mjs'
import { compileProceduralModel } from '../../src/scripting/proceduralModel.ts'
import manifest from './procedural-cases.json' with { type: 'json' }

const scene = () => ({ parts: [{ key: 'crate/body', parentKey: 'crate', transform: [0, 0, 0], color: '#aa6633', vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces: [[0, 1, 2]] }] })

describe('procedural benchmark evidence checks', () => {
  it('detects face, transform and color drift in normalized review geometry', () => {
    for (const alter of [s => { s.parts[0].faces[0][1] = 2 }, s => { s.parts[0].transform[0] = 1 }, s => { s.parts[0].color = '#ffffff' }]) {
      const actual = scene()
      alter(actual)
      expect(compareNormalizedScenes(scene(), actual).passed).toBe(false)
    }
  })

  it('compares compiled SDK packages and catches face, transform and color changes', () => {
    const base = compileProceduralModel({ modelKey: 'case', instanceKey: 'one', generatorVersion: '1', nodes: [{ kind: 'group', key: 'root', name: 'Root' }, { kind: 'mesh', key: 'body', name: 'Body', parent: 'root', vertices: [[0,0,0],[1,0,0],[0,1,0]], faces: [{ loop: [0,1,2], color: [1,2,3,255] }] }] })
    expect(compareProceduralPackages(base, structuredClone(base)).passed).toBe(true)
    for (const alter of [p => { p.chunks[0].commands[1].faces[0].indices[1] = 2 }, p => { p.chunks[0].commands[1].position.x = 1 }, p => { p.chunks[0].commands[1].faces[0].baseColor[0] = 9 }]) {
      const actual = structuredClone(base)
      alter(actual)
      expect(compareProceduralPackages(base, actual).passed).toBe(false)
    }
  })

  it('reports missing observations instead of treating them as zero or success', () => {
    const result = auditReport({ schemaVersion: 1, kind: 'procedural-authoring-report', runs: [] }, manifest)
    expect(result.passed).toBe(false)
    expect(result.issues).toContain('no run records supplied; no comparative evidence')
  })
})
