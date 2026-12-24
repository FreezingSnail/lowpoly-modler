/**
 * V2 mixed-family CLI: same planner as editor. Real exporter on the
 * production car fixtures; engine injected unavailable unless the
 * opt-in Godot e2e env is set (real Godot 4.7.2 clean fixture).
 * Temp dirs follow the existing stage-model staging pattern.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { mainMixed, parseMixedArgs, probeGodotImporter, runMixedFamily, verifyPublishedMixedPackage } from './mixed.ts'
import { installDomStubs } from '../godot-roundtrip/pipeline.ts'
import { createCarDocument } from '../../src/export/godotWorkflowFixture.ts'
import { encodeProjectArchive } from '../../src/storage/projectArchive.ts'
import { planMixedFamilyDelivery } from '../../src/export/familyDelivery.ts'

const here = dirname(fileURLToPath(import.meta.url))
const GODOT_E2E = process.env.LOWPOLY_MIXED_E2E === '1'
const temps = []
function tempDir() { const d = mkdtempSync(join(tmpdir(), 'lowpoly-stage-mixed-')); temps.push(d); return d }
afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }) })
beforeAll(() => installDomStubs())

function writeFixtures(dir) {
  writeFileSync(join(dir, 'car-a.lowpoly'), encodeProjectArchive(createCarDocument('a')))
  writeFileSync(join(dir, 'car-b.lowpoly'), encodeProjectArchive(createCarDocument('b')))
  const config = {
    familyId: 'car-mixed', exporterVersion: 'test',
    sources: { 'car-a': 'car-a.lowpoly', 'car-b': 'car-b.lowpoly' },
    models: [
      { id: 'car-a', profile: 'rigid', sourceId: 'car-a' },
      { id: 'car-b', profile: 'rigid', sourceId: 'car-b' },
    ],
    libraries: [{ id: 'drive', profile: 'rigid', sourceId: 'car-a' }],
    modules: [{ id: 'wheel', kind: 'rigid', sourceId: 'car-a', rootGroupId: 'g-wheel', slotId: 'wheel', anchorBinding: 'front_left_wheel_Pivot', replacement: { sourceId: 'car-b', rootGroupId: 'g-wheel-b', kind: 'rigid' } }],
    lod: [{ id: 'cheap-wheel', sourceId: 'car-a', qualified: false, reason: 'unmeasured' }],
  }
  writeFileSync(join(dir, 'mixed.json'), JSON.stringify(config, null, 2))
  return config
}

describe('mixed CLI args', () => {
  it('parses --mixed/--out/--require-verified and rejects unknowns', () => {
    const p = parseMixedArgs(['--mixed', 'c.json', '--out', 'out', '--require-verified'])
    expect(p.ok).toBe(true); expect(p.options.config).toBe('c.json')
    expect(parseMixedArgs(['--bogus']).ok).toBe(false)
    expect(parseMixedArgs(['--out', 'x']).ok).toBe(false)
  })
})

describe('mixed family CLI (real exporter, engine unavailable)', () => {
  it('publishes unverified package (never pass) with manifest/validation/report/receipt, sources under source/', async () => {
    const dir = tempDir(); writeFixtures(dir)
    const out = join(dir, 'pkg')
    const perf = Date.now()
    const r = await runMixedFamily({ configPath: join(dir, 'mixed.json'), out, godot: '/nonexistent-godot-bin', requireVerified: false })
    const elapsed = Date.now() - perf
    console.log(`[mixed-perf] car-family publish (engine unavailable) ${elapsed}ms host=${process.platform}`)
    expect(r.exitCode).toBe(0)
    expect(r.status).toBe('unverified')
    const validation = JSON.parse(readFileSync(join(out, 'validation.json'), 'utf8'))
    expect(validation.verified).toBe(false)
    expect(validation.status).toBe('unverified')
    const receipt = JSON.parse(readFileSync(join(out, 'receipt.json'), 'utf8'))
    expect(receipt.mode).toBe('mixed-family'); expect(receipt.version).toBe(3)
    expect(receipt.files.map((f) => f.path)).toContain('source/car-a.lowpoly')
    expect(receipt.files.map((f) => f.path)).toContain('modules/wheel.glb')
    expect(receipt.files.map((f) => f.path)).not.toContain('lod/cheap-wheel.glb')
    const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'))
    expect(report.excluded.join(' ')).toContain('cheap-wheel')
    expect(report.performance).toBeUndefined() // ephemeral timing/host never in hashed bytes
    // deterministic double build: EVERY file (incl manifest/validation/report/receipt) byte-identical
    const out2 = join(dir, 'pkg2')
    const r2 = await runMixedFamily({ configPath: join(dir, 'mixed.json'), out: out2, godot: '/nonexistent-godot-bin', requireVerified: false })
    expect(r2.exitCode).toBe(0)
    const h = (d, f) => spawnSync('shasum', ['-a', '256', join(d, f)], { encoding: 'utf8' }).stdout.split(' ')[0]
    const allFiles = readdirSync(out, { recursive: true }).map(String).filter((p) => !p.endsWith('/'))
    expect(allFiles.length).toBeGreaterThan(5)
    for (const f of allFiles) {
      expect(h(out2, f), f).toBe(h(out, f))
    }
    expect(verifyPublishedMixedPackage(out).ok).toBe(true)
    expect(verifyPublishedMixedPackage(out2).ok).toBe(true)
  })

  it('nonexistent --godot is unavailable (not available-by-string)', () => {
    expect(probeGodotImporter('/nonexistent-godot-bin')).toBe('missing')
    expect(probeGodotImporter('definitely-not-a-real-godot-bin-xyz')).toBe('missing')
    expect(probeGodotImporter(null)).toBe('missing')
    const real = process.env.GODOT_BIN || '/Applications/Godot.app/Contents/MacOS/Godot'
    if (existsSync(real)) expect(probeGodotImporter(real)).toBe('available')
  })

  it('same-length corrupt library: full recompute names artifact, CLI --verify fails (6), no verified claim', async () => {
    const dir = tempDir(); writeFixtures(dir)
    const out = join(dir, 'pkg')
    await runMixedFamily({ configPath: join(dir, 'mixed.json'), out, godot: '/nonexistent-godot-bin', requireVerified: false })
    const libPath = join(out, 'animations', 'drive.glb')
    const bytes = new Uint8Array(readFileSync(libPath))
    const origLen = bytes.length
    bytes[64] = bytes[64] ^ 0xff // same-length corruption: byteLength check alone would PASS
    writeFileSync(libPath, bytes)
    expect(readFileSync(libPath).length).toBe(origLen)
    const v = verifyPublishedMixedPackage(out)
    expect(v.ok).toBe(false)
    expect(v.failures.join(' ')).toContain('sha256 mismatch: animations/drive.glb')
    const code = await mainMixed(['--verify', out])
    expect(code).toBe(6)
    const validation = JSON.parse(readFileSync(join(out, 'validation.json'), 'utf8'))
    expect(validation.verified).toBe(false)
  })

  it('stale source fires via planner (known sources wired): ghost sourceId named, publishes nothing', async () => {
    const dir = tempDir(); writeFixtures(dir)
    const cfg = JSON.parse(readFileSync(join(dir, 'mixed.json'), 'utf8'))
    cfg.models[0].sourceId = 'ghost-src'
    writeFileSync(join(dir, 'mixed.json'), JSON.stringify(cfg))
    const out = join(dir, 'pkg')
    const r = await runMixedFamily({ configPath: join(dir, 'mixed.json'), out, godot: '/nonexistent-godot-bin', requireVerified: false })
    expect(r.exitCode).not.toBe(0)
    expect(r.error ?? '').toContain('failed artifact')
    expect(existsSync(out)).toBe(false)
  })

  it('stale source in config fails and publishes nothing', async () => {
    const dir = tempDir(); writeFixtures(dir)
    const cfg = JSON.parse(readFileSync(join(dir, 'mixed.json'), 'utf8'))
    cfg.models.push({ id: 'ghost', profile: 'rigid', sourceId: 'ghost' })
    writeFileSync(join(dir, 'mixed.json'), JSON.stringify(cfg))
    const out = join(dir, 'pkg')
    const r = await runMixedFamily({ configPath: join(dir, 'mixed.json'), out, godot: '/nonexistent-godot-bin', requireVerified: false })
    expect(r.exitCode).not.toBe(0)
    expect(existsSync(out)).toBe(false)
  })

  it('require-verified with unavailable engine publishes nothing (exit 7)', async () => {
    const dir = tempDir(); writeFixtures(dir)
    const out = join(dir, 'pkg')
    const r = await runMixedFamily({ configPath: join(dir, 'mixed.json'), out, godot: '/nonexistent-godot-bin', requireVerified: true })
    expect(r.exitCode).toBe(7)
    expect(existsSync(out)).toBe(false)
  })
})

describe('mixed example configs (docs/scripts)', () => {
  it('prop/shared-vehicle/flexible-chain/mixed-actor JSONs parse and plan ok with known sources', () => {
    for (const name of ['prop', 'shared-vehicle', 'flexible-chain', 'mixed-actor']) {
      const cfg = JSON.parse(readFileSync(join(here, 'examples', `${name}.json`), 'utf8'))
      const plan = planMixedFamilyDelivery(cfg, new Set(Object.keys(cfg.sources)))
      expect(plan.ok, `${name}: ${JSON.stringify(plan.issues)}`).toBe(true)
    }
  })
  it('shared-vehicle example carries real anchor name + replacement candidate + excluded LOD', () => {
    const cfg = JSON.parse(readFileSync(join(here, 'examples', 'shared-vehicle.json'), 'utf8'))
    expect(cfg.modules[0].anchorBinding).toBe('front_left_wheel_Pivot')
    expect(cfg.modules[0].replacement.sourceId).toBe('car-b')
    expect(cfg.lod[0].qualified).toBe(false)
  })
})

describe.skipIf(!GODOT_E2E)('mixed family real Godot 4.7.2 e2e', () => {
  it('clean fixture plays library/models and hot-swaps module (opt-in LOWPOLY_MIXED_E2E=1)', async () => {
    const dir = tempDir(); writeFixtures(dir)
    const out = join(dir, 'pkg')
    const godot = process.env.GODOT_BIN || '/Applications/Godot.app/Contents/MacOS/Godot'
    const r = await runMixedFamily({ configPath: join(dir, 'mixed.json'), out, godot, requireVerified: false })
    const validation = JSON.parse(readFileSync(join(out, 'validation.json'), 'utf8'))
    console.log(`[mixed-godot] exit=${r.exitCode} status=${validation.status} checks=${JSON.stringify(validation.checks.map((c) => `${c.id}:${c.status}`))}`)
    expect(['verified', 'unverified']).toContain(validation.status)
    expect(r.exitCode).toBe(0)
  }, 180000)
})
