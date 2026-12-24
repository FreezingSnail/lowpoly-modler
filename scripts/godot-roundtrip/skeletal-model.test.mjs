import { describe, expect, it } from 'vitest'
import { evaluateSkeletalModelReport, parseGodotSkeletalModel } from './skeletal-model.mjs'
import { runSkeletalModel } from './skeletal-model.ts'
import { installDomStubs } from './pipeline.ts'

/**
 * S5 skeletal-model probe: pure evaluation + honest engine-unavailable
 * handling. The real Godot run is manual/env-gated:
 *   LOWPOLY_SKELETAL_MODEL_E2E=1 npx vitest run scripts/godot-roundtrip/skeletal-model.test.mjs
 */

const goodReport = {
  engine: '4.7.2.stable.official',
  error: null,
  boneNames: ['shoulder', 'elbow'],
  clipDuration: 1,
  trackPaths: ['Arm_Rig/Skeleton3D:shoulder', 'Arm_Rig/Skeleton3D:elbow'],
  bindBones: [0, 1],
  poses: {
    '0': { tip: [0, 2, 0], side: [1, 1, 0], base: [1, 0, 0], cuff: [0, 0.75, 0] },
    '0.5': { tip: [-0.35, 1.85, 0], side: [0.70710678, 1.70710678, 0], base: [1, 0, 0], cuff: [0.18, 0.82, 0] },
    '1': { tip: [-0.5, 1.5, 0], side: [0, 2, 0], base: [1, 0, 0], cuff: [0.25, 1, 0] },
  },
}

describe('skeletal-model probe evaluation', () => {
  it('parses the marker line and passes analytic expectations', () => {
    const stdout = `noise\nGODOT_SKELETAL_MODEL_JSON:${JSON.stringify(goodReport)}\n`
    const parsed = parseGodotSkeletalModel(stdout)
    expect(parsed).toEqual(goodReport)
    const ev = evaluateSkeletalModelReport(parsed)
    expect(ev.pass).toBe(true)
    expect(ev.failures).toEqual([])
  })

  it('fails naming the deformed point when bent tip drifts', () => {
    const bad = structuredClone(goodReport)
    bad.poses['1'].tip = [0, 2, 0]
    const ev = evaluateSkeletalModelReport(bad)
    expect(ev.pass).toBe(false)
    expect(ev.failures.join(' ')).toMatch(/tip@1s/)
  })

  it('rejects missing reports honestly (never a pass)', () => {
    expect(parseGodotSkeletalModel('no marker here')).toBeNull()
    expect(evaluateSkeletalModelReport(null).pass).toBe(false)
    expect(evaluateSkeletalModelReport({ error: 'no skeleton' }).pass).toBe(false)
  })
})

describe('skeletal-model runner engine handling', () => {
  it('reports engine-unavailable (exit 2) without a godot binary', async () => {
    installDomStubs()
    const outcome = await runSkeletalModel({}, {
      godotBin: null,
      runCommand: () => { throw new Error('must not run') },
    })
    expect(outcome.exitCode).toBe(2)
    expect(outcome.error).toMatch(/godot binary not found/)
    expect(outcome.report).toBeUndefined()
  })

  it.skipIf(process.env.LOWPOLY_SKELETAL_MODEL_E2E !== '1')(
    'imports and plays the production skeletal GLB in real Godot',
    async () => {
      installDomStubs()
      const { discoverGodot } = await import('./planner.mjs')
      const { createSystemRunner } = await import('./runner.mjs')
      const { existsSync } = await import('node:fs')
      const { spawnSync } = await import('node:child_process')
      const godotBin = discoverGodot({
        flag: process.env.GODOT_BIN ?? null,
        envBin: process.env.GODOT_BIN ?? null,
        platform: process.platform,
        pathExists: existsSync,
        commandExists: () => spawnSync('which', ['godot'], { encoding: 'utf8' }).status === 0,
      })
      const outcome = await runSkeletalModel({}, { godotBin, runCommand: createSystemRunner() })
      expect(outcome.error ?? null).toBeNull()
      expect(outcome.exitCode).toBe(0)
      expect(outcome.report?.evaluation?.failures).toEqual([])
    },
    300_000,
  )
})
