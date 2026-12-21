/** Opt-in local JSON-lines host. Launch with node --import tsx. */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import readline from 'node:readline'
import { load } from './load.mjs'
import { createLiveEditorApi } from '../../src/scripting/liveEditorApi.ts'
import { EditorSession } from '../../src/editor/session.ts'
import { decodeProjectArchive, encodeProjectArchive } from '../../src/storage/projectArchive.ts'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
let root, dir, session, identity
try {
  const { values } = parseArgs({ options: {
    headless: { type: 'boolean' }, out: { type: 'string' }, input: { type: 'string' },
  } })
  if (!values.headless || !values.out) throw Error()
  session = new EditorSession(load(values.input))
  fs.mkdirSync(values.out, { recursive: true, mode: 0o700 })
  root = fs.realpathSync(values.out)
  dir = fs.mkdtempSync(path.join(root, 'run-'))
  identity = fs.statSync(dir)
} catch {
  process.stderr.write('Invalid archive or launch options. Use --headless --out directory [--input native.lowpoly].\n')
  process.exit(2)
}

const api = createLiveEditorApi({ session })
const published = new Map()
function save() {
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || stat.dev !== identity.dev || stat.ino !== identity.ino ||
      fs.realpathSync(dir) !== dir) throw Error('output-conflict')
  const revision = session.revision
  const name = 'project-r' + revision + '.lowpoly'
  const destination = path.join(dir, name)
  const prior = published.get(revision)
  if (prior) {
    if (!fs.lstatSync(destination).isFile() || digest(fs.readFileSync(destination)) !== prior.sha256)
      throw Error('output-conflict')
    return prior
  }
  const bytes = encodeProjectArchive(session.committedDocument)
  decodeProjectArchive(bytes)
  const temp = path.join(dir, randomUUID() + '.tmp')
  const fd = fs.openSync(temp, 'wx', 0o600)
  try {
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.linkSync(temp, destination)
  } finally { fs.unlinkSync(temp) }
  const artifact = { relativePath: path.relative(root, destination), revision,
    byteLength: bytes.length, sha256: digest(bytes) }
  published.set(revision, artifact)
  return artifact
}

let inspected = false
async function dispatch({ method, ...args }) {
  if (method === 'inspect_scene') {
    const query = args.query ?? { kind: 'summary' }
    if (['simplify-job', 'weld-preview'].includes(query.kind)) throw Error('Worker unavailable. Use the desktop editor.')
    const result = api.inspectDetails(query)
    if (query.kind === 'summary') inspected = true
    return { ok: true, revision: session.revision, result }
  }
  if (!['apply_edits', 'save_project'].includes(method))
    throw Error('Unsupported operation. Use the desktop editor for GPU rendering and export.')
  if (!inspected) throw Error('Run inspect_scene summary first.')
  if (args.baseRevision !== session.revision) throw Error('stale-revision')
  if (method === 'save_project') {
    if (Object.keys(args).some(key => key !== 'baseRevision')) throw Error('Only baseRevision is accepted for save_project.')
    return { ok: true, outcome: 'saved', savedRevision: session.revision, artifact: save() }
  }
  const commands = args.chunks?.flatMap(chunk => chunk.commands) ?? args.commands
  if (commands?.some(command => command.type === 'weld-parts')) throw Error('Use the desktop editor for weld-parts.')
  return api.executeAsync(args)
}

for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue
  try {
    if (Buffer.byteLength(line) > 4 * 1024 ** 2) throw Error('request-too-large')
    process.stdout.write(JSON.stringify(await dispatch(JSON.parse(line))) + '\n')
  } catch (error) {
    const message = error.code ? 'output-conflict' : error instanceof SyntaxError ? 'invalid-json' : error.message
    process.stdout.write(JSON.stringify({ ok: false, error: message }) + '\n')
  }
}
