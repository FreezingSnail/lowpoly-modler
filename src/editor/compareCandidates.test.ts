import { expect, it } from 'vitest'
import { createAgentStressFixture } from './agentStressFixture'
import { compareCandidates } from './compareCandidates'

it('compares all nine animated clips and detects damage invisible at rest', () => {
  const source = createAgentStressFixture()
  source.parts = source.parts.slice(0, 9)
  source.textures = []
  const damaged = structuredClone(source)
  for (const clip of source.clips) {
    clip.tracks[0].keys.find(k => k.frame === 11)!.position!.y = 1
  }
  const identical = compareCandidates(source, structuredClone(source), 6)
  expect(identical.clips).toHaveLength(9)
  expect(identical.passed).toBe(true)
  const report = compareCandidates(source, damaged)
  for (const clip of report.clips) {
    expect(clip.frames).toHaveLength(25)
    expect(clip.newContacts).toContainEqual({ partIds: ['fold-0', 'marker'], frames: [11] })
    expect(clip.views!.some(v => v.worstFrame === 11 && v.worstIoU < 0.98)).toBe(true)
  }
  expect(report.passed).toBe(false)
}, 30000)
