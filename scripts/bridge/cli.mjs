#!/usr/bin/env node
/**
 * Loopback CLI for the optional local editor bridge.
 *
 * This is the real inspect/apply command promised by lowpoly-modler-y4p.4. It
 * pairs with one visible browser tab using the one-time code, then sends the
 * exact versioned edit DSL to the companion. Each invocation pairs once and
 * exits; the session token stays in memory on this socket only.
 *
 * Output contract:
 * - stdout is always one machine-readable JSON value (except `help`).
 * - stderr carries a short human-readable error.
 * - errors never echo the pairing code or the session token.
 *
 * Exit codes:
 *   0  success
 *   1  usage or caller input problem (bad arguments, malformed JSON,
 *      invalid batch returned by the editor)
 *   2  bridge/transport/protocol failure (pairing, disconnect, timeout)
 *   3  stale revision (apply rejected; inspect again)
 *
 * Run: node scripts/bridge/cli.mjs inspect [options]
 *      node scripts/bridge/cli.mjs apply --revision N [options]
 */

import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import {
  BRIDGE_CLI_PATH,
  BRIDGE_PROTOCOL_VERSION,
  DEFAULT_BRIDGE_PORT,
  isLoopbackHostname,
} from '../../src/scripting/bridgeProtocol.ts'

export const EXIT_OK = 0
export const EXIT_USAGE = 1
export const EXIT_BRIDGE = 2
export const EXIT_STALE = 3

export const DEFAULT_CLI_URL =
  `ws://127.0.0.1:${DEFAULT_BRIDGE_PORT}${BRIDGE_CLI_PATH}`
export const DEFAULT_TIMEOUT_MS = 15_000

const PAIRING_CODE_ENV = 'LOWPOLY_BRIDGE_PAIRING_CODE'
const MAX_PAIRING_CODE_LENGTH = 128
const MAX_INPUT_BYTES = 4 * 1024 * 1024

const HELP_TEXT = `Usage:
  node scripts/bridge/cli.mjs inspect [options]
  node scripts/bridge/cli.mjs apply --revision N [options]
  node scripts/bridge/cli.mjs help

Commands:
  inspect   Pair, read the open project revision and scene, print JSON.
  apply     Pair, send one versioned DSL batch, print the result JSON.
  help      Print this text.

Options:
  --url <ws://...>       Companion CLI endpoint (default ${DEFAULT_CLI_URL}).
  --timeout-ms <ms>      Whole-operation timeout (default ${DEFAULT_TIMEOUT_MS}).
  --pretty               Indent JSON output (default one line).
  --revision <n>         Required by apply: exact base revision from inspect.
  --file <path>          apply only: JSON batch file. "-" reads stdin.
  --stdin                apply only: read the JSON batch from stdin.
  --label <text>         apply only: override the batch label.
  --help, -h             Print this text.

Pairing code:
  Set ${PAIRING_CODE_ENV}, or run interactively and type it at the
  hidden prompt. Environment variables can be visible to local processes; the
  prompt does not echo. The code is single-use and expires after 2 minutes.

Batch input:
  Accepts either an array of commands, or an object with "commands" plus
  optional "label". "--revision" always supplies baseRevision. If the object
  also carries "baseRevision" or "dslVersion", they must match this CLI
  (baseRevision === --revision, dslVersion === 1).

Examples:
  npm run cli -- inspect
  npm run cli -- inspect --pretty
  npm run cli -- apply --revision 3 --file batch.json
  cat batch.json | npm run cli -- apply --revision 3 --stdin
`

/** A caller-facing failure with a stable code and exit status. */
export class CliError extends Error {
  constructor(code, message, exitCode, details = undefined) {
    super(message)
    this.name = 'CliError'
    this.code = code
    this.exitCode = exitCode
    this.details = details
  }
}

function usageError(message) {
  return new CliError('usage', message, EXIT_USAGE)
}

function bridgeError(code, message) {
  return new CliError(code, message, EXIT_BRIDGE)
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1]
  if (typeof value !== 'string' || value.length === 0) {
    throw usageError(`${flag} requires a value`)
  }
  return value
}

/**
 * Parse CLI arguments into a plain options object. `apply` requires an
 * explicit `--revision`; nothing is inferred from a previous request.
 */
