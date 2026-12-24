import { beforeAll, describe, expect, it, vi } from 'vitest'
import { armDocument, armRows, boundArmDocument } from './partSkin.fixture'

class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}
beforeAll(() => { vi.stubGlobal('FileReader', TestFileReader) })
import {
  clonePartSkinRecord, skinRecordFor, validatePartSkinRecords,
} from './partSkin'
import { duplicatePart, mirrorPart } from './copyPart'
import { clearSharedRig } from './sharedRig'
import { remapComponentDocument } from './componentInsert'
import { exportProjectGlb } from '../export/exportGlb'
import { buildSceneGlb } from '../scripting/sceneExport'
import { analyzeAsset } from '../scripting/assetCheck'
import { EditorSession } from './session'
import { skinBindEdit, planSkinBind } from './partSkin'

describe('S3 skin guards on mutation paths', () => {
  it('duplicatePart rekeys every skin row onto the copy vertex ids', () => {
    const bound = boundArmDocument()
    const result = duplicatePart(bound, 'part-arm')
    const source = skinRecordFor(bound, 'part-arm')!
    const copy = skinRecordFor(result.document, result.partId)!
    expect(copy.partId).toBe(result.partId)
    expect(copy.rows).toHaveLength(source.rows.length)
    const idBySource = new Map(
      [...result.vertexIdBySourceId.entries()],
    )
    for (const row of source.rows) {
      const copied = copy.rows.find((r) => r.vertexId === idBySource.get(row.vertexId))
      expect(copied?.influences).toEqual(row.influences)
    }
    expect(validatePartSkinRecords(result.document).filter((i) => i.path.startsWith('skins')))
      .toEqual([])
    // Source record untouched.
    expect(skinRecordFor(result.document, 'part-arm')).toEqual(source)
  })

  it('mirrorPart refuses a skinned part naming the rest-snapshot loss', () => {
    const bound = boundArmDocument()
    expect(() => mirrorPart(bound, 'part-arm', 'x')).toThrow(/mirroring bound part "part-arm"/)
    // Unskinned mirror behavior is unchanged.
    expect(() => mirrorPart(armDocument(), 'part-arm', 'x')).not.toThrow()
  })

  it('clearSharedRig refuses while skins reference its bindings', () => {
    const bound = boundArmDocument()
    expect(() => clearSharedRig(bound)).toThrow(/"part-arm".*unbind explicitly/)
    expect(clearSharedRig(armDocument()).sharedRig).toBeUndefined()
  })

  it('component insertion refuses weighted source data', () => {
    const bound = boundArmDocument()
    expect(() => remapComponentDocument(armDocument(), bound, 'sk'))
      .toThrow(/native skin data.*would drop them|component insertion cannot rekey/)
    expect(() => remapComponentDocument(armDocument(), armDocument(), 'plain')).not.toThrow()
  })

  it('static GLB export refuses skinned documents; unskinned exports unchanged', async () => {
    const bound = boundArmDocument()
    await expect(exportProjectGlb(bound, { mode: 'model-only' }))
      .rejects.toThrow(/silently drop/)
    await expect(exportProjectGlb(bound))
      .rejects.toThrow(/skinned-export-unsupported|silently drop/)
    await expect(exportProjectGlb(armDocument(), { mode: 'model-only' }))
      .resolves.toBeInstanceOf(ArrayBuffer)
    // S6: the default rigid animation-library profile is a mixed-profile
    // refusal for a skin-v1 document (it would drop the skin declaration);
    // the validated skeletal library path is the allowed route.
    await expect(exportProjectGlb(bound, {
      mode: 'animation-library', clipIds: ['bend'],
    })).rejects.toThrow(/Mixed export profiles refused.*skeletal/i)
    await expect(exportProjectGlb(bound, {
      profile: 'skeletal', mode: 'animation-library', clipIds: ['bend'],
    })).resolves.toBeInstanceOf(ArrayBuffer)
    await expect(exportProjectGlb(bound, { profile: 'skeletal', mode: 'model-only' }))
      .resolves.toBeInstanceOf(ArrayBuffer)
    // Wrong-profile mismatches refuse by name in both directions.
    await expect(exportProjectGlb(armDocument(), {
      profile: 'skeletal', mode: 'animation-library', clipIds: ['bend'],
    })).rejects.toThrow(/Mixed export profiles refused|skin-v1|persisted native skin/)
  })

  it('sceneExport static scope refuses skinned geometry with the skin code', async () => {
    const bound = boundArmDocument()
    await expect(buildSceneGlb(bound, 0, { baseRevision: 0 })).rejects.toMatchObject({
      code: 'skinned-export-unsupported',
    })
    await expect(buildSceneGlb(armDocument(), 0, { baseRevision: 0 })).resolves.toMatchObject({
      mediaType: 'model/gltf-binary',
    })
  })

  it('assetCheck reports skinned subtrees unavailable for static export', () => {
    const bound = boundArmDocument()
    const result = analyzeAsset(bound, 'g-shoulder')
    const check = result.checks.find((c) => c.id === 'static-export')
    expect(check?.status).toBe('unavailable')
    expect(check?.nodeIds).toContain('part-arm')
    expect(result.diagnostics.some((d) => d.code === 'skinned-export-unsupported')).toBe(true)
    const plain = analyzeAsset(armDocument(), 'g-shoulder')
    expect(plain.checks.find((c) => c.id === 'static-export')).toBeUndefined()
  })

  it('session bind + checkpoint roundtrip keeps the record by value', () => {
    const session = new EditorSession(armDocument())
    expect(session.apply(skinBindEdit(planSkinBind(session.document, 'part-arm', armRows)))).toBe(true)
    const record = clonePartSkinRecord(skinRecordFor(session.document, 'part-arm')!)
    const checkpoint = session.createCheckpoint('bound')
    session.apply((doc) => ({ ...doc, skins: undefined } as typeof doc))
    session.restoreCheckpoint(checkpoint.id, session.revision)
    expect(skinRecordFor(session.document, 'part-arm')).toEqual(record)
  })
})

