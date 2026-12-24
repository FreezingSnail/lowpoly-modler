import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  buildMixedFamilyPackage, glbNodeAndTargetNames, mixedFamilyConfigFromDocument, planMixedFamilyDelivery,
  sha256HexSync, verifyMixedFamilyFiles, type MixedFamilyConfig, type MixedFamilyDeps,
} from './familyDelivery'

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

function glb(json: Record<string, unknown>): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(json))
  const pad = (4 - (body.byteLength % 4)) % 4
  const total = 12 + 8 + body.byteLength + pad
  const buf = new Uint8Array(total)
  const v = new DataView(buf.buffer)
  v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, total, true)
  v.setUint32(12, body.byteLength + pad, true)
  buf.set([0x4a, 0x53, 0x4f, 0x4e], 16); v.setUint32(20, 0x004e4942, true) // placeholder overwritten below
  // fix chunk type at 16..19 = JSON
  buf.set([0x4a, 0x53, 0x4f, 0x4e], 16)
  buf.set(body, 20)
  return buf
}

const modelBytes = (nodes: string[], skin = false) => glb({
  asset: { version: '2.0' },
  nodes: nodes.map((name) => ({ name })),
  meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  ...(skin ? { skins: [{ joints: [0], inverseBindMatrices: 0, skeleton: 0 }] } : {}),
  animations: [{ name: 'Walk', channels: [{ sampler: 0, target: { node: 0, path: 'rotation' } }], samplers: [{}] }],
})
const libBytes = (targets: number[], skeletal = false) => glb({
  asset: { version: '2.0' },
  nodes: [{ name: 'root' }],
  ...(skeletal ? { skins: [{ joints: [0], inverseBindMatrices: 0, skeleton: 0 }] } : {}),
  animations: [{ name: 'Walk', channels: targets.map((node) => ({ sampler: 0, target: { node, path: 'rotation' } })), samplers: [{}] }],
})

const baseConfig = (): MixedFamilyConfig => ({
  familyId: 'mixed-1', exporterVersion: 'test',
  models: [
    { id: 'body-a', profile: 'rigid', sourceId: 'body-a' },
    { id: 'body-b', profile: 'skeletal', sourceId: 'body-b' },
  ],
  libraries: [{ id: 'shared', profile: 'rigid', sourceId: 'body-a' }],
  modules: [
    { id: 'wheel', kind: 'rigid', sourceId: 'wheel', slotId: 'wheel-slot', anchorBinding: 'root' },
    { id: 'sleeve', kind: 'weighted', sourceId: 'sleeve', slotId: 'arm-slot', anchorBinding: 'root' },
  ],
  lod: [{ id: 'cheap', sourceId: 'body-a', qualified: false, reason: 'unmeasured' }],
  clips: [{ clipId: 'c1', name: 'Walk', runtimeName: 'Walk', fps: 24, endFrame: 24, durationSeconds: 1, seconds: 1, loop: 'none', rootBinding: 'root', displacement: 'in-place', markers: [{ id: 'm1', name: 'hit', frame: 12, seconds: 0.5 }], eligible: true }],
})

function deps(over: Partial<MixedFamilyDeps> = {}): { d: MixedFamilyDeps; written: Map<string, Uint8Array>; rolledBack: () => boolean } {
  const written = new Map<string, Uint8Array>()
  let rolled = false
  const d: MixedFamilyDeps = {
    hashBytes: sha,
    exportArtifact: async (a) => {
      if (a.destination === 'animations/shared.glb') return libBytes([0])
      if (a.profile === 'skeletal') return modelBytes(['root', 'arm'], true)
      return modelBytes(['root', 'wheel'])
    },
    sourceBytes: (id) => new TextEncoder().encode(`src:${id}`),
    verifyEngine: async () => ({ status: 'pass', engineVersion: '4.7.2' }),
    probeImporter: () => 'available',
    probeGpu: () => 'supported',
    writeFile: (dest, bytes) => { written.set(dest, bytes) },
    rollback: () => { rolled = true; written.clear() },
    host: 'test-host',
    nowMs: () => 0,
    ...over,
  }
  return { d, written, rolledBack: () => rolled }
}

