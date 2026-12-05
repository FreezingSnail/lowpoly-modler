/**
 * Test-only WebSocket client. Node's built-in client cannot set an Origin
 * header, which the bridge deliberately requires for browser connections.
 */

import { createHash, randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'

function maskedFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  const mask = randomBytes(4)
  let header
  if (payload.length < 126) {
    header = Buffer.alloc(2)
    header[1] = 0x80 | payload.length
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  header[0] = 0x81
  const masked = Buffer.alloc(payload.length)
  for (let index = 0; index < payload.length; index += 1) {
    masked[index] = payload[index] ^ mask[index % 4]
  }
  return Buffer.concat([header, mask, masked])
}

function controlFrame(opcode, payload = Buffer.alloc(0)) {
  const mask = randomBytes(4)
  const masked = Buffer.alloc(payload.length)
  for (let index = 0; index < payload.length; index += 1) {
    masked[index] = payload[index] ^ mask[index % 4]
  }
  return Buffer.concat([
    Buffer.from([0x80 | opcode, 0x80 | payload.length]),
    mask,
    masked,
  ])
}

export class TestWebSocket {
  constructor(socket, initial) {
    this.socket = socket
    this.buffer = initial.length > 0 ? Buffer.from(initial) : Buffer.alloc(0)
    this.messages = []
    this.waiters = []
    this.closed = null
    this.closeWaiters = []

    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this.drain()
    })
    socket.on('close', () => {
      this.finish({ code: 1006, reason: 'socket closed' })
    })
    socket.on('error', () => {
      this.finish({ code: 1006, reason: 'socket error' })
    })
    this.drain()
  }

  drain() {
    while (true) {
      if (this.buffer.length < 2) {
        return
      }
      const first = this.buffer[0]
      const second = this.buffer[1]
      const opcode = first & 0x0f
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.buffer.length < 4) {
          return
        }
        length = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.buffer.length < 10) {
          return
        }
        length = Number(this.buffer.readBigUInt64BE(2))
        offset = 10
      }
      if (this.buffer.length < offset + length) {
        return
      }
      const payload = this.buffer.subarray(offset, offset + length)
      this.buffer = this.buffer.subarray(offset + length)

      if (opcode === 0x1) {
        this.push(JSON.parse(payload.toString('utf8')))
      } else if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        const reason =
          payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        this.finish({ code, reason })
      } else if (opcode === 0x9) {
        this.socket.write(controlFrame(0xa, payload))
      }
    }
  }

  push(message) {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) {
      waiter.resolve(message)
    } else {
      this.messages.push(message)
    }
  }

  finish(close) {
    if (this.closed !== null) {
      return
    }
    this.closed = close
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(
        new Error(`socket closed before message (${close.code} ${close.reason})`),
      )
    }
    for (const resolve of this.closeWaiters.splice(0)) {
      resolve(close)
    }
  }

  sendText(text) {
    if (this.closed !== null) {
      throw new Error('socket is closed')
    }
    this.socket.write(maskedFrame(text))
  }

  send(value) {
    this.sendText(JSON.stringify(value))
  }

  next(timeoutMs = 2000) {
    if (this.messages.length > 0) {
      return Promise.resolve(this.messages.shift())
    }
    if (this.closed !== null) {
      return Promise.reject(
        new Error(`socket closed (${this.closed.code} ${this.closed.reason})`),
      )
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (message) => {
          clearTimeout(timer)
          resolve(message)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      }
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index !== -1) {
          this.waiters.splice(index, 1)
        }
        reject(new Error(`timed out after ${timeoutMs}ms waiting for a message`))
      }, timeoutMs)
      this.waiters.push(waiter)
    })
  }

  async expectNoMessage(timeoutMs = 120) {
    try {
      const message = await this.next(timeoutMs)
      throw new Error(`unexpected message: ${JSON.stringify(message)}`)
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.startsWith('timed out') ||
          error.message.startsWith('socket closed'))
      ) {
        return
      }
      throw error
    }
  }

  waitForClose(timeoutMs = 2000) {
    if (this.closed !== null) {
      return Promise.resolve(this.closed)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timed out after ${timeoutMs}ms waiting for close`))
      }, timeoutMs)
      this.closeWaiters.push((close) => {
        clearTimeout(timer)
        resolve(close)
      })
    })
  }

  close() {
    if (this.closed === null) {
      try {
        this.socket.write(controlFrame(0x8, Buffer.from([0x03, 0xe8])))
      } catch {
        // Already gone.
      }
    }
    this.socket.destroy()
  }
}

export function openWebSocket(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const key = randomBytes(16).toString('base64')
    const headers = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
      ...(options.origin === undefined ? {} : { Origin: options.origin }),
      ...options.headers,
    }
    const request = httpRequest({
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers,
    })

    request.on('upgrade', (response, socket, head) => {
      const expected = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64')
      if (
        response.statusCode !== 101 ||
        response.headers['sec-websocket-accept'] !== expected
      ) {
        socket.destroy()
        reject(new Error('invalid websocket upgrade response'))
        return
      }
      resolve(new TestWebSocket(socket, head))
    })

    request.on('response', (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        body += chunk
      })
      response.on('end', () => {
        const error = new Error(
          `upgrade rejected with ${response.statusCode}: ${body.trim()}`,
        )
        error.statusCode = response.statusCode
        reject(error)
      })
    })

    request.on('error', reject)
    request.end()
  })
}