export function parseArgs(argv) {
  const options = {
    command: 'help',
    url: DEFAULT_CLI_URL,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    pretty: false,
    revision: null,
    file: null,
    stdin: false,
    label: null,
    help: false,
  }

  const args = [...argv]
  const first = args.shift()
  if (first !== undefined) {
    if (first === 'help' || first === '--help' || first === '-h') {
      options.command = 'help'
      options.help = true
      return options
    }
    if (first === 'inspect' || first === 'apply') {
      options.command = first
    } else if (first.startsWith('-')) {
      throw usageError(`expected a command before ${first}`)
    } else {
      throw usageError(`unknown command "${first}"`)
    }
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--pretty') {
      options.pretty = true
      continue
    }
    if (arg === '--stdin') {
      options.stdin = true
      continue
    }
    if (arg === '--url' || arg === '--timeout-ms' || arg === '--revision' ||
        arg === '--file' || arg === '--label') {
      const value = takeValue(args, index, arg)
      index += 1
      if (arg === '--url') options.url = value
      if (arg === '--timeout-ms') {
        if (!/^\d+$/.test(value) || Number(value) <= 0) {
          throw usageError('--timeout-ms requires a positive integer')
        }
        options.timeoutMs = Number(value)
      }
      if (arg === '--revision') {
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
          throw usageError('--revision requires a non-negative integer')
        }
        options.revision = Number(value)
      }
      if (arg === '--file') options.file = value
      if (arg === '--label') {
        if (value.trim().length === 0 || value.length > 120) {
          throw usageError('--label requires 1-120 non-blank characters')
        }
        options.label = value
      }
      continue
    }
    throw usageError(`unknown argument "${arg}"`)
  }

  if (options.help) {
    return options
  }
  if (options.command === 'apply') {
    if (options.revision === null) {
      throw usageError('apply requires --revision <n> from inspect')
    }
    if (options.file !== null && options.stdin) {
      throw usageError('provide either --file or --stdin, not both')
    }
  } else if (options.command === 'inspect') {
    if (options.revision !== null || options.file !== null || options.stdin ||
        options.label !== null) {
      throw usageError('inspect does not accept apply-only options')
    }
  }

  return options
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Turn caller JSON plus the explicit revision into the exact DSL envelope the
 * bridge forwards. The editor validates command contents; this only shapes the
 * envelope and rejects ambiguous or conflicting input.
 */
export function buildBatch(input, revision, labelOverride = null) {
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw usageError('--revision must be a non-negative integer')
  }

  let commands
  let label = null
  if (Array.isArray(input)) {
    commands = input
  } else if (isRecord(input)) {
    const allowed = new Set(['dslVersion', 'baseRevision', 'label', 'commands'])
    for (const key of Object.keys(input)) {
      if (!allowed.has(key)) {
        throw usageError(`batch input has unknown field "${key}"`)
      }
    }
    if (input.dslVersion !== undefined && input.dslVersion !== 1) {
      throw usageError('batch dslVersion must be 1')
    }
    if (
      input.baseRevision !== undefined &&
      input.baseRevision !== revision
    ) {
      throw usageError(
        'batch baseRevision conflicts with --revision; edit the file or pass the matching revision',
      )
    }
    commands = input.commands
    if (input.label !== undefined) {
      if (typeof input.label !== 'string') {
        throw usageError('batch label must be a string')
      }
      label = input.label
    }
  } else {
    throw usageError('batch input must be a command array or an object')
  }

  if (!Array.isArray(commands)) {
    throw usageError('batch input requires a "commands" array')
  }
  if (labelOverride !== null) {
    label = labelOverride
  }

  const batch = {
    dslVersion: 1,
    baseRevision: revision,
    ...(label === null ? {} : { label }),
    commands,
  }
  return batch
}

async function readAll(stream) {
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    total += buffer.length
    if (total > MAX_INPUT_BYTES) {
      throw usageError('batch input is too large')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Read and parse the apply batch from a file, stdin or the given stream. */
export async function readBatchInput(options, stdin) {
  let text
  if (options.file !== null && options.file !== '-') {
    try {
      text = await readFile(options.file, 'utf8')
    } catch {
      throw usageError(`could not read batch file "${options.file}"`)
    }
  } else if (options.file === '-' || options.stdin || !stdin.isTTY) {
    text = await readAll(stdin)
  } else {
    throw usageError('provide --file <path> or pipe the JSON batch to stdin')
  }

  if (text.trim().length === 0) {
    throw usageError('batch input is empty')
  }

  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new CliError(
      'invalid-json',
      'batch input is not valid JSON',
      EXIT_USAGE,
    )
  }
  return value
}

/** Only loopback ws/wss `/cli` endpoints may receive the pairing code. */
export function normalizeCliEndpoint(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return null
  }
  if (!isLoopbackHostname(url.hostname)) {
    return null
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' ||
      url.hash !== '') {
    return null
  }
  if (url.pathname !== BRIDGE_CLI_PATH) {
    return null
  }
  return url.toString()
}

