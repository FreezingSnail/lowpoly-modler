import { decode } from '@toon-format/toon'

// The MCP helper emits a TOON comment as a self-identifying first line.
// Leave other tools and protocol errors to their own result handlers.
export function inspectionData(text) {
  if (typeof text !== 'string' || !text.startsWith('# TOON 4.4\n')) {
    throw new Error('Expected a TOON 4.4 inspection result')
  }
  return decode(text, { strict: true })
}
