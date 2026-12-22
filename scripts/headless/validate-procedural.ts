import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { createHash } from 'node:crypto'
import { EditorSession } from '../../src/editor/session'
import { createTemplateDocument } from '../../src/editor/projectTemplates'
import { createLiveEditorApi } from '../../src/scripting/liveEditorApi'
import { encodeProjectArchive } from '../../src/storage/projectArchive'
import { compileProceduralModel, type ProceduralPackage } from '../../src/scripting/proceduralModel'
import { publishProceduralArtifact } from '../../src/scripting/proceduralArtifact'
import { crateModel } from './procedural-crate-model'

import { computeNodesBounds } from '../../src/editor/groupNodes'
import { decodeProjectArchive } from '../../src/storage/projectArchive'

function save(destination: string, bytes: Uint8Array) {
  decodeProjectArchive(bytes)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  const temp = destination + '.' + process.pid + '.tmp'
  fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 })
  try {
    fs.linkSync(temp, destination)
  } finally {
    fs.rmSync(temp, { force: true })
  }
  return { archive: destination, sha256: createHash('sha256').update(bytes).digest('hex') }
}

async function run() {
  const { values } = parseArgs({ options: {
    publish: { type: 'boolean' }, input: { type: 'string' }, out: { type: 'string' }, apply: { type: 'boolean' },
  } })
  if (values.out && !values.apply) throw new Error('--out requires --apply')
  const input = values.input ? JSON.parse(fs.readFileSync(values.input, 'utf8')) : crateModel
  const artifact: ProceduralPackage = compileProceduralModel(input)
  const keys = new Map(Object.entries(artifact.logicalIds).map(([key, id]) => [id, key]))
  const commands = artifact.chunks.flatMap(chunk => chunk.commands)
  // Materialize the candidate only in a disposable session so inspection can
  // measure nested transforms without changing any source document.
  const session = new EditorSession(createTemplateDocument('blank'))
  const api = createLiveEditorApi({ session })
  const request = { dslVersion: 1, baseRevision: session.revision, chunks: artifact.chunks }
  const check = api.preflightGeneratedComponent!(request)
  if (!check.ok) {
    const issues = check.issues.map(issue => {
      const command = commands[issue.commandIndex ?? -1]
      const id = command && ('partId' in command ? command.partId :
        'groupId' in command ? command.groupId : undefined)
      return { ...issue, key: typeof id === 'string' ? keys.get(id) : undefined }
    })
    process.exitCode = 1
    console.error(JSON.stringify({ ok: false, issues }))
    return
  }
  const applied = await api.executeGeneratedComponent!(request)
  if (!applied.ok) throw new Error('preflight/apply mismatch')
  const doc = session.committedDocument
  const bounds = computeNodesBounds(doc, [artifact.rootId])
  const counts = { parts: doc.parts.length, groups: doc.groups.length,
    faces: doc.parts.reduce((n, p) => n + p.mesh.faces.length, 0) }
  const saved = values.out ? save(path.resolve(values.out), encodeProjectArchive(doc)) : {}
  const receipt = values.publish ? await publishProceduralArtifact(artifact) : undefined
  console.log(JSON.stringify({ ok: true, bounds, counts, ...saved, receipt,
    revision: values.apply ? session.revision : 0 }))
}

try {
  await run()
} catch (error) {
  process.exitCode = 1
  console.error(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'invalid-input' }))
}
