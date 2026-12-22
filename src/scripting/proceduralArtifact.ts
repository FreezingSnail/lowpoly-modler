import { createHash, randomBytes } from 'node:crypto'
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import { deflateSync, inflateSync } from 'node:zlib'
import { join, resolve } from 'node:path'
import type { ProceduralPackage } from './proceduralModel'

export const MAX_GENERATED_COMPRESSED_BYTES = 320 * 1024
export const MAX_GENERATED_JSON_BYTES = 4 * 1024 * 1024
export const GENERATED_ARTIFACT_TTL_MS = 30 * 60 * 1000
const ID_PATTERN = /^[a-f0-9]{32}$/

export type ProceduralArtifactReceipt = {
  artifactId: string
  digest: string
  compressedBytes: number
  uncompressedBytes: number
  counts: { chunks: number; commands: number; parts: number; faces: number }
  rootId: string
  format: string
  expiresAt: number
}

export function decodeProceduralArtifact(bytes: Buffer): Buffer {
  if (bytes.byteLength > MAX_GENERATED_COMPRESSED_BYTES) throw new Error('artifact compressed size is outside the allowed limit')
  try {
    const result = inflateSync(bytes, { maxOutputLength: MAX_GENERATED_JSON_BYTES, info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
    if (result.engine.bytesWritten !== bytes.byteLength) throw new Error('artifact contains trailing data')
    if (result.buffer.byteLength > MAX_GENERATED_JSON_BYTES) throw new Error('artifact decoded size is outside the allowed limit')
    return result.buffer
  } catch (error) {
    if (error instanceof Error && error.message.includes('trailing data')) throw error
    throw new Error('artifact could not be decompressed within bounds')
  }
}

export function configuredArtifactRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.MODLER_GENERATED_ARTIFACT_DIR
  if (!configured || !configured.trim()) throw new Error('generated artifact staging is not configured')
  return resolve(configured)
}

function packageBytes(pkg: ProceduralPackage): Buffer {
  const json = Buffer.from(JSON.stringify(pkg), 'utf8')
  if (json.byteLength > MAX_GENERATED_JSON_BYTES) throw new Error(`generated package exceeds decoded limit (${json.byteLength} > ${MAX_GENERATED_JSON_BYTES})`)
  return json
}

function counts(pkg: ProceduralPackage) {
  const commands = pkg.chunks.flatMap(chunk => chunk.commands)
  let faces = 0
  for (const command of commands) if (command.type === 'add-mesh') faces += command.faces.length
  return { chunks: pkg.chunks.length, commands: commands.length, parts: commands.filter(command => command.type === 'add-mesh').length, faces }
}

async function ensurePrivateRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink() || info.nlink < 2) throw new Error('artifact staging root must be a real private directory')
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('artifact staging root must be owned by the current user')
  if ((info.mode & 0o077) !== 0) throw new Error('artifact staging root must not be accessible by group or others')
}

/** Atomically publish one compressed package to an explicitly configured private staging root. */
export async function publishProceduralArtifact(pkg: ProceduralPackage, root = configuredArtifactRoot(), now = Date.now()): Promise<ProceduralArtifactReceipt> {
  const json = packageBytes(pkg)
  const compressed = deflateSync(json, { level: 9 })
  if (compressed.byteLength > MAX_GENERATED_COMPRESSED_BYTES) throw new Error(`generated package exceeds compressed limit (${compressed.byteLength} > ${MAX_GENERATED_COMPRESSED_BYTES})`)
  await ensurePrivateRoot(root)
  const artifactId = randomBytes(16).toString('hex')
  const temporary = join(root, '.' + artifactId + '.tmp')
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(compressed)
      await file.sync()
    } finally {
      await file.close()
    }
    // Link only a complete file. An existing receipt can never be overwritten.
    await link(temporary, join(root, artifactId))
  } finally {
    await unlink(temporary)
  }
  return {
    artifactId,
    digest: createHash('sha256').update(compressed).digest('hex'),
    compressedBytes: compressed.byteLength,
    uncompressedBytes: json.byteLength,
    counts: counts(pkg),
    rootId: pkg.rootId,
    format: pkg.format,
    expiresAt: now + GENERATED_ARTIFACT_TTL_MS,
  }
}

/** Securely read exactly the bytes named by a receipt and verify its digest and expiry. */
export async function readProceduralArtifact(receipt: Pick<ProceduralArtifactReceipt, 'artifactId' | 'digest' | 'compressedBytes' | 'expiresAt'>, root = configuredArtifactRoot(), now = Date.now()): Promise<Buffer> {
  if (!ID_PATTERN.test(receipt.artifactId)) throw new Error('invalid artifact id')
  if (!/^[a-f0-9]{64}$/.test(receipt.digest)) throw new Error('invalid artifact digest')
  if (!Number.isSafeInteger(receipt.expiresAt) || receipt.expiresAt < now) throw new Error('artifact receipt has expired')
  if (!Number.isSafeInteger(receipt.compressedBytes) || receipt.compressedBytes < 1 || receipt.compressedBytes > MAX_GENERATED_COMPRESSED_BYTES) throw new Error('artifact size is outside the allowed limit')
  await ensurePrivateRoot(root)
  const path = join(root, receipt.artifactId)
  const before = await lstat(path)
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size !== receipt.compressedBytes) throw new Error('artifact file is unsafe or has changed size')
  if (typeof process.getuid === 'function' && before.uid !== process.getuid()) throw new Error('artifact file is not owned by the current user')
  const file = await open(path, 'r')
  try {
    const opened = await file.stat()
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.size !== receipt.compressedBytes) throw new Error('artifact changed while opening')
    const bytes = Buffer.alloc(receipt.compressedBytes)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== bytes.length) throw new Error('artifact read was incomplete')
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== receipt.digest) throw new Error('artifact digest mismatch')
    return bytes
  } finally { await file.close() }
}

/** Remove only expired, regular, owner-owned artifacts with publisher IDs. */
export async function cleanupExpiredProceduralArtifacts(root = configuredArtifactRoot(), now = Date.now()): Promise<number> {
  await ensurePrivateRoot(root)
  let removed = 0
  for (const name of await readdir(root)) {
    if (!ID_PATTERN.test(name)) continue
    const path = join(root, name)
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (typeof process.getuid === 'function' && info.uid !== process.getuid())) continue
      // Publisher mtime is publication time; only files older than the fixed TTL are eligible.
      if (now - info.mtimeMs < GENERATED_ARTIFACT_TTL_MS) continue
      await unlink(path)
      removed++
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return removed
}
