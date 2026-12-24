#!/usr/bin/env node
/**
 * V2 second-author demo: clean temp project -> saved native car
 * sources -> create mixed config (variant + wheel module) -> publish
 * via CLI -> verify package (Godot 4.7.2 clean fixture incl.
 * hot-swap probe when engine present) -> corrupt-library negative
 * check. Temp dirs follow existing stage-model demo pattern;
 * removed unless --keep.
 * Usage: node scripts/stage-model/mixed-demo.mjs [--keep] [--out <dir>]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const keep = process.argv.includes('--keep')
const outIdx = process.argv.indexOf('--out')
const outArg = outIdx >= 0 ? process.argv[outIdx + 1] : undefined
const work = mkdtempSync(join(tmpdir(), 'lowpoly-mixed-demo-'))
const out = outArg ?? join(work, 'pkg')
try {
  const gen = spawnSync(join(here, '..', '..', 'node_modules', '.bin', 'tsx'), [join(here, 'demo-fixtures.ts'), work], { encoding: 'utf8' })
  if (gen.status !== 0) { console.error(gen.stderr || 'fixture generation failed'); process.exit(gen.status ?? 1) }
  const config = {
    familyId: 'car-mixed-demo',
    sources: { 'car-a': 'car-a.lowpoly', 'car-b': 'car-b.lowpoly' },
    models: [{ id: 'car-a', profile: 'rigid', sourceId: 'car-a' }, { id: 'car-b', profile: 'rigid', sourceId: 'car-b' }],
    libraries: [{ id: 'drive', profile: 'rigid', sourceId: 'car-a' }],
    modules: [{ id: 'wheel', kind: 'rigid', sourceId: 'car-a', rootGroupId: 'g-wheel', slotId: 'wheel', anchorBinding: 'front_left_wheel_Pivot', replacement: { sourceId: 'car-b', rootGroupId: 'g-wheel-b', kind: 'rigid' } }],
  }
  writeFileSync(join(work, 'mixed.json'), JSON.stringify(config, null, 2))
  const godot = [process.env.GODOT_BIN, '/Applications/Godot.app/Contents/MacOS/Godot', 'godot'].filter(Boolean).find((c) => c === 'godot' || existsSync(c)) ?? null
  const args = [join(here, 'main.mjs'), '--mixed', join(work, 'mixed.json'), '--out', out]
  if (godot) args.push('--godot', godot, '--require-verified')
  const t0 = Date.now()
  const run = spawnSync('node', args, { encoding: 'utf8' })
  const elapsed = Date.now() - t0
  process.stdout.write(run.stdout ?? ''); process.stderr.write(run.stderr ?? '')
  if (run.status !== 0) { console.error(`demo publish failed (exit ${run.status})`); process.exitCode = run.status ?? 1 }
  else {
    const v = JSON.parse(readFileSync(join(out, 'validation.json'), 'utf8'))
    console.log(`demo package: status=${v.status} verified=${v.verified} elapsed=${elapsed}ms host=${process.platform}`)
    console.log(`checks: ${v.checks.map((c) => `${c.id}:${c.status}`).join(' ')}`)
    const engineCheck = v.checks.find((c) => c.id === 'engine-play')
    if (v.verified && engineCheck?.status === 'pass') console.log('clean Godot fixture verified: engine pass incl. library pairing with both models and real hot-swap (attach front_left_wheel_Pivot module -> remove -> attach replacement; no node-path repair)')
    else console.log(`hot-swap NOT claimed: engine-play=${engineCheck?.status ?? 'absent'} verified=${v.verified} (missing anchor/replacement would fail hot_swap.ok and block verification)`)
    // Positive verify path (full recompute), then negative same-length corruption.
    const okVerify = spawnSync('node', [join(here, 'main.mjs'), '--verify', out], { encoding: 'utf8' })
    process.stdout.write(okVerify.stdout ?? ''); process.stderr.write(okVerify.stderr ?? '')
    console.log(`positive verify of published package: exit=${okVerify.status} (expect 0)`)
    const lib = join(out, 'animations', 'drive.glb')
    const receipt = JSON.parse(readFileSync(join(out, 'receipt.json'), 'utf8'))
    const entry = receipt.files.find((f) => f.path === 'animations/drive.glb')
    const bytes = new Uint8Array(readFileSync(lib))
    const origLen = bytes.length
    bytes[64] = bytes[64] ^ 0xff // same length: byteLength-only checks would miss this
    writeFileSync(lib, bytes)
    const badVerify = spawnSync('node', [join(here, 'main.mjs'), '--verify', out], { encoding: 'utf8' })
    process.stdout.write(badVerify.stdout ?? ''); process.stderr.write(badVerify.stderr ?? '')
    console.log(`negative check: animations/drive.glb same-length corrupt (${origLen} bytes, receipt sha256 expects ${entry.sha256.slice(0, 12)}…); verify exit=${badVerify.status} (expect 6, names animations/drive.glb, no verified claim)`)
  }
} finally {
  if (!keep) rmSync(work, { recursive: true, force: true })
}
