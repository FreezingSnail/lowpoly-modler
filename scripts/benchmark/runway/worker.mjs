// Node transport for the production worker entry. The caller deliberately
// starts a fresh worker per request, just as the live editor does.
import { parentPort } from 'node:worker_threads'

globalThis.self = globalThis
globalThis.postMessage = message => parentPort.postMessage(message)
await import('../../../src/editor/motionReview.worker.ts')
parentPort.on('message', data => self.onmessage({ data }))
