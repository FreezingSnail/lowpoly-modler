/** Offline comparison only. These shapes have no production projection. */
import assert from 'node:assert/strict'
import { decode, encode } from '@toon-format/toon'
import { evaluateToonInspectionPage, loadReplayEditor } from './context-replay.mjs'
import {
  TOON_LABEL,
  TOON_MIN_ROWS,
  TOON_MIN_SAVED_BYTES,
  TOON_MIN_SAVED_RATIO,
} from './toon-adapter.mjs'

const project = 'example/hadal-garden/Hadal-Garden-Titanium.lowpoly'
const { api, document, session } = await loadReplayEditor(project)
const revision = session.revision

// Measure complete pages separately. Combining rows across pages hides the
// repeated metadata and can turn a losing projection into an apparent win.
function replay(query) {
  const pages = []
  const costs = []
  let cursor = null
  do {
    const request = cursor ? { ...query, cursor } : query
    const json = JSON.stringify(api.inspectDetails(request))
    const canonical = JSON.parse(json)
    const current = evaluateToonInspectionPage({ kind: query.kind, canonical, originalText: json })
    assert.equal(current.decision.action, 'keep')
    assert.equal(current.chosenText, json)
    const body = encode(canonical)
    const restored = decode(body, { strict: true })
    assert.deepStrictEqual(restored, canonical)
    assert.equal(restored.revision, revision)
    assert.equal(restored.kind, query.kind)
    const jsonBytes = Buffer.byteLength(json)
    const toonBytes = Buffer.byteLength(TOON_LABEL + '\n' + body)
    const rows = (restored.items ?? restored.sheets).length
    const threshold = Math.max(TOON_MIN_SAVED_BYTES, jsonBytes * TOON_MIN_SAVED_RATIO)
    const passesSizeGuard = rows >= TOON_MIN_ROWS && jsonBytes - toonBytes >= threshold
    costs.push({ rows, jsonBytes, toonBytes, passesSizeGuard })
    pages.push(restored)
    const next = restored.nextCursor
    if (next) assert.ok(next.offset > (cursor?.offset ?? 0), 'cursor must advance')
    cursor = next
  } while (cursor)
  return { pages, costs }
}

const groups = replay({ kind: 'groups' })
const hierarchy = groups.pages.flatMap(page => page.items)
assert.deepStrictEqual(hierarchy.map(group => group.id), document.groups.map(group => group.id))
assert.ok(hierarchy.some(group => group.parentGroupId === 'nereid'))

const clipId = 'abyss-drift'
const nodeId = 'nereid'
const query = { kind: 'keys', clipId, nodeId }
const subtree = replay({ ...query, includeDescendants: true })
const exact = replay(query)
const keys = subtree.pages.flatMap(page => page.items)
const target = exact.pages.flatMap(page => page.items)
const clip = document.clips.find(clip => clip.id === clipId)
const track = clip.tracks.find(track => track.nodeId === nodeId)
assert.deepStrictEqual(target, keys.filter(key => key.nodeId === nodeId))
assert.deepStrictEqual(
  target,
  track.keys.map(key => ({ ...key, nodeId, authoredScale: key.scale !== undefined })),
)
assert.ok(keys.some(key => !key.authoredScale))
assert.ok(keys.some(key => key.frame === target[0].frame && key.nodeId !== nodeId))
assert.throws(() => api.inspectDetails({ ...query, nodeId: 'absent' }), { code: 'unknown-node' })
assert.equal(session.revision, revision)

function verifyStaleCursor() {
  const cursor = subtree.pages[0].nextCursor
  assert.ok(cursor)
  session.apply(current => ({ ...current, name: 'Disposable replay revision' }))
  assert.throws(
    () => api.inspectDetails({ ...query, includeDescendants: true, cursor }),
    { code: 'stale-revision' },
  )
}

const surface = replay({ kind: 'surface-analysis', groupId: nodeId, includeDescendants: true })
const first = surface.pages[0]
const sheets = surface.pages.flatMap(page => page.sheets)
assert.equal(sheets.length, first.sheetCount)
assert.equal(new Set(sheets.map(sheet => sheet.textureId)).size, first.sheetCount)
for (const page of surface.pages) {
  assert.deepStrictEqual(page.coverage, first.coverage)
  assert.deepStrictEqual(page.materials, first.materials)
  assert.equal(page.coverage.mapped.denominator, page.coverage.measuredArea)
  assert.equal(page.coverage.normalMapped.denominator, page.coverage.measuredArea)
  assert.equal(page.materials.assignedFaceCount + page.materials.unassignedFaceCount, page.faceCount)
  assert.equal(page.materials.distinctBindingCount, page.materials.top.length + page.materials.omittedCount)
  for (const colors of [page.baseColors, page.solidColors]) {
    assert.equal(colors.distinctCount, colors.top.length + colors.omittedCount)
  }
}
assert.equal(session.revision, revision)
verifyStaleCursor()

// Check both sides of the byte guard on this fixed scene. Passing the
// byte guard alone never qualifies a shape for the live adapter.
assert.deepStrictEqual(groups.costs.map(page => page.passesSizeGuard), [true, false])
assert.ok(subtree.costs.every(page => page.passesSizeGuard))
assert.ok(exact.costs.every(page => page.passesSizeGuard))
assert.ok(surface.costs.every(page => !page.passesSizeGuard))

function summarize({ costs }) {
  return {
    rows: costs.reduce((sum, page) => sum + page.rows, 0),
    jsonBytes: costs.reduce((sum, page) => sum + page.jsonBytes, 0),
    toonBytes: costs.reduce((sum, page) => sum + page.toonBytes, 0),
    pagesPassing: costs.filter(page => page.passesSizeGuard).length,
    pages: costs,
  }
}

console.log(JSON.stringify({
  project,
  disposition: 'hold',
  groups: summarize(groups),
  subtree: summarize(subtree),
  exact: summarize(exact),
  target: { clipId, nodeId, keyCount: target.length },
  surface: summarize(surface),
  materialIds: first.materials.top.map(row => row.materialId),
  mappedArea: first.coverage.mapped.area,
  measuredArea: first.coverage.measuredArea,
  omittedColors: first.baseColors.omittedCount,
}, null, 2))
