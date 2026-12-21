import { performance } from 'node:perf_hooks'
import { createAgentStressFixture } from '../../src/editor/agentStressFixture.ts'
import { EditorSession } from '../../src/editor/session.ts'
import { createLiveEditorApi } from '../../src/scripting/liveEditorApi.ts'

const document = createAgentStressFixture()
const session = new EditorSession(document)
const api = createLiveEditorApi({ session })

const queries = [
  { kind: 'summary' },
  { kind: 'simplify-preview', groupId: 'environment' },
  {
    kind: 'motion-analysis',
    clipId: 'clip-0',
    targetIds: ['fold-0'],
    frameRange: { start: 0, end: 24, step: 2 },
  },
]

// Measure the actual renderer adapter over a local structured-clone channel.
// The transport number excludes native IPC and must not be used as socket latency.
import { createDesktopSceneClient } from '../../src/scripting/desktopSceneClient.ts'
const channel = { onmessage: null }
const grant = { grantId: 'grant', attachmentId: 'attachment', clientName: 'benchmark', projectGeneration: 1 }
let resolveReply, entered, finished
const client = createDesktopSceneClient({
  api: { ...api, inspectDetails(query) {
    entered = performance.now()
    try { return api.inspectDetails(query) } finally { finished = performance.now() }
  } },
  getGeneration: () => 1,
  createChannel: () => channel,
  invoke: async (command, args) => {
    if (command === 'scene_reply') resolveReply(structuredClone(args.result))
    return { registrationId: 'benchmark', projectGeneration: 1, projectName: document.name, activeGrant: grant }
  },
})
await client.subscribeScene(document.name)
async function bridgeSample(query, iteration) {
  const start = performance.now()
  const response = new Promise(resolve => { resolveReply = resolve })
  const event = structuredClone({ type: 'request', request: {
    requestId: query.kind + iteration, attachmentId: grant.attachmentId, grantId: grant.grantId,
    action: 'inspect', query, expiresAt: Date.now() + 30000,
  } })
  const queued = performance.now()
  queueMicrotask(() => channel.onmessage(event))
  const reply = await response
  const end = performance.now()
  if (reply.kind !== 'result') throw new Error(JSON.stringify(reply))
  return { queueMs: entered - queued, rendererMs: finished - entered,
    localTransportMs: queued - start + end - finished, responseBytes: Buffer.byteLength(JSON.stringify(reply.data)) }
}
const results = []
for (const query of queries) {
  const samples = []
  for (let iteration = 0; iteration < 2; iteration += 1) {
    const beforeRevision = session.revision
    const beforeUndo = session.canUndo
    const started = performance.now()
    const result = await api.inspectDetails(query)
    const elapsedMs = performance.now() - started
    const bridge = await bridgeSample(query, iteration)
    if (session.revision !== beforeRevision || session.canUndo !== beforeUndo) {
      throw new Error(`${query.kind} inspection mutated the session`)
    }
    const bytes = Buffer.byteLength(JSON.stringify(result))
    samples.push({ bridge, iteration, elapsedMs, responseBytes: bytes })
  }
  results.push({ query, samples })
}

process.stdout.write(`${JSON.stringify({
  fixture: { triangles: document.parts.reduce((sum,p) => sum + p.mesh.faces.reduce((n,f) => n + f.vertexIds.length - 2,0),0), parts: document.parts.length, clips: document.clips.length, cameras: document.cameras?.length ?? 0 },
  results,
}, null, 2)}\n`)
