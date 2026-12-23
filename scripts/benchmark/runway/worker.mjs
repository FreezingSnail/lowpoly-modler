// Node transport for the production worker entry. The pool may reuse this
// worker for sequential jobs (W1): the entry is stateless per message, so
// no per-request state is retained here either.
import { parentPort } from 'node:worker_threads'

globalThis.self = globalThis
globalThis.postMessage = message => parentPort.postMessage(message)
await import('../../../src/editor/motionReview.worker.ts')
parentPort.on('message', data => self.onmessage({ data }))
