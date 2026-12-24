import { describe, expect, it } from 'vitest'
import { unzipSync } from 'fflate'
import { armDocument, boundArmDocument } from '../editor/partSkin.fixture'
import { partSkinsEqual, skinRecordFor } from '../editor/partSkin'
import { decodeProjectArchive, encodeProjectArchive } from './projectArchive'
import {
  PROJECT_FORMAT_VERSION,
  parseProjectManifest, serializeProjectManifest, validateProjectManifest,
} from './projectManifest'
import { ProjectArchiveIncrementalEncoder } from './projectArchiveIncremental'
import { FakeIncrementalArchiveWorker } from './projectArchiveIncremental.testSupport'

function manifestJson(bytes: Uint8Array): Record<string, unknown> {
  const entries = unzipSync(bytes)
  const key = Object.keys(entries).find((k) => k.endsWith('manifest.json') || k === 'project.json')
  if (key === undefined) throw new Error(`no manifest entry in archive: ${Object.keys(entries).join(', ')}`)
  return JSON.parse(new TextDecoder().decode(entries[key])) as Record<string, unknown>
}

describe('skin archive fidelity (S3, format v35)', () => {
  it('full archive round-trip preserves skin rows, matrix and bind identity', () => {
    const bound = boundArmDocument()
    const bytes = encodeProjectArchive(bound)
    const manifest = manifestJson(bytes)
    expect(manifest.formatVersion).toBe(35)
    expect(Array.isArray(manifest.skins)).toBe(true)
    const reopened = decodeProjectArchive(bytes)
    expect(partSkinsEqual(reopened.skins, bound.skins)).toBe(true)
    expect(skinRecordFor(reopened, 'part-arm')?.family).toEqual(skinRecordFor(bound, 'part-arm')?.family)
    expect(skinRecordFor(reopened, 'part-arm')?.meshToRigAtBind)
      .toEqual(skinRecordFor(bound, 'part-arm')?.meshToRigAtBind)
  })

  it('legacy documents stay byte-identical: no skins field, version below 35', () => {
    const plain = armDocument()
    const manifest = serializeProjectManifest(plain)
    expect(manifest.formatVersion).toBe(34) // skeletal profile only (S1)
    expect('skins' in manifest).toBe(false)
    const reopened = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => new Uint8Array(0),
    )
    expect(reopened.skins).toBeUndefined()
    // A completely plain (non-skeletal) doc keeps its low version too.
    const noRig = { ...plain, sharedRig: undefined }
    const low = serializeProjectManifest(noRig)
    expect(low.formatVersion).toBeLessThan(35)
    expect('skins' in low).toBe(false)
  })

  it('simulated older readers reject v35 skins explicitly instead of stripping', () => {
    const bound = boundArmDocument()
    const manifest = serializeProjectManifest(bound) as unknown as Record<string, unknown>
    const downgraded = { ...manifest, formatVersion: 34 }
    const issues = validateProjectManifest(downgraded)
    expect(issues.some((i) => i.path === 'skins' && /formatVersion 35/.test(i.message))).toBe(true)
    expect(() => parseProjectManifest(downgraded, () => new Uint8Array(0))).toThrow()
    // From-the-future version is rejected too.
    const future = { ...manifest, formatVersion: PROJECT_FORMAT_VERSION + 1 }
    expect(validateProjectManifest(future).some((i) => /unsupported formatVersion/.test(i.message))).toBe(true)
  })

  it('malformed weights in a manifest are rejected at load, not silently repaired', () => {
    const bound = boundArmDocument()
    const manifest = serializeProjectManifest(bound) as unknown as Record<string, any>
    manifest.skins[0].rows[0].influences[0].weight = 7
    const issues = validateProjectManifest(manifest)
    expect(issues.some((i) => /sum to 7/.test(i.message))).toBe(true)
    expect(() => parseProjectManifest(manifest, () => new Uint8Array(0))).toThrow()
  })

  it('incremental worker encode preserves skins (real worker state path)', async () => {
    const bound = boundArmDocument()
    const encoder = new ProjectArchiveIncrementalEncoder({
      workerFactory: () => new FakeIncrementalArchiveWorker(),
      output: 'base64',
    })
    const handle = encoder.encode(bound, { generation: 0, lifecycleGeneration: 0 })
    const raw = await handle.promise
    expect(typeof raw).toBe('string')
    const bytes = new Uint8Array(Buffer.from(raw as string, 'base64'))
    const reopened = decodeProjectArchive(bytes)
    expect(partSkinsEqual(reopened.skins, bound.skins)).toBe(true)
  })
})
