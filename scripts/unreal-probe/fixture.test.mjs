import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildFixture, buildSyntheticGlb, writeFixture, RETIME_FRAMES, RETIME_SECONDS } from './fixture.mjs'
import { gltfPositionToUnrealCm } from './contract.mjs'

function decodeGlb(buffer) {
  expect(buffer.readUInt32LE(0)).toBe(0x46546c67)
  expect(buffer.readUInt32LE(4)).toBe(2)
  expect(buffer.readUInt32LE(8)).toBe(buffer.byteLength)
  const jsonLength = buffer.readUInt32LE(12)
  expect(buffer.readUInt32LE(16)).toBe(0x4e4f534a)
  const json = JSON.parse(buffer.subarray(20, 20 + jsonLength).toString('utf8'))
  const binHeaderOffset = 20 + jsonLength
  const binLength = buffer.readUInt32LE(binHeaderOffset)
  expect(buffer.readUInt32LE(binHeaderOffset + 4)).toBe(0x004e4942)
  expect(binHeaderOffset + 8 + binLength).toBe(buffer.byteLength)
  return { json, binLength }
}

describe('Unreal D7 synthetic fixture', () => {
  it('builds a structurally valid glTF 2.0 GLB with protocol markers', () => {
    const glb = buildSyntheticGlb()
    const { json, binLength } = decodeGlb(glb)
    expect(binLength).toBe(json.buffers[0].byteLength)
    expect(json.asset.version).toBe('2.0')
    expect(json.nodes.map((n) => n.name)).toContain('RefMeter')
    expect(json.nodes.map((n) => n.name)).toContain('MarkerXYZ')
    expect(json.nodes.map((n) => n.name)).toContain('JointNeck')
    expect(json.nodes.find((n) => n.name === 'RefMeter').extras.role).toBe('metre-reference')
    expect(json.nodes.find((n) => n.name === 'MarkerXYZ').translation).toEqual([1, 2, 3])
    expect(json.nodes.find((n) => n.name === 'ProbeFamily_Copy').extras.instanceOf).toBe('grp-source')
    expect(json.cameras).toHaveLength(2)
    expect(json.animations[0].name).toBe('ProbeSequence')
    expect(json.animations[0].channels).toHaveLength(2)
  })

  it('carries 1 m reference, asymmetric XYZ marker, two cuts, retimed +4 s variant and unchanged GLB', () => {
    const fx = buildFixture()
    expect(RETIME_SECONDS).toBe(4)
    expect(RETIME_FRAMES).toBe(96)
    expect(fx.markerRef.refMeter.sizeCm).toBe(100)
    expect(fx.markerRef.asymmetricMarker.expectedCm).toEqual(gltfPositionToUnrealCm({ x: 1, y: 2, z: 3 }))
    expect(fx.original.shot.cuts.map((c) => [c.outputFrame, c.spanEndOutputFrameExclusive])).toEqual([[0, 12], [12, 24]])
    expect(fx.retimed.shot.cuts.map((c) => [c.outputFrame, c.spanEndOutputFrameExclusive])).toEqual([[96, 108], [108, 120]])
    expect(fx.original.reference.events.length).toBe(4)
    expect(fx.retimed.reference.events.map((e) => e.outputFrame)).toEqual([96, 108, 108, 120])
    expect(fx.original.reference.samples).toHaveLength(6)
    expect(fx.retimed.reference.samples.every((s, i) => s.outputFrame === fx.original.reference.samples[i].outputFrame + 96)).toBe(true)
  })

  it('writes only to the disposable output dir and never mutates source fixture bytes', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'unreal-probe-fixture-'))
    try {
      const result = writeFixture(outDir)
      const glb = readFileSync(join(outDir, 'model.glb'))
      const retimedGlb = readFileSync(join(outDir, 'retimed/model.glb'))
      expect(glb.equals(retimedGlb)).toBe(true)
      expect(result.sourceFiles).toHaveLength(2)
      expect(result.sourceFiles[0].sha256).toBe(result.sourceFiles[1].sha256)
      expect(result.files.every((f) => !f.path.includes('..'))).toBe(true)
      expect(JSON.parse(readFileSync(join(outDir, 'cinematic/runtime-bake.json'), 'utf8')).kind).toBe('runtime-sequence-bake-sidecar')
      expect(JSON.parse(readFileSync(join(outDir, 'prefabs/prefab-families.json'), 'utf8')).integrity.sourcesMutated).toBe(false)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })
})
