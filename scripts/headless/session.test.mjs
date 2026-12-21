import { test } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createProject, createPart } from '../../src/editor/document.ts'
import { createBoxMesh } from '../../src/editor/primitives.ts'
import { decodeProjectArchive, encodeProjectArchive } from '../../src/storage/projectArchive.ts'

const repo = path.resolve(import.meta.dirname, '../..')
const script = path.join(repo, 'scripts/headless/session.mjs')

function archiveFixture(directory) {
  const input = path.join(directory, 'input.lowpoly')
  const document = createProject({
    id: 'headless-fixture', name: 'Headless fixture',
    parts: [createPart({ id: 'cube', name: 'Cube', mesh: createBoxMesh({ idPrefix: 'cube' }) })],
    clips: [{ id: 'clip-0', name: 'Sample', endFrame: 24, loop: false, tracks: [] }],
  })
  fs.writeFileSync(input, encodeProjectArchive(document))
  return { input, bytes: fs.readFileSync(input) }
}

function run(root, input, requests) {
  return spawnSync(process.execPath, [
    '--import', 'tsx', script, '--headless', '--out', root, '--input', input,
  ], {
    cwd: repo,
    input: requests.map((request) => JSON.stringify(request)).join('\n') + '\n',
    encoding: 'utf8',
  })
}

test('headless session inspects, revision-checks edits, saves under its root and reopens natively', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lowpoly-headless-'))
  t.onTestFinished(() => fs.rmSync(temp, { recursive: true, force: true }))
  const { input, bytes } = archiveFixture(temp)
  const outputRoot = path.join(temp, 'generated')
  fs.mkdirSync(outputRoot)
  const result = run(outputRoot, input, [
    { method: 'inspect_scene', query: { kind: 'summary' } },
    { method: 'inspect_scene', query: { kind: 'spatial', clipId: 'clip-0', frame: 11, nodeId: 'cube' } },
    { method: 'apply_edits', dslVersion: 1, baseRevision: 0, commands: [{ type: 'create-clip', clipId: 'test', name: 'Test', endFrame: 24, loop: true }] },
    { method: 'apply_edits', dslVersion: 1, baseRevision: 0, commands: [{ type: 'create-clip', clipId: 'stale', name: 'Stale', endFrame: 24, loop: true }] },
    { method: 'save_project', baseRevision: 1 },
  ])
  assert.equal(result.status, 0, result.stderr)
  const replies = result.stdout.trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(replies[0].result.totals.partCount, 1)
  assert.equal(replies[1].result.kind, 'spatial')
  assert.equal(replies[2].ok, true)
  assert.equal(replies[3].ok, false)
  assert.match(replies[3].error ?? replies[3].message, /stale-revision/)
  assert.equal(replies[4].ok, true)
  const relativePath = replies[4].artifact.relativePath
  assert.equal(relativePath.startsWith('run-'), true)
  assert.equal(path.dirname(path.dirname(path.resolve(outputRoot, relativePath))), outputRoot)
  const reopened = decodeProjectArchive(fs.readFileSync(path.join(outputRoot, relativePath)))
  assert.equal(reopened.clips.some((clip) => clip.id === 'test'), true)
  assert.deepEqual(fs.readFileSync(input), bytes)
})

test('headless session rejects invalid archives and output path injection', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lowpoly-headless-invalid-'))
  t.onTestFinished(() => fs.rmSync(temp, { recursive: true, force: true }))
  const invalid = path.join(temp, 'invalid.lowpoly')
  fs.writeFileSync(invalid, Buffer.from('not a native archive'))
  const invalidRun = run(path.join(temp, 'invalid-output'), invalid, [])
  assert.notEqual(invalidRun.status, 0)
  assert.match(invalidRun.stderr, /invalid archive|launch options/i)

  const { input } = archiveFixture(temp)
  const output = path.join(temp, 'output')
  fs.mkdirSync(output)
  const injection = run(output, input, [
    { method: 'inspect_scene', query: { kind: 'summary' } },
    { method: 'save_project', baseRevision: 0, filename: '../escape.lowpoly' },
  ])
  assert.equal(injection.status, 0, injection.stderr)
  const reply = JSON.parse(injection.stdout.trim().split('\n').at(-1))
  assert.equal(reply.ok, false)
  assert.match(reply.error ?? reply.message, /output|filename|path|baseRevision/i)
  const runs = fs.readdirSync(output)
  assert.equal(runs.length, 1)
  assert.deepEqual(fs.readdirSync(path.join(output, runs[0])), [])
})

test('independent processes publish isolated copies and reject rendering without a display', async t => {
  const { spawn } = await import('node:child_process')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modler-parallel-'))
  t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }))
  function launch() {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', script, '--headless', '--out', root],
        { cwd: repo, env: { ...process.env, DISPLAY: '', MODLER_SCENE_SOCKET: '/unused' } })
      let output = ''
      child.stdout.on('data', part => { output += part })
      child.on('error', reject)
      child.on('close', code => code ? reject(Error(String(code))) : resolve(output.trim().split('\n').map(JSON.parse)))
      child.stdin.end(['inspect_scene', 'save_project', 'save_project', 'render_scene']
        .map(method => JSON.stringify({ method, baseRevision: 0 })).join('\n'))
    })
  }
  const [a, b] = await Promise.all([launch(), launch()])
  assert.notEqual(a[1].artifact.relativePath, b[1].artifact.relativePath)
  assert.deepEqual(a[1], a[2])
  assert.match(a[3].error, /desktop editor/)
})