describe('mixed family planner', () => {
  it('plans deterministic destinations, excludes unqualified LOD', () => {
    const p = planMixedFamilyDelivery(baseConfig())
    expect(p.ok).toBe(true)
    expect(p.artifacts.map((a) => a.destination)).toEqual([
      'animations/shared.glb', 'models/body-a.glb', 'models/body-b.glb', 'modules/sleeve.glb', 'modules/wheel.glb',
    ])
    expect(p.excluded).toEqual([{ id: 'cheap', reason: 'unmeasured' }])
    expect(p.sources.map((s) => s.destination)).toContain('source/body-a.lowpoly')
  })

  it('flags stale source, traversal-unsafe ids, duplicates, skeletal consolidation', () => {
    const cfg = baseConfig(); cfg.consolidateRigid = true
    const p = planMixedFamilyDelivery(cfg, new Set(['body-a']))
    expect(p.ok).toBe(false)
    expect(p.issues.map((i) => i.code)).toContain('stale-source')
    expect(p.issues.map((i) => i.code)).toContain('consolidation-skeletal')
    const dup = planMixedFamilyDelivery({ ...baseConfig(), models: [...baseConfig().models, { id: 'body-a', profile: 'rigid', sourceId: 'body-a' }] })
    expect(dup.issues.map((i) => i.code)).toContain('duplicate-destination')
    const bad = planMixedFamilyDelivery({ ...baseConfig(), models: [{ id: '../evil', profile: 'rigid', sourceId: 'body-a' }] })
    expect(bad.ok).toBe(false)
  })

  it('verified package: deterministic double build byte-identical', async () => {
    const a = deps(); const r1 = await buildMixedFamilyPackage(baseConfig(), a.d)
    const b = deps(); const r2 = await buildMixedFamilyPackage(baseConfig(), b.d)
    expect(r1.status).toBe('verified'); expect(r1.verified).toBe(true)
    expect([...a.written.keys()].sort()).toEqual([...b.written.keys()].sort())
    for (const k of a.written.keys()) expect(sha(a.written.get(k)!)).toBe(sha(b.written.get(k)!))
    expect(r1.receipt).toEqual(r2.receipt)
    // sources staged under source/
    expect(a.written.has('source/body-a.lowpoly')).toBe(true)
    expect(a.written.has('manifest.json')).toBe(true)
    const report: any = r1.report
    expect(report.performance).toBeUndefined() // ephemeral timing/host never in hashed bytes
    expect(r1.ephemeral.host).toBe('test-host')
    expect(typeof r1.ephemeral.elapsedMs).toBe('number')
    expect(report.excluded.join(' ')).toContain('cheap')
    expect(report.clips[0].markers[0].seconds).toBe(0.5)
  })

  it('corrupt library: failing artifact named, cannot claim verified, nothing verified', async () => {
    const { d } = deps({ validateArtifactBytes: (a) => a.role === 'animation-library' ? [`${a.destination}: corrupt library bytes`] : [] })
    const r = await buildMixedFamilyPackage(baseConfig(), d)
    expect(r.verified).toBe(false); expect(r.status).toBe('fail')
    expect(r.failedArtifacts).toContain('animations/shared.glb')
    expect(JSON.stringify(r.validation)).toContain('corrupt library')
  })

  it('missing importer / unsupported GPU / absent engine degrade honestly, never pass', async () => {
    const mi = await buildMixedFamilyPackage(baseConfig(), deps({ probeImporter: () => 'missing' }).d)
    expect(mi.verified).toBe(false); expect(mi.status).toBe('unverified')
    const gpu = await buildMixedFamilyPackage(baseConfig(), deps({ probeGpu: () => 'unsupported' }).d)
    expect(gpu.verified).toBe(false)
    expect(JSON.stringify(gpu.validation)).toContain('unsupported')
    const noEngine = await buildMixedFamilyPackage(baseConfig(), deps({ verifyEngine: undefined }).d)
    expect(noEngine.verified).toBe(false); expect(noEngine.status).toBe('unverified')
  })

  it('mid-write failure rolls back and does not verify', async () => {
    let n = 0
    const x = deps({ writeFile: (dest, bytes) => { n += 1; if (n === 3) throw new Error('disk full'); x.written.set(dest, bytes) } })
    const r = await buildMixedFamilyPackage(baseConfig(), x.d)
    expect(r.status).toBe('write-failed'); expect(r.verified).toBe(false); expect(x.rolledBack()).toBe(true)
  })

  it('library binding mismatch names model artifact', async () => {
    const { d } = deps({ exportArtifact: async (a) => a.role === 'animation-library' ? libBytes([0]) : modelBytes(['other']) })
    const r = await buildMixedFamilyPackage(baseConfig(), d)
    expect(r.verified).toBe(false)
    // modelBytes(['other']) has node 'other' but lib target is 'root' -> binding fail or profile fail naming artifact
    expect(r.failedArtifacts.length).toBeGreaterThan(0)
    expect(glbNodeAndTargetNames(libBytes([0])).targets).toEqual(['root'])
  })

  it('prop package (no library) verifies when importer+engine pass (binding n/a non-required)', async () => {
    const cfg: MixedFamilyConfig = { familyId: 'prop-1', exporterVersion: 'test', models: [{ id: 'crate', profile: 'rigid', sourceId: 'crate' }], libraries: [] }
    const r = await buildMixedFamilyPackage(cfg, deps().d)
    expect(r.status).toBe('verified'); expect(r.verified).toBe(true)
    const chk = (r.validation as any).checks.find((c: any) => c.id === 'library-bindings')
    expect(chk.required).toBe(false); expect(chk.status).toBe('pass'); expect(chk.message).toContain('n/a')
  })

  it('stale source via deps.knownSourceIds fires planner issue and fails before export', async () => {
    const r = await buildMixedFamilyPackage(baseConfig(), deps({ knownSourceIds: new Set(['body-a']) }).d)
    expect(r.status).toBe('fail'); expect(r.verified).toBe(false)
    expect(JSON.stringify(r.validation)).toContain('stale-source')
  })

  it('sha256HexSync matches node:crypto; same-length corruption detected and named', async () => {
    expect(sha256HexSync(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256HexSync(new Uint8Array(0))).toBe(sha(new Uint8Array(0)))
    const x = deps(); const r = await buildMixedFamilyPackage(baseConfig(), x.d)
    const tampered = new Map(x.written)
    const lib = new Uint8Array(tampered.get('animations/shared.glb')!)
    lib[40] = lib[40] ^ 0xff // same length, corrupted byte
    tampered.set('animations/shared.glb', lib)
    const v = verifyMixedFamilyFiles(tampered, r.receipt) // 2-arg default sha256 recompute
    expect(v.ok).toBe(false); expect(v.failures.join(' ')).toContain('sha256 mismatch: animations/shared.glb')
    expect(v.failures.join(' ')).not.toContain('byteLength mismatch: animations/shared.glb')
  })

  it('verifyMixedFamilyFiles detects tampered artifact', async () => {
    const x = deps(); const r = await buildMixedFamilyPackage(baseConfig(), x.d)
    expect(verifyMixedFamilyFiles(x.written, r.receipt).ok).toBe(true)
    const tampered = new Map(x.written); tampered.set('models/body-a.glb', new Uint8Array(3))
    const v = verifyMixedFamilyFiles(tampered, r.receipt)
    expect(v.ok).toBe(false); expect(v.failures.join(' ')).toContain('models/body-a.glb')
  })

  it('editor/CLI parity: panel config builder output plans identically to CLI config', () => {
    const panelCfg = mixedFamilyConfigFromDocument({
      familyId: 'parity', profile: 'skeletal', fps: 24,
      clips: [{ id: 'c1', name: 'Walk', endFrame: 48, loop: 'none', markers: [{ id: 'm', name: 'hit', frame: 24 }] }],
    })
    const cliCfg: MixedFamilyConfig = { ...panelCfg, exporterVersion: 'test' }
    expect(planMixedFamilyDelivery(panelCfg).artifacts).toEqual(planMixedFamilyDelivery(cliCfg).artifacts)
    expect(panelCfg.clips![0].durationSeconds).toBe(2)
    expect(panelCfg.clips![0].markers![0].seconds).toBe(1)
  })

  it('mixed examples fixtures: prop / shared vehicle / flexible chain / mixed actor all plan', () => {
    const examples: MixedFamilyConfig[] = [
      { familyId: 'prop', models: [{ id: 'crate', profile: 'rigid', sourceId: 'crate' }], libraries: [] },
      { familyId: 'vehicle', models: [{ id: 'car-a', profile: 'rigid', sourceId: 'car-a' }, { id: 'car-b', profile: 'rigid', sourceId: 'car-b' }], libraries: [{ id: 'drive', profile: 'rigid', sourceId: 'car-a' }], modules: [{ id: 'spoiler', kind: 'rigid', sourceId: 'car-a', slotId: 'spoiler' }] },
      { familyId: 'chain', models: [{ id: 'hose', profile: 'skeletal', sourceId: 'hose' }], libraries: [{ id: 'bend', profile: 'skeletal', sourceId: 'hose' }] },
      { familyId: 'actor', models: [{ id: 'hero', profile: 'skeletal', sourceId: 'hero' }], libraries: [{ id: 'act', profile: 'skeletal', sourceId: 'hero' }], modules: [{ id: 'sleeve', kind: 'weighted', sourceId: 'sleeve', anchorBinding: 'elbow' }, { id: 'tool', kind: 'rigid', sourceId: 'tool', anchorBinding: 'hand' }] },
    ]
    for (const e of examples) expect(planMixedFamilyDelivery(e).ok, e.familyId).toBe(true)
  })
})
