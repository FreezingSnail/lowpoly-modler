import { encodeProjectArchive } from '../../../src/storage/projectArchive.ts'
import { runwayFixture, reviewQuery } from './fixture.mjs'
import { mixedFixture } from './mixed.mjs'
export { reviewQuery }
// G1: MODLER_PERF_FIXTURE=mixed loads the equal-scale mixed fixture instead of
// the repeat-heavy control. Default remains the historical control.
export const fixtureName = process.env.MODLER_PERF_FIXTURE === 'mixed'
  ? 'g1-mixed-305' : 'runway-synthetic-305'
export function archive() {
  const doc = fixtureName === 'g1-mixed-305' ? mixedFixture() : runwayFixture()
  return Buffer.from(encodeProjectArchive(doc)).toString('base64')
}