async function promptForPairingCode(stdin, stderr) {
  if (!stdin.isTTY) {
    throw usageError(
      `pairing code required; set ${PAIRING_CODE_ENV} or run interactively`,
    )
  }
  // A muted sink keeps readline from echoing the typed code.
  const muted = new Writable({
    write(_chunk, _encoding, callback) {
      callback()
    },
  })
  stderr.write('Pairing code (input hidden): ')
  const rl = createInterface({ input: stdin, output: muted, terminal: true })
  try {
    const answer = await rl.question('')
    return answer.trim()
  } finally {
    rl.close()
    stderr.write('\n')
  }
}

/** Resolve the one-time code without putting it on the command line. */
export async function loadPairingCode(env, stdin, stderr) {
  const fromEnv = env[PAIRING_CODE_ENV]
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    const code = fromEnv.trim()
    if (code.length > MAX_PAIRING_CODE_LENGTH) {
      throw usageError('pairing code is too long')
    }
    return code
  }
  const code = await promptForPairingCode(stdin, stderr)
  if (code.length === 0 || code.length > MAX_PAIRING_CODE_LENGTH) {
    throw usageError('pairing code is missing or too long')
  }
  return code
}

function openSocket(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let socket
    try {
      socket = new WebSocket(url)
    } catch {
      reject(bridgeError('bridge-closed', `could not connect to ${url}`))
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) {
        return
      }
      settled = true
      try {
        socket.close()
      } catch {
        // Nothing to clean up.
      }
      reject(bridgeError('timeout', `could not connect to ${url} in time`))
    }, timeoutMs)
    socket.addEventListener('open', () => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      resolve(socket)
    }, { once: true })
    socket.addEventListener('error', () => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      reject(bridgeError('bridge-closed', `could not connect to ${url}`))
    }, { once: true })
  })
}

function createInbox(socket) {
  const queue = []
  const waiters = []
  let closed = null

  function fail(error) {
    if (closed !== null) {
      return
    }
    closed = error
    for (const waiter of waiters.splice(0)) {
      waiter.reject(error)
    }
  }

  socket.addEventListener('message', (event) => {
    if (closed !== null) {
      return
    }
    let message
    try {
      message = JSON.parse(String(event.data))
    } catch {
      fail(bridgeError('bridge-protocol', 'bridge sent malformed JSON'))
      return
    }
    const waiter = waiters.shift()
    if (waiter !== undefined) {
      waiter.resolve(message)
    } else {
      queue.push(message)
    }
  })
  socket.addEventListener('close', (event) => {
    fail(
      bridgeError(
        'bridge-closed',
        `bridge connection closed (${event.code})`,
      ),
    )
  })
  socket.addEventListener('error', () => {
    fail(bridgeError('bridge-closed', 'bridge connection failed'))
  })

  return {
    next(timeoutMs) {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift())
      }
      if (closed !== null) {
        return Promise.reject(closed)
      }
      return new Promise((resolve, reject) => {
        let done = false
        const waiter = {
          resolve(value) {
            if (done) return
            done = true
            clearTimeout(timer)
            resolve(value)
          },
          reject(error) {
            if (done) return
            done = true
            clearTimeout(timer)
            reject(error)
          },
        }
        const timer = setTimeout(() => {
          if (done) return
          done = true
          const index = waiters.indexOf(waiter)
          if (index !== -1) {
            waiters.splice(index, 1)
          }
          reject(
            bridgeError(
              'timeout',
              `timed out after ${timeoutMs}ms waiting for the bridge`,
            ),
          )
        }, timeoutMs)
        waiters.push(waiter)
      })
    },
  }
}

function bridgeFailure(message) {
  if (message !== null && typeof message === 'object' && message.type === 'error') {
    return bridgeError(
      typeof message.code === 'string' ? message.code : 'bridge-error',
      typeof message.message === 'string'
        ? message.message
        : 'bridge rejected the request',
    )
  }
  return null
}

async function pair(inbox, socket, code, clientName, timeoutMs) {
  socket.send(JSON.stringify({ type: 'pair', code, clientName }))
  const message = await inbox.next(timeoutMs)
  const failure = bridgeFailure(message)
  if (failure !== null) {
    throw failure
  }
  if (
    message === null ||
    typeof message !== 'object' ||
    message.type !== 'paired' ||
    message.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
    typeof message.sessionToken !== 'string'
  ) {
    throw bridgeError('bridge-protocol', 'unexpected pairing response')
  }
  return message
}

async function closeSocket(socket) {
  if (socket === null) {
    return
  }
  try {
    if (socket.readyState === 1) {
      socket.close(1000, 'cli complete')
    } else if (socket.readyState !== 3) {
      socket.close()
    }
  } catch {
    // Already closed.
  }
}

