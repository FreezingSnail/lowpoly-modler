/**
 * compare-rigs CLI (R3): bounded cross-document Shared Rig comparison of two
 * native `.lowpoly` fixtures. Fixtures are generated in a repo-local temp
 * directory (cleaned after each test); inputs must remain byte-identical.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_CODES, parseArgs, usageText } from './planner.mjs'
import { runCompare } from './pipeline.ts'
import { createGroup, createPart, createProject } from '../../src/editor/document.ts'
import { captureSharedRig } from '../../src/editor/sharedRig.ts'
import { encodeProjectArchive } from '../../src/storage/projectArchive.ts'

const here = dirname(fileURLToPath(import.meta.url))
const mainMjs = join(here, 'main.mjs')

const tempDirs = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  // Belt-and-braces: no repo-local fixture dir may survive a test run.
  for (const entry of readdirSync(here)) {
    if (entry.startsWith('.tmp-compare-rigs-')) {
      rmSync(join(here, entry), { recursive: true, force: true })
    }
  }
})

function makeTempDir() {
  const dir = mkdtempSync(join(here, '.tmp-compare-rigs-'))
  tempDirs.push(dir)
  return dir
}

function runCli(args) {
  return spawnSync('node', [mainMjs, ...args], { encoding: 'utf8' })
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function carArchive(dir, name, { prefix, doorPivotY = 0, renameLabels = false }) {
  const root = createGroup({ id: `${prefix}-root`, name: 'Car' })
  const wheel = createGroup({ id: `${prefix}-wheel`, name: 'Wheel', parentGroupId: root.id })
  wheel.position = { x: 0.8, y: -0.4, z: 0.9 }
  const door = createGroup({ id: `${prefix}-door`, name: 'Door', parentGroupId: root.id })
  door.position = { x: -0.2, y: 0.3, z: 1.1 }
  door.pivot = { x: 0, y: doorPivotY, z: 0 }
  const part = (id, parentGroupId) =>
    createPart({
      id,
      name: 'Mesh',
      parentGroupId,
      mesh: {
        vertices: [
          { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
          { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
          { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [
          {
            id: `${id}-f0`,
            vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`],
            baseColor: [200, 180, 160, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
  let doc = createProject({
    id: `project-${prefix}`,
    name: 'Car',
    groups: [root, wheel, door],
    parts: [part(`${prefix}-pw`, wheel.id), part(`${prefix}-pd`, door.id)],
  })
  doc = captureSharedRig(doc, root.id, 'car')
  if (renameLabels) {
    doc = {
      ...doc,
      groups: doc.groups.map((g) => ({ ...g, name: `${g.name} Renamed` })),
      parts: [...doc.parts].reverse(),
    }
  }
  const path = join(dir, name)
  writeFileSync(path, encodeProjectArchive(doc))
  return path
}

describe('planner', () => {
  it('parses two inputs and --json; rejects unknown/extra args', () => {
    expect(parseArgs(['a.lowpoly', 'b.lowpoly', '--json']).ok).toBe(true)
    expect(parseArgs(['a.lowpoly']).ok).toBe(false)
    expect(parseArgs(['a', 'b', 'c']).ok).toBe(false)
    expect(parseArgs(['a', 'b', '--nope']).ok).toBe(false)
    expect(usageText()).toContain('compare-rigs')
  })
})

describe('compare-rigs CLI', () => {
  it('compatible renamed meshes: exit 0, digests match, inputs untouched', () => {
    const dir = makeTempDir()
    const a = carArchive(dir, 'a.lowpoly', { prefix: 'a' })
    const b = carArchive(dir, 'b.lowpoly', { prefix: 'b', renameLabels: true })
    const beforeA = sha256(readFileSync(a))
    const beforeB = sha256(readFileSync(b))
    const result = runCli([a, b])
    expect(result.status).toBe(EXIT_CODES.OK)
    expect(result.stdout).toContain('status: compatible')
    expect(result.stdout).toContain('match=true')
    expect(sha256(readFileSync(a))).toBe(beforeA)
    expect(sha256(readFileSync(b))).toBe(beforeB)
  })

  it('moved hinge: identified before any GLB, exit 4, field-level diagnostic', () => {
    const dir = makeTempDir()
    const a = carArchive(dir, 'a.lowpoly', { prefix: 'a' })
    const moved = carArchive(dir, 'moved.lowpoly', { prefix: 'm', doorPivotY: 0.5 })
    const result = runCli([a, moved])
    expect(result.status).toBe(EXIT_CODES.INCOMPATIBLE)
    expect(result.stdout).toContain('status: incompatible')
    expect(result.stdout).toContain('firstDivergentPath: controls.door.rest.pivot')
    expect(result.stdout).toContain('expected={"x":0,"y":0,"z":0}')
    expect(result.stdout).toContain('actual={"x":0,"y":0.5,"z":0}')
  })

  it('--json emits a bounded parseable report', () => {
    const dir = makeTempDir()
    const a = carArchive(dir, 'a.lowpoly', { prefix: 'a' })
    const moved = carArchive(dir, 'moved.lowpoly', { prefix: 'm', doorPivotY: 0.5 })
    const result = runCli(['--json', a, moved])
    expect(result.status).toBe(EXIT_CODES.INCOMPATIBLE)
    const report = JSON.parse(result.stdout)
    expect(report.status).toBe('incompatible')
    expect(report.firstDivergentPath).toBe('controls.door.rest.pivot')
    expect(report.layoutDigest.match).toBe(false)
    expect(report.diagnostics.length).toBeLessThanOrEqual(64)
  })

  it('usage, missing file, malformed and no-rig inputs fail clearly', () => {
    expect(runCli([]).status).toBe(EXIT_CODES.USAGE)
    expect(runCli(['--help']).status).toBe(0)
    const dir = makeTempDir()
    const a = carArchive(dir, 'a.lowpoly', { prefix: 'a' })
    expect(runCli([a, join(dir, 'missing.lowpoly')]).status).toBe(EXIT_CODES.IO)
    const bad = join(dir, 'bad.lowpoly')
    writeFileSync(bad, new Uint8Array([1, 2, 3]))
    expect(runCli([a, bad]).status).toBe(EXIT_CODES.MALFORMED)
    const plain = join(dir, 'plain.lowpoly')
    writeFileSync(plain, encodeProjectArchive(createProject({ id: 'plain', name: 'Plain' })))
    const noRig = runCli([a, plain])
    expect(noRig.status).toBe(EXIT_CODES.MALFORMED)
    expect(noRig.stderr).toContain('declares no Shared Rig')
  })

  it('runCompare API agrees with the CLI', () => {
    const dir = makeTempDir()
    const a = carArchive(dir, 'a.lowpoly', { prefix: 'a' })
    const b = carArchive(dir, 'b.lowpoly', { prefix: 'b', renameLabels: true })
    const outcome = runCompare(a, b)
    expect(outcome.exitCode).toBe(EXIT_CODES.OK)
    expect(outcome.report?.compatible).toBe(true)
    expect(existsSync(join(dir, 'a.lowpoly'))).toBe(true)
    expect(readdirSync(dir).sort()).toEqual(['a.lowpoly', 'b.lowpoly'])
  })
})
