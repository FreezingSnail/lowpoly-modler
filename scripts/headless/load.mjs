import fs from 'node:fs'
import { unzipSync } from 'fflate'
import { createTemplateDocument } from '../../src/editor/projectTemplates.ts'
import { decodeProjectArchive } from '../../src/storage/projectArchive.ts'

export function load(file) {
  if (!file) return createTemplateDocument('blank')
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.size > 64 * 1024 ** 2) throw Error('invalid-input')
  const bytes = fs.readFileSync(file)
  let expanded = 0, count = 0, pixels = 0
  const entries = unzipSync(bytes, { filter(entry) {
    expanded += entry.originalSize
    if (++count > 4096 || expanded > 256 * 1024 ** 2) throw Error('archive-too-large')
    return true
  } })
  for (const image of Object.values(entries)) {
    if (image.length < 24 || image[0] !== 137 || image[1] !== 80) continue
    const header = new DataView(image.buffer, image.byteOffset, image.length)
    pixels += header.getUint32(16) * header.getUint32(20)
    if (pixels > 32 * 1024 ** 2) throw Error('images-too-large')
  }
  return decodeProjectArchive(bytes)
}
