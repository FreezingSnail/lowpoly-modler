import { test } from 'vitest'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load } from './load.mjs'

test('inspect a custom transformed model, reject invalid loops and protect saved copies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-model-'))
  const input = join(dir, 'model.json')
  const out = join(dir, 'model.lowpoly')
  const run = (...args) => spawnSync(process.execPath,
    ['--import', 'tsx', 'scripts/headless/validate-procedural.ts', '--input', input, ...args],
    {encoding:'utf8'})
  try {
    const model = {modelKey:'panel', instanceKey:'demo', generatorVersion:'1', nodes:[
      {kind:'group',key:'root',name:'Root',transform:{position:[3,0,0]}},
      {kind:'mesh',key:'panel',parent:'root',name:'Panel',vertices:[[0,0,0],[1,0,0],[0,1,0]],faces:[{loop:[0,1,2]}]}
    ]}
    writeFileSync(input, JSON.stringify(model))
    const dry = run()
    assert.equal(dry.status, 0, dry.stderr)
    assert.equal(JSON.parse(dry.stdout).bounds.max.x, 4)
    assert.equal(existsSync(out), false)
    assert.equal(run('--apply','--out',out).status, 0)
    assert.equal(run('--apply','--out',out).status, 1)
    assert.equal(load(out).parts[0].name,'Panel')
    model.nodes[1].faces[0].loop = [0,0,1]
    writeFileSync(input, JSON.stringify(model))
    const rejected = run('--apply','--out',out+'2')
    assert.equal(rejected.status, 1)
    assert.equal(JSON.parse(rejected.stderr).issues[0].key, 'panel')
    assert.equal(existsSync(out+'2'),false)
  } finally { rmSync(dir, {recursive:true,force:true}) }
})