describe('bind matrix TRS validation (S3)', () => {
  function withMatrix(mutate: (m: number[]) => void) {
    const bound = boundArmDocument()
    const record = clonePartSkinRecord(skinRecordFor(bound, 'part-arm')!)
    mutate(record.meshToRigAtBind)
    return {
      ...bound,
      skins: bound.skins!.map((s) => (s.partId === 'part-arm' ? record : s)),
    } as typeof bound
  }
  const skinIssues = (doc: ReturnType<typeof withMatrix>) =>
    validatePartSkinRecords(doc).filter((i) => i.path.includes('meshToRigAtBind'))

  it('rejects a reflected bind matrix (negative determinant)', () => {
    // Negate the X basis column (elements 0,1,2): determinant flips sign.
    const doc = withMatrix((m) => { m[0] = -m[0]; m[1] = -m[1]; m[2] = -m[2] })
    const issues = skinIssues(doc)
    expect(issues.map((i) => i.message).join('; ')).toMatch(/"part-arm".*negative determinant/)
  })

  it('rejects a sheared bind matrix naming part and field', () => {
    // Add half the Y column into the X column: basis no longer orthogonal.
    const doc = withMatrix((m) => { m[0] += 0.5 * m[4]; m[1] += 0.5 * m[5]; m[2] += 0.5 * m[6] })
    const issues = skinIssues(doc)
    expect(issues.map((i) => i.message).join('; ')).toMatch(/"part-arm".*meshToRigAtBind.*(shear|TRS)/)
  })

  it('accepts the unmodified proper-TRS bind matrix', () => {
    expect(skinIssues(boundArmDocument())).toEqual([])
  })
})
