import { describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { classifyEquipAttempt, evaluateEquipReport, parseGodotEquip, REJECT_REASONS } from './equip.mjs'
import { runEquip, absentBoneVariant, badBindVariant, reversedBindVariant, buildEquipContract, fnv1aHex } from './equip.ts'
import { planSkeletalExport } from '../../src/export/exportGlb.ts'
import { installDomStubs } from './pipeline.ts'
import { boundArmDocument } from '../../src/editor/partSkin.fixture.ts'
import { createSleeveDocument } from './skeletal-shared.ts'
import { exportProjectGlb } from '../../src/export/exportGlb.ts'
import { parseGlb } from './skeletal-library.mjs'

/**
 * M2 equip probe: pure evaluation + failure classification + GLB
 * mutation helpers + honest engine handling + fake-runner wiring.
 * Real Godot e2e (env-gated):
 *   LOWPOLY_EQUIP_E2E=1 npx vitest run scripts/godot-roundtrip/equip.test.mjs
 * or standalone: node scripts/godot-roundtrip/equip-main.mjs --out report.json
 */

function actorCase(gear, tip1s, tBefore, tAfter) {
  return {
    gear, tip0s: [0, 2, 0], tip1s, rotationDeg1s: 90,
    playerTimeBefore: tBefore, playerTimeAfter: tAfter, timeMeasuredImmediatelyAfterEquip: true,
  }
}
function bSnap() { return { gear: 'arm', tip0s: [0, 2, 0], tip1s: [-0.5, 1.5, 0], rotationDeg1s: 90, playerTimeBefore: 0.25, playerTimeAfter: 0.25 } }

function goodReport() {
  return {
    engine: '4.7.2.stable.official',
    sharedSourceResource: true,
    skinSharedBetweenActors: false,
    sharedSourceEvidence: { samePackedScene: true, packedSceneReloadSameInstance: true, packedSceneInstanceId: 111, libraryInstanceId: 222, aLibraryInstanceId: 222, bLibraryInstanceId: 222, sameLibrary: true, skinSharedBetweenActors: false, aSkinInstanceId: 301, bSkinInstanceId: 302 },
    familyEvidence: { contractDigest: 'abc12345', actorDigest: 'abc12345', donorDigest: 'abc12345', anchor: { path: 'GearSlot', kind: 'Node3D', anchorBinding: 'shoulder', kinds: ['skin'] } },
    actors: {
      A: actorCase('sleeve', [-0.75, 1.25, 0], 0.5, 0.5),
      B: actorCase('arm', [-0.5, 1.5, 0], 0.25, 0.25),
    },
    swaps: [
      { ok: true, reason: 'ok', gear: 'arm', playerTimeBefore: 0.5, playerTimeAfter: 0.5, timeMeasuredImmediatelyAfterEquip: true, bSnapshot: bSnap() },
      { ok: true, reason: 'ok', gear: 'sleeve', playerTimeBefore: 0.5, playerTimeAfter: 0.5, timeMeasuredImmediatelyAfterEquip: true, bSnapshot: bSnap() },
      { ok: true, reason: 'ok', gear: 'arm', playerTimeBefore: 0.5, playerTimeAfter: 0.5, timeMeasuredImmediatelyAfterEquip: true, bSnapshot: bSnap() },
      { ok: true, reason: 'ok', gear: 'sleeve', playerTimeBefore: 0.5, playerTimeAfter: 0.5, timeMeasuredImmediatelyAfterEquip: true, bSnapshot: bSnap() },
      { ok: true, reason: 'ok', gear: 'arm', playerTimeBefore: 0.5, playerTimeAfter: 0.5, timeMeasuredImmediatelyAfterEquip: true, bSnapshot: bSnap() },
    ],
    rejects: REJECT_REASONS.map((reason) => ({
      candidate: reason, ok: false, reason, detail: 'x',
      preservedGear: 'arm', expectedPreservedGear: 'arm', tip1s: [-0.5, 1.5, 0], bGear: 'arm', bTip1s: [-0.5, 1.5, 0],
    })),
    reversed: { ok: true, reason: 'ok', tip1s: [-0.75, 1.25, 0] },
    donorFree: { ok: true, gearValidAfterFree: true, gearIsDonorMeshCopy: true, donorMeshInstanceId: 401, equippedGearInstanceId: 402, tip1s: [-0.75, 1.25, 0] },
    freeActor: { freedActor: 'B', aGearAfterFree: 'sleeve', aTip1sAfterFree: [-0.75, 1.25, 0], aRotationDeg1sAfterFree: 90, aValidAfterFree: true },
    reload: { ok: true, gear: 'arm', persistedGearBeforeEquip: 'sleeve', playedAfterReload: true, timeMeasuredImmediatelyAfterEquip: true, playerTimeBefore: 0.75, playerTimeAfter: 0.75, tip1s: [-0.5, 1.5, 0], evidence: { packOk: true, saveOk: true, path: 'res://reloaded-actor.tscn', origPackedSceneInstanceId: 111, replacePackedSceneInstanceId: 999, replaceDiffersFromOrig: true, loadedFromDisk: true } },
    counts: { nodes: 42, resources: 9, gearChildren: 1, gear: 'sleeve' },
    countsHistory: [
      { label: 'preEquip', A: { nodes: 41, resources: 8, gearChildren: 0, gear: '' }, B: { nodes: 41, resources: 8, gearChildren: 0, gear: '' } },
      ...['afterInitialEquip', 'afterSwap0', 'afterSwap1', 'afterSwap2', 'afterSwap3', 'afterSwap4', 'afterRejects', 'afterReversed', 'afterDonorFree'].map((label) => ({ label, A: { nodes: 42, resources: 9, gearChildren: 1, gear: 'sleeve' }, B: { nodes: 42, resources: 9, gearChildren: 1, gear: 'arm' } })),
    ],
    bounds: { gearAabbSize: [1.2, 2.0, 0.02] },
  }
}

describe('equip report evaluation', () => {
  it('parses the marker and passes a complete good report', () => {
    const parsed = parseGodotEquip(`noise\nGODOT_EQUIP_JSON:${JSON.stringify(goodReport())}\n`)
    expect(parsed).toEqual(goodReport())
    const ev = evaluateEquipReport(parsed)
    expect(ev.pass).toBe(true)
    expect(ev.failures).toEqual([])
  })

  it('fails when mid-clip player time moves across an equip', () => {
    const bad = goodReport()
    bad.actors.A.playerTimeAfter = 0.9
    const ev = evaluateEquipReport(bad)
    expect(ev.pass).toBe(false)
    expect(ev.failures.join(' ')).toMatch(/actors\.A: player time not preserved/)
  })

  it('fails when both actors wear the same gear', () => {
    const bad = goodReport()
    bad.actors.B.gear = 'sleeve'
    bad.actors.B.tip1s = [-0.75, 1.25, 0]
    expect(evaluateEquipReport(bad).failures.join(' ')).toMatch(/must wear different gear/)
  })

  it('classifies each reject reason and fails on misclassification or lost gear', () => {
    for (const reason of REJECT_REASONS) {
      expect(classifyEquipAttempt({ ok: false, reason })).toBe(reason)
    }
    expect(classifyEquipAttempt({ ok: true, reason: 'ok' })).toBe('ok')
    expect(classifyEquipAttempt({ ok: false, reason: 'weird' })).toBe('unclassified')
    expect(classifyEquipAttempt(null)).toBe('missing')

    const lost = goodReport()
    lost.rejects[0].preservedGear = 'sleeve'
    lost.rejects[0].tip1s = [-0.75, 1.25, 0]
    expect(evaluateEquipReport(lost).failures.join(' ')).toMatch(/rejects\.absent-bone: previous gear lost/)

    const wrongReason = goodReport()
    wrongReason.rejects[1].reason = 'absent-bone'
    expect(evaluateEquipReport(wrongReason).failures.join(' ')).toMatch(/rejects\.bad-inverse-bind: classified as "absent-bone"/)
  })

  it('fails on missing sections, shared skins, leaked gear and bad bounds', () => {
    const missing = goodReport()
    delete missing.donorFree
    expect(evaluateEquipReport(missing).failures.join(' ')).toMatch(/donorFree: missing/)

    const shared = goodReport()
    shared.counts.skinSharedBetweenActors = true
    expect(evaluateEquipReport(shared).failures.join(' ')).toMatch(/distinct resources/)

    const leaked = goodReport()
    leaked.counts.gearChildrenAfterEquip = 2
    expect(evaluateEquipReport(leaked).failures.join(' ')).toMatch(/gearChildrenAfterEquip=2/)

    const flat = goodReport()
    flat.bounds.gearAabbSize = [1.2, 2.0, 0]
    expect(evaluateEquipReport(flat).failures.join(' ')).toMatch(/gearAabbSize/)
  })

  it('rejects missing reports honestly (never a pass)', () => {
    expect(evaluateEquipReport(null).pass).toBe(false)
    expect(evaluateEquipReport({}).pass).toBe(false)
    expect(parseGodotEquip('no marker')).toBeNull()
    expect(parseGodotEquip('GODOT_EQUIP_JSON:{bad')).toBeNull()
  })

  it('fails when B is disturbed after any single A swap (gear/tip/rotation/time)', () => {
    for (const mutate of [
      (s) => { s.gear = 'sleeve' },
      (s) => { s.tip1s = [-0.75, 1.25, 0] },
      (s) => { s.rotationDeg1s = 0 },
      (s) => { s.playerTimeAfter = 0.9 },
    ]) {
      const bad = goodReport()
      mutate(bad.swaps[2].bSnapshot)
      expect(evaluateEquipReport(bad).pass).toBe(false)
    }
    const missing = goodReport(); delete missing.swaps[1].bSnapshot
    expect(evaluateEquipReport(missing).failures.join(' ')).toMatch(/bSnapshot missing/)
  })

  it('fails when player time was not measured immediately after equip', () => {
    const bad = goodReport(); bad.actors.A.timeMeasuredImmediatelyAfterEquip = false
    expect(evaluateEquipReport(bad).failures.join(' ')).toMatch(/immediately after equip/)
    const bad2 = goodReport(); bad2.reload.timeMeasuredImmediatelyAfterEquip = false
    expect(evaluateEquipReport(bad2).failures.join(' ')).toMatch(/reload: player time must be measured immediately/)
    const bad3 = goodReport(); delete bad3.swaps[0].timeMeasuredImmediatelyAfterEquip
    expect(evaluateEquipReport(bad3).pass).toBe(false)
  })

  it('fails when reload is not a real disk reload with a fresh PackedScene', () => {
    for (const mut of [
      (r) => { r.evidence.loadedFromDisk = false },
      (r) => { r.evidence.replacePackedSceneInstanceId = r.evidence.origPackedSceneInstanceId; r.evidence.replaceDiffersFromOrig = false },
      (r) => { r.playedAfterReload = false },
      (r) => { delete r.evidence },
    ]) {
      const bad = goodReport(); mut(bad.reload)
      expect(evaluateEquipReport(bad).pass).toBe(false)
    }
  })

  it('fails when donor-free did not free the actual supplying donor, and when freeing B disturbs A', () => {
    const bad = goodReport(); bad.donorFree.gearIsDonorMeshCopy = false
    expect(evaluateEquipReport(bad).failures.join(' ')).toMatch(/donorFree: equipped gear must be a copy/)
    const bad2 = goodReport(); bad2.donorFree.equippedGearInstanceId = bad2.donorFree.donorMeshInstanceId
    expect(evaluateEquipReport(bad2).pass).toBe(false)
    const bad3 = goodReport(); delete bad3.freeActor
    expect(evaluateEquipReport(bad3).failures.join(' ')).toMatch(/freeActor: missing/)
    const bad4 = goodReport(); bad4.freeActor.aTip1sAfterFree = [0, 2, 0]
    expect(evaluateEquipReport(bad4).pass).toBe(false)
  })

  it('fails on family/anchor digest mismatch and non-computed shared-source evidence', () => {
    const bad = goodReport(); bad.familyEvidence.donorDigest = 'deadbeef'
    expect(evaluateEquipReport(bad).failures.join(' ')).toMatch(/donor layout digest/)
    const bad2 = goodReport(); bad2.familyEvidence.anchor.anchorBinding = ''
    expect(evaluateEquipReport(bad2).pass).toBe(false)
    const bad3 = goodReport(); delete bad3.sharedSourceEvidence
    expect(evaluateEquipReport(bad3).failures.join(' ')).toMatch(/sharedSourceEvidence: missing/)
    const bad4 = goodReport(); bad4.sharedSourceEvidence.aSkinInstanceId = bad4.sharedSourceEvidence.bSkinInstanceId
    expect(evaluateEquipReport(bad4).pass).toBe(false)
    const bad5 = goodReport(); bad5.sharedSourceEvidence.bLibraryInstanceId = 333
    expect(evaluateEquipReport(bad5).pass).toBe(false)
  })

  it('fails on monotonic node/resource growth across repeated swaps (both actors)', () => {
    const bad = goodReport(); bad.countsHistory[5].A.resources = 10
    expect(evaluateEquipReport(bad).failures.join(' ')).toMatch(/countsHistory\.A: resource count changed/)
    const bad2 = goodReport(); bad2.countsHistory[4].B.nodes = 43
    expect(evaluateEquipReport(bad2).failures.join(' ')).toMatch(/countsHistory\.B: node count changed/)
    const bad3 = goodReport(); bad3.countsHistory = bad3.countsHistory.slice(0, 2)
    expect(evaluateEquipReport(bad3).pass).toBe(false)
  })

  it('fails when the other actor is disturbed by swaps on A', () => {
    const bad = goodReport()
    bad.counts.bGearAfterASwaps = 'sleeve'
    // B disturbance is reported via counts.bGearAfterASwaps only as context;
    // the binding check is actors.B gear/tip below.
    bad.actors.B.gear = 'sleeve'
    bad.actors.B.tip1s = [-0.75, 1.25, 0]
    expect(evaluateEquipReport(bad).pass).toBe(false)
  })
})

describe('equip family contract (production plan)', () => {
  it('derives anchor mount, joint parentage/rest origins and FNV layout digest', () => {
    installDomStubs()
    const c = buildEquipContract(planSkeletalExport(boundArmDocument()))
    expect(c.anchor).toMatchObject({ path: 'GearSlot', kind: 'Node3D', parentPath: '.', kinds: ['skin'], required: true })
    expect(c.family.jointOrder).toEqual(['shoulder', 'elbow'])
    expect(c.family.joints).toEqual([
      { name: 'shoulder', parent: '', origin: [0, 0, 0] },
      { name: 'elbow', parent: 'shoulder', origin: [0, 1, 0] },
    ])
    expect(c.family.layoutDigest).toBe(fnv1aHex(c.family.canonical))
    expect(c.family.canonical).toMatch(/^[^|]+\|[^|]+\|1\|shoulder\^\^0\.000,0\.000,0\.000;elbow\^shoulder\^0\.000,1\.000,0\.000$/)
  })
})

describe('equip GLB mutation helpers', () => {
  it('produce absent-bone, bad-bind and reversed variants from production bytes', async () => {
    installDomStubs()
    const sleeve = new Uint8Array(await exportProjectGlb(createSleeveDocument(), { profile: 'skeletal', mode: 'model-only' }))
    const absent = parseGlb(absentBoneVariant(sleeve))
    const names = (absent.json.nodes ?? []).map((n) => n.name)
    expect(names).toContain('elbow_absent')
    expect(names).not.toContain('elbow')

    const orig = parseGlb(sleeve)
    const bad = parseGlb(badBindVariant(sleeve))
    expect(JSON.stringify(bad.json.skins)).toBe(JSON.stringify(orig.json.skins))

    const rev = parseGlb(reversedBindVariant(sleeve))
    const origJoints = orig.json.skins[0].joints
    expect(rev.json.skins[0].joints).toEqual([...origJoints].reverse())
    // JOINTS_0 remapped: every index flipped within the joint count.
    const prim = rev.json.meshes[0].primitives[0]
    const acc = rev.json.accessors[prim.attributes.JOINTS_0]
    expect(acc.count).toBe(orig.json.accessors[orig.json.meshes[0].primitives[0].attributes.JOINTS_0].count)
  })
})

describe('equip runner engine handling', () => {
  it('reports engine-unavailable (exit 2) without a godot binary', async () => {
    installDomStubs()
    const outcome = await runEquip({}, {
      godotBin: null,
      runCommand: () => { throw new Error('must not run') },
    })
    expect(outcome.exitCode).toBe(2)
    expect(outcome.error).toMatch(/godot binary not found/)
    expect(outcome.report).toBeUndefined()
  })

  it('wires import -> library rewrite -> probe through an injected runner', async () => {
    installDomStubs()
    let imports = 0
    const runCommand = (_bin, args) => {
      if (args.includes('--version')) return { status: 0, stdout: '4.7.2.stable.official.ed1daf0bf\n', stderr: '' }
      if (args.includes('--script')) {
        return { status: 0, stdout: `GODOT_EQUIP_JSON:${JSON.stringify(goodReport())}\n`, stderr: '' }
      }
      const stage = args[args.indexOf('--path') + 1]
      imports += 1
      if (imports === 1) {
        writeFileSync(join(stage, 'library.glb.import'), 'importer="fbx2gltf"\n[params]\nanimation/fps=120.0\n')
      } else {
        writeFileSync(join(stage, 'library.glb.import'), 'importer="animation_library"\n[params]\nanimation/fps=120.0\nanimation/import=true\nanimation/trimming=false\nanimation/remove_immutable_tracks=true\nanimation/import_rest_as_RESET=false\n')
      }
      return { status: 0, stdout: '', stderr: '' }
    }
    const outcome = await runEquip({}, { godotBin: '/fake/Godot', runCommand })
    expect(outcome.error ?? null).toBeNull()
    expect(outcome.exitCode).toBe(0)
    expect(outcome.report?.evaluation?.failures).toEqual([])
  })

  it.skipIf(process.env.LOWPOLY_EQUIP_E2E !== '1')(
    'equips/swaps/rejects/reloads modules in real Godot 4.7.2',
    async () => {
      installDomStubs()
      const { discoverGodot } = await import('./planner.mjs')
      const { createSystemRunner } = await import('./runner.mjs')
      const { existsSync, spawnSync: _s } = await import('node:fs')
      const { spawnSync } = await import('node:child_process')
      void _s
      const godotBin = discoverGodot({
        flag: process.env.GODOT_BIN ?? null,
        envBin: process.env.GODOT_BIN ?? null,
        platform: process.platform,
        pathExists: existsSync,
        commandExists: () => spawnSync('which', ['godot'], { encoding: 'utf8' }).status === 0,
      })
      const outcome = await runEquip({}, { godotBin, runCommand: createSystemRunner() })
      expect(outcome.error ?? null).toBeNull()
      expect(outcome.exitCode).toBe(0)
      expect(outcome.report?.failures).toEqual([])
    },
    300_000,
  )
})
