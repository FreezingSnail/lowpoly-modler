import { readFileSync } from 'node:fs'
import { createProject } from '../../src/editor/document'
import { EditorSession } from '../../src/editor/session'
import { createLiveEditorApi } from '../../src/scripting/liveEditorApi'
import { EDIT_DSL_VERSION } from '../../src/scripting/editDsl'

const artifact = JSON.parse(readFileSync(0, 'utf8')) as { chunks: unknown[] }
const session = new EditorSession(createProject({ id: 'procedural-preflight', name: 'Procedural preflight' }))
const api = createLiveEditorApi({ session })
const result = api.preflightGeneratedComponent?.({ dslVersion: EDIT_DSL_VERSION, baseRevision: session.revision, chunks: artifact.chunks })
if (!result) throw Error('native generated preflight is unavailable')
process.stdout.write(`${JSON.stringify(result)}\n`)
