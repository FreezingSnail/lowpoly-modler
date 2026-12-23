import { encodeProjectArchive } from '../../../src/storage/projectArchive.ts'
import { runwayFixture, reviewQuery } from './fixture.mjs'
export { reviewQuery }
export function archive() {
  return Buffer.from(encodeProjectArchive(runwayFixture())).toString('base64')
}
