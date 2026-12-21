import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

export const protocol = JSON.parse(readFileSync(new URL('./briefs.json', import.meta.url)))
const entries = Object.entries

export function score(run) {
  const expected = protocol.briefs[run.id]
  assert(Object.hasOwn(protocol.briefs, run.id), 'unknown brief')
  assert.equal(run.budget, protocol.budget, 'unequal tool budget')
  assert.deepEqual(run.views, protocol.views, 'unequal available views')
  for (const field of ['calls', 'corrections', 'exports']) {
    assert(Number.isSafeInteger(run[field]) && run[field] >= 0, 'invalid ' + field)
  }
  const landmarkErrors = {}
  const failures = []
  for (const [key, height] of entries(expected.landmarks)) {
    const measured = run.firstPass[key]
    assert(Number.isFinite(measured), 'missing first-pass landmark ' + key)
    landmarkErrors[key] = Math.abs(height - measured)
    if (landmarkErrors[key] > expected.tolerance + 1e-9) failures.push('landmark/' + key)
  }
  const mismatches = (field) => entries(expected[field]).filter(([key, value]) => {
    if (run[field]?.[key] === value) return false
    failures.push(field + '/' + key)
    return true
  }).length
  const attachmentErrors = mismatches('parents')
  const surfaceErrors = mismatches('surfaces')
  let contactErrors = 0
  for (const [frame, expectedHeight] of entries(expected.contact.heights)) {
    const actual = run.heights?.[frame]
    if (!Number.isFinite(actual) || Math.abs(actual - expectedHeight) > 0.005 + 1e-9) {
      failures.push('contact/' + frame)
      contactErrors++
    }
  }
  if (run.paintSide !== expected.paintSide) failures.push('paintSide')
  if (run.gesture !== 'V') failures.push('gesture')
  for (const field of ['lowerBody', 'propMotion', 'restPose']) {
    const before = run.before?.[field]
    if (typeof before !== 'string' || !before.trim() || before !== run.after?.[field]) failures.push(field)
  }
  if (run.cropReport?.tip !== expected.croppedTip || run.cropReport.frame !== expected.cropFrame) {
    failures.push('missedCrop')
  }
  if (!Number.isFinite(run.finalMarginPx) || run.finalMarginPx < 0) failures.push('finalCrop')
  if (run.exports > 0) failures.push('export')
  if (run.calls > protocol.budget) failures.push('overBudget')
  return { id: run.id, landmarkErrors, attachmentErrors, surfaceErrors, contactErrors,
    calls: run.calls, corrections: run.corrections, failures, passed: failures.length === 0 }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = process.argv.slice(2)
  assert(paths.length > 0, 'Usage: node score.mjs observations.json [...]')
  const results = paths.map(path => score(JSON.parse(readFileSync(path, 'utf8'))))
  console.log(JSON.stringify(results, null, 2))
  if (results.some(result => !result.passed)) process.exitCode = 1
}
