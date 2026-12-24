/**
 * Demo fixture writer for demo.mjs (run under tsx): encodes the two
 * production shared-car documents as disposable native archives.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCarDocument } from '../../src/export/godotWorkflowFixture.ts'
import { encodeProjectArchive } from '../../src/storage/projectArchive.ts'

const dir = process.argv[2]
if (dir === undefined) {
  console.error('usage: demo-fixtures.ts <dir>')
  process.exit(2)
}
writeFileSync(join(dir, 'car-a.lowpoly'), encodeProjectArchive(createCarDocument('a')))
writeFileSync(join(dir, 'car-b.lowpoly'), encodeProjectArchive(createCarDocument('b')))
