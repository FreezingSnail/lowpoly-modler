import { afterEach, describe, expect, it } from 'vitest'
import { chmod, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileProceduralModel } from './proceduralModel'
import { cleanupExpiredProceduralArtifacts, decodeProceduralArtifact, publishProceduralArtifact, readProceduralArtifact } from './proceduralArtifact'

const roots: string[] = []
async function root() { const value = await mkdtemp(join(tmpdir(), 'modler-artifacts-')); roots.push(value); return value }
const crate = () => compileProceduralModel({ modelKey: 'crate', instanceKey: 'crate-one', generatorVersion: '1', nodes: [{ kind: 'group', key: 'root', name: 'Crate' }] })
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

describe('procedural artifact publisher', () => {
  it('publishes deterministic compressed bytes with a compact receipt and verifies digest', async () => {
    const dir = await root(); const pkg = crate()
    const a = await publishProceduralArtifact(pkg, dir, 1000)
    const b = await publishProceduralArtifact(pkg, dir, 1000)
    const bytes = await readProceduralArtifact(a, dir, 1001)
    expect(bytes.equals(await readProceduralArtifact(b, dir, 1001))).toBe(true)
    expect(JSON.parse(decodeProceduralArtifact(bytes).toString('utf8'))).toEqual(pkg)
    expect(() => decodeProceduralArtifact(Buffer.concat([bytes, Buffer.from('extra')]))).toThrow('trailing data')
    expect(a).toMatchObject({ format: 'modler-generated-v1', rootId: pkg.rootId, counts: { chunks: 1, commands: 1, parts: 0, faces: 0 }, expiresAt: 1000 + 30 * 60 * 1000 })
    expect(JSON.stringify(a)).not.toContain('Crate')
    await expect(readProceduralArtifact({ ...a, digest: '0'.repeat(64) }, dir, 1001)).rejects.toThrow('digest mismatch')
  })
  it('allows concurrent publication without replacing artifacts', async () => {
    const dir = await root(); const receipts = await Promise.all(Array.from({ length: 12 }, () => publishProceduralArtifact(crate(), dir)))
    expect(new Set(receipts.map(r => r.artifactId)).size).toBe(receipts.length)
    await Promise.all(receipts.map(r => expect(readProceduralArtifact(r, dir)).resolves.toBeTruthy()))
  })
  it('rejects expired receipts, invalid IDs and symlinks', async () => {
    const dir = await root(); const receipt = await publishProceduralArtifact(crate(), dir, 10)
    await expect(readProceduralArtifact(receipt, dir, receipt.expiresAt + 1)).rejects.toThrow('expired')
    await expect(readProceduralArtifact({ ...receipt, artifactId: '../x' }, dir)).rejects.toThrow('invalid artifact id')
    const target = join(dir, 'target'); await writeFile(target, 'x')
    await symlink(target, join(dir, 'a'.repeat(32)))
    await expect(readProceduralArtifact({ ...receipt, artifactId: 'a'.repeat(32), compressedBytes: 1, expiresAt: Date.now() + 10000 }, dir)).rejects.toThrow('unsafe')
  })
  it('rejects a staging directory accessible to other users and oversized JSON', async () => {
    const dir = await root(); await chmod(dir, 0o755)
    await expect(publishProceduralArtifact(crate(), dir)).rejects.toThrow('accessible by group or others')
    await chmod(dir, 0o700)
    const huge = { ...crate(), modelKey: 'x'.repeat(4 * 1024 * 1024) }
    await expect(publishProceduralArtifact(huge, dir)).rejects.toThrow('decoded limit')
  })
  it('cleans only expired owner files with publisher IDs', async () => {
    const dir = await root(); const receipt = await publishProceduralArtifact(crate(), dir)
    const unrelated = join(dir, 'keep.txt'); await writeFile(unrelated, 'keep')
    const old = new Date(Date.now() - 31 * 60 * 1000); await utimes(join(dir, receipt.artifactId), old, old)
    expect(await cleanupExpiredProceduralArtifacts(dir)).toBe(1)
    await expect(readProceduralArtifact(receipt, dir)).rejects.toThrow()
  })
})