async function withSession(options, code, run) {
  const url = normalizeCliEndpoint(options.url)
  if (url === null) {
    throw usageError(
      '--url must be a loopback ws:// or wss:// URL ending in /cli',
    )
  }
  const socket = await openSocket(url, options.timeoutMs)
  const inbox = createInbox(socket)
  try {
    const paired = await pair(
      inbox,
      socket,
      code,
      'lowpoly-cli',
      options.timeoutMs,
    )
    return await run(socket, inbox, paired.sessionToken)
  } finally {
    await closeSocket(socket)
  }
}

export async function inspectScene(options, code) {
  return withSession(options, code, async (socket, inbox, token) => {
    socket.send(
      JSON.stringify({
        type: 'inspect',
        token,
        clientRequestId: `inspect-${randomUUID()}`,
      }),
    )
    const message = await inbox.next(options.timeoutMs)
    const failure = bridgeFailure(message)
    if (failure !== null) {
      throw failure
    }
    if (
      message === null ||
      typeof message !== 'object' ||
      message.type !== 'inspect-result' ||
      typeof message.inspection !== 'object' ||
      message.inspection === null
    ) {
      throw bridgeError('bridge-protocol', 'unexpected inspection response')
    }
    return message.inspection
  })
}

export async function applyBatch(options, code, batch) {
  return withSession(options, code, async (socket, inbox, token) => {
    socket.send(
      JSON.stringify({
        type: 'apply',
        token,
        batch,
        clientRequestId: `apply-${randomUUID()}`,
      }),
    )
    const message = await inbox.next(options.timeoutMs)
    const failure = bridgeFailure(message)
    if (failure !== null) {
      throw failure
    }
    if (
      message === null ||
      typeof message !== 'object' ||
      message.type !== 'apply-result' ||
      typeof message.result !== 'object' ||
      message.result === null
    ) {
      throw bridgeError('bridge-protocol', 'unexpected apply response')
    }
    return message.result
  })
}

function writeJson(stream, value, pretty) {
  stream.write(`${JSON.stringify(value, null, pretty ? 2 : 0)}\n`)
}

function writeErrorJson(stream, error, pretty) {
  const payload = {
    ok: false,
    error: {
      code: error.code ?? 'internal',
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    },
  }
  writeJson(stream, payload, pretty)
}

/**
 * Run one CLI invocation. Returns the exit code instead of exiting so tests
 * can drive it with fake streams. `io` is { stdin, stdout, stderr, env }.
 */
export async function run(argv, io) {
  const prettyDefault = false
  let options = null
  try {
    options = parseArgs(argv)
    if (options.help || options.command === 'help') {
      io.stdout.write(HELP_TEXT)
      return EXIT_OK
    }

    if (options.command === 'inspect') {
      const code = await loadPairingCode(io.env, io.stdin, io.stderr)
      const inspection = await inspectScene(options, code)
      writeJson(io.stdout, inspection, options.pretty)
      return EXIT_OK
    }

    // apply: read and shape input before asking for the code or connecting.
    const input = await readBatchInput(options, io.stdin)
    const batch = buildBatch(input, options.revision, options.label)
    const code = await loadPairingCode(io.env, io.stdin, io.stderr)
    const result = await applyBatch(options, code, batch)
    writeJson(io.stdout, result, options.pretty)
    if (result !== null && typeof result === 'object' && result.ok === true) {
      return EXIT_OK
    }
    if (
      result !== null &&
      typeof result === 'object' &&
      result.code === 'stale-revision'
    ) {
      io.stderr.write(
        `lowpoly: stale revision; inspect again for revision ${result.revision}\n`,
      )
      return EXIT_STALE
    }
    io.stderr.write('lowpoly: the editor rejected this batch\n')
    return EXIT_USAGE
  } catch (error) {
    const cliError =
      error instanceof CliError
        ? error
        : new CliError(
            'internal',
            error instanceof Error ? error.message : 'unexpected failure',
            EXIT_BRIDGE,
          )
    if (options === null) {
      // Parsing failed before we knew the output mode; keep stdout JSON.
      writeErrorJson(io.stdout, cliError, prettyDefault)
    } else {
      writeErrorJson(io.stdout, cliError, options.pretty)
    }
    io.stderr.write(`lowpoly: ${cliError.message}\n`)
    if (cliError.exitCode === EXIT_USAGE && options === null) {
      io.stderr.write('lowpoly: run "help" for usage\n')
    }
    return cliError.exitCode
  }
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) {
  process.exitCode = await run(process.argv.slice(2), {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
  })
}
