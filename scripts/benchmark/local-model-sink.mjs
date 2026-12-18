/**
 * Controlled local model-request sink for the C2 visibility probe.
 *
 * Binds only to 127.0.0.1 on an ephemeral port. The request body is parsed
 * transiently, handed to the caller's analyzer, and dropped; the sink retains
 * only aggregate request/byte counters and deterministic next-action replies.
 * It never logs, stores or echoes prompts, payloads, headers or paths.
 */
import { createServer } from 'node:http'

export const MODEL_SINK_BIND = '127.0.0.1'
export const MODEL_SINK_ENDPOINT = '/v1/model-request'
export const MODEL_SINK_MAX_BYTES = 1_048_576

export class ModelSinkError extends Error {
  constructor(code, message = code) {
    super(message)
    this.name = 'ModelSinkError'
    this.code = code
  }
}

function readBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    request.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > maxBytes) {
        reject(new ModelSinkError('request-too-large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', () => reject(new ModelSinkError('request-stream-error')))
  })
}

/**
 * Start the local sink. `onRequest(parsedBody, meta)` is awaited transiently;
 * return value is ignored so raw observations cannot leak into sink state.
 */
export async function startModelSink({
  onRequest = null,
  endpoint = MODEL_SINK_ENDPOINT,
  maxBytes = MODEL_SINK_MAX_BYTES,
} = {}) {
  if (onRequest !== null && typeof onRequest !== 'function') {
    throw new TypeError('onRequest must be a function or null')
  }
  if (typeof endpoint !== 'string' || !endpoint.startsWith('/')) {
    throw new TypeError('endpoint must start with /')
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError('maxBytes must be a positive integer')
  }
  const stats = {
    requests: 0,
    bytes: 0,
    rejected: 0,
    handlerErrors: 0,
  }

  const server = createServer(async (request, response) => {
    const sendJson = (status, value) => {
      const body = `${JSON.stringify(value)}\n`
      response.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      })
      response.end(body)
    }
    if (request.method !== 'POST' || request.url !== endpoint) {
      stats.rejected += 1
      sendJson(404, { ok: false, code: 'not-found' })
      request.resume()
      return
    }
    let raw
    try {
      raw = await readBody(request, maxBytes)
    } catch {
      stats.rejected += 1
      sendJson(413, { ok: false, code: 'request-too-large' })
      return
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      stats.rejected += 1
      sendJson(400, { ok: false, code: 'invalid-json' })
      return
    }
    stats.requests += 1
    stats.bytes += Buffer.byteLength(raw, 'utf8')
    try {
      if (onRequest !== null) {
        await onRequest(parsed, { requestBytes: Buffer.byteLength(raw, 'utf8') })
      }
    } catch {
      stats.handlerErrors += 1
      sendJson(500, { ok: false, code: 'analysis-error' })
      return
    }
    sendJson(200, { ok: true, nextAction: 'continue' })
  })

  await new Promise((resolve, reject) => {
    server.once('error', () => reject(new ModelSinkError('bind-failed')))
    server.listen(0, MODEL_SINK_BIND, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address !== 'object' || address.address !== MODEL_SINK_BIND) {
    server.close()
    throw new ModelSinkError('bind-unexpected')
  }
  const url = `http://${MODEL_SINK_BIND}:${address.port}${endpoint}`
  let closed = false
  return {
    url,
    host: MODEL_SINK_BIND,
    port: address.port,
    endpoint,
    stats: () => ({ ...stats }),
    async close() {
      if (closed) return
      closed = true
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

/** POST one JSON request to the local sink. Only loopback URLs are accepted. */
export async function sendModelRequest(url, payload) {
  let target
  try {
    target = new URL(url)
  } catch {
    throw new ModelSinkError('invalid-sink-url')
  }
  if (
    target.protocol !== 'http:' ||
    target.hostname !== MODEL_SINK_BIND ||
    target.username !== '' ||
    target.password !== ''
  ) {
    throw new ModelSinkError('invalid-sink-url')
  }
  const response = await fetch(target, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  let body
  try {
    body = await response.json()
  } catch {
    throw new ModelSinkError('invalid-sink-response')
  }
  if (!response.ok) {
    throw new ModelSinkError(
      typeof body?.code === 'string' ? body.code : 'sink-request-failed',
    )
  }
  return body
}
