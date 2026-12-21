import { encode } from '@toon-format/toon'
import { createModelingSession } from '../modeling-session.mjs'

/** Deterministic, offline replay of repeated modeling reads. Counts describe this fixture only. */
export async function replayModelingSession() {
  const calls = []
  const inspectionTexts = []
  const requests = []
  let attempted = 0
  let revision = 12
  const callTool = async (tool, args = {}) => {
    calls.push({ tool, args })
    if (tool === 'get_modeling_reference') return { structuredContent: { topic: args.topic, bytes: 96 } }
    if (tool === 'render_scene') return { structuredContent: { revision, width: args.thumbnail ? 320 : 512, height: args.thumbnail ? 320 : 512 } }
    if (tool === 'apply_edits') { revision++; return { structuredContent: { ok: true, compact: { revision } } } }
    const kind = args.query?.kind
    const data = kind === 'summary'
      ? { kind: 'summary', projectName: 'Replay', generation: 'project#1.0.0.0', revision, counts: { parts: 4, clips: 2, cameras: 2 } }
      : kind === 'clips'
        ? { kind, revision, items: [{ id: 'door-open', duration: 1.2, frameRate: 30 }], nextCursor: null }
        : kind === 'cameras'
          ? { kind, revision, items: [{ id: 'front' }, { id: 'side' }], nextCursor: null }
          : { kind, revision, clipId: 'door-open', nodeIds: ['door', 'handle'], channels: ['rotation'], items: [{ nodeId: 'door', frame: 6, rotation: { x: 0, y: 0, z: 0.7, w: 1 } }], nextCursor: null }
    const text = `# TOON 4.4\n${encode(data)}`
    inspectionTexts.push(text)
    return { content: [{ type: 'text', text }] }
  }
  const session = createModelingSession({ callTool, generation: 2, client: 'benchmark', role: 'editor' })
  const call = session.call.bind(session)
  session.call = (...args) => { attempted++; requests.push({ tool: args[0], args: args[1] ?? {} }); return call(...args) }
  await session.call('inspect_scene', { query: { kind: 'summary' } })
  const pinned = (kind, scope = {}) => session.call('inspect_scene', { query: { kind, ...scope } }, { pinned: true })
  await Promise.all([pinned('clips'), pinned('cameras'), pinned('keys', { clipId: 'door-open', nodeIds: ['door', 'handle'], channels: ['rotation'] })])
  // Repeat the exact reads as a multi-view animation review would.
  await Promise.all([pinned('clips'), pinned('cameras'), pinned('keys', { clipId: 'door-open', nodeIds: ['door', 'handle'], channels: ['rotation'] })])
  await session.call('get_modeling_reference', { topic: 'command', name: 'set-key' })
  await session.call('get_modeling_reference', { topic: 'command', name: 'set-key' })
  await session.call('render_scene', { cameraId: 'front', clipId: 'door-open', frame: 6, thumbnail: true, baseRevision: revision })
  await session.call('render_scene', { cameraId: 'side', clipId: 'door-open', frame: 6, thumbnail: true, baseRevision: revision })
  await session.call('apply_edits', { dslVersion: 1, baseRevision: revision, commands: [{ type: 'set-key', clipId: 'door-open', nodeId: 'door', frame: 6, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0.75, w: 1 } }], includeCompactResult: true })
  await pinned('keys', { clipId: 'door-open', nodeIds: ['door', 'handle'], channels: ['rotation'] })
  return {
    scope: 'deterministic simulated tool-call replay; not a live editor measurement',
    calls: calls.length,
    recordedCalls: calls,
    attemptedRequests: attempted,
    requests,
    byTool: Object.fromEntries([...new Set(calls.map(call => call.tool))].sort().map(tool => [tool, calls.filter(call => call.tool === tool).length])),
    repeatedReadsAvoided: attempted - calls.length,
    referenceCalls: calls.filter(call => call.tool === 'get_modeling_reference').length,
    renderCalls: calls.filter(call => call.tool === 'render_scene').length,
    thumbnail: { source: [512, 512], output: [320, 320], pixels: 320 * 320, sourcePixels: 512 * 512, reduction: 1 - (320 * 320) / (512 * 512) },
    revisionAfterReceipt: session.revision,
    summaryCalls: calls.filter(call => call.tool === 'inspect_scene' && call.args.query?.kind === 'summary').length,
    inspectionTextBytes: inspectionTexts.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0),
  }
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(`# TOON 4.4\n${encode(await replayModelingSession())}`)
