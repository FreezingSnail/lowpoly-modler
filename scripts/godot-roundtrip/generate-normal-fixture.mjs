#!/usr/bin/env node
/** Regenerate fixtures/normal-lit-fixture.glb + normal-fixture-spec.json. */
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildFixtureGlb, SPEC } from './normalFixture.mjs'

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
writeFileSync(join(dir, 'normal-lit-fixture.glb'), buildFixtureGlb())
writeFileSync(join(dir, 'normal-fixture-spec.json'), `${JSON.stringify(SPEC, null, 2)}\n`)
console.log(`wrote ${join(dir, 'normal-lit-fixture.glb')} + normal-fixture-spec.json`)
