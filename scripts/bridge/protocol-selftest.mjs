#!/usr/bin/env node
/**
 * Minimal bridge protocol self-test, not the final CLI.
 *
 * The real inspect/apply command belongs to lowpoly-modler-y4p.4. This script
 * proves the pair/forward contract by connecting to /cli, pairing with one
 * browser tab, printing an inspection and optionally forwarding one DSL batch.
 *
 *   node scripts/bridge/protocol-selftest.mjs --code <pairing-code>
 *   node scripts/bridge/protocol-selftest.mjs --code <code> --batch edit.json
 */

import { readFile } from 'node:fs/promises'

import { DEFAULT_BRIDGE_PORT } from '../../src/scripting/bridgeProtocol.ts'

function parseArgs(argv) {
  const options = {
    url: `ws://127.0.0.1:${DEFAULT_BRIDGE_PORT}/cli`,
    code: null,
    batch: null,
    timeoutMs: 15_000,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--url' || arg === '--code' || arg === '--batch') {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`${arg} requires a value`)
      }
      if (arg === '--url') options.url = value
      if (arg === '--code') options.code = value
      if (arg === '--batch') options.batch = value
      continue
    }
    throw new Error(`unknown argument ${arg}`)
  }
  return options
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.addEventListener('open', () => resolve(socket), { once: true })
    socket.addEventListener(
      'error',
      () => reject(new Error(`could not connect to ${url}`)),
      { once: true },
    )
  })
}

function createInbox(socket) {
  const messages = []
  const waiters = []
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    const waiter = waiters.shift()
    if (waiter !== undefined) {
      waiter.resolve(message)
    } else {
      messages.push(message)
    }
  })
  socket.addEventListener('close', (event) => {
    for (const waiter of waiters.splice(0)) {
      waiter.reject(
        new Error(`bridge closed (${event.code} ${event.reason ?? ''})`),
      )
    }
  })
  return {
    next(timeoutMs) {
      if (messages.length > 0) {
        return Promise.resolve(messages.shift())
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
          const index = waiters.indexOf(waiter)
          if (index !== -1) {
            waiters.splice(index, 1)
          }
          reject(new Error('timed out waiting for a bridge response'))
        }, timeoutMs)
        waiters.push(waiter)
      })
    },
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(
      'Usage: node scripts/bridge/protocol-selftest.mjs --code <pairing-code> ' +
        '[--url ws://127.0.0.1:8787/cli] [--batch batch.json]',
    )
    return 0
  }
  if (options.code === null) {
    throw new Error('--code is required; copy it from the Agent bridge panel')
  }

  const socket = await openSocket(options.url)
  const inbox = createInbox(socket)

  socket.send(
    JSON.stringify({
      type: 'pair',
      code: options.code,
      clientName: 'protocol self-test',
    }),
  )
  const paired = await inbox.next(options.timeoutMs)
  if (paired.type === 'error') {
    throw new Error(`${paired.code}: ${paired.message}`)
  }
  if (paired.type !== 'paired') {
    throw new Error(`unexpected pairing reply ${paired.type}`)
  }

  socket.send(
    JSON.stringify({
      type: 'inspect',
      token: paired.sessionToken,
      clientRequestId: 'selftest-inspect',
    }),
  )
  const inspect = await inbox.next(options.timeoutMs)
  if (inspect.type === 'error') {
    throw new Error(`${inspect.code}: ${inspect.message}`)
  }
  console.log(JSON.stringify(inspect.inspection, null, 2))

  if (options.batch !== null) {
    const batch = JSON.parse(await readFile(options.batch, 'utf8'))
    socket.send(
      JSON.stringify({
        type: 'apply',
        token: paired.sessionToken,
        batch,
        clientRequestId: 'selftest-apply',
      }),
    )
    const applied = await inbox.next(options.timeoutMs)
    if (applied.type === 'error') {
      throw new Error(`${applied.code}: ${applied.message}`)
    }
    console.log(JSON.stringify(applied.result, null, 2))
  }

  socket.close(1000, 'self-test complete')
  return 0
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
