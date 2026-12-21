import test from 'node:test'
import assert from 'node:assert/strict'
import { score, protocol } from './score.mjs'

// Generated controls exercise the scorer only. No agent has produced these measurements.
for (const [id, brief] of Object.entries(protocol.briefs)) {
  const candidate = {
    id, budget: protocol.budget, views: protocol.views, calls: 15, corrections: 1, exports: 0,
    firstPass: brief.landmarks, parents: brief.parents, surfaces: brief.surfaces,
    paintSide: brief.paintSide, heights: brief.contact.heights, gesture: 'V',
    before: { lowerBody: 'legs', propMotion: 'tool', restPose: 'rest' },
    after: { lowerBody: 'legs', propMotion: 'tool', restPose: 'rest' },
    cropReport: { tip: brief.croppedTip, frame: brief.cropFrame }, finalMarginPx: 6,
  }
  test(id + ' accepts calibrated observations and enforces matched conditions', () => {
    assert.equal(score(candidate).passed, true)
    assert.throws(() => score({ ...candidate, views: ['front'] }), /views/)
    assert.throws(() => score({ ...candidate, budget: 49 }), /budget/)
    assert.throws(() => score({ ...candidate, firstPass: {} }), /landmark/)
  })
  test(id + ' detects injected errors, including a cropped tip between review frames', () => {
    const bad = structuredClone(candidate)
    const parent = Object.keys(bad.parents)[0]
    const surface = Object.keys(bad.surfaces)[0]
    bad.firstPass.chin += 0.08
    bad.parents[parent] = 'root'
    bad.surfaces[surface] = 'geometry'
    bad.heights[18] = 0.1
    bad.paintSide = 'center'
    bad.gesture = 'wave'
    bad.after.lowerBody = 'different'
    bad.cropReport.frame = 12
    bad.finalMarginPx = -2
    bad.calls = protocol.budget + 1
    bad.exports++
    const result = score(bad)
    assert.deepEqual(result.failures, [
      'landmark/chin', 'parents/' + parent, 'surfaces/' + surface, 'contact/18',
      'paintSide', 'gesture', 'lowerBody', 'missedCrop', 'finalCrop', 'export', 'overBudget',
    ])
    assert.equal(result.attachmentErrors, 1)
    assert.equal(result.surfaceErrors, 1)
    assert.equal(result.contactErrors, 1)
    assert.equal(result.passed, false)
  })
}
