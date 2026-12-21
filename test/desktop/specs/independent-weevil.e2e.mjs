/**
 * Independent stdio MCP client weevil workflow over an installed or packaged app.
 *
 * The client is a separate native helper process with Node/npm removed from its
 * PATH. It builds a deterministic solid-colour body, nested leg and antennae
 * groups, working pivots, a gait clip, mirrored limbs, a replaced snout and
 * atlas spots. It then checks inspection, revision-pinned PNG views, GLB
 * hierarchy and sampled animation, stale/late-failure atomicity and one Undo.
 */
import { inspectionData } from '../../../scripts/inspection-result.mjs'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const EVIDENCE = process.env.LOWPOLY_INDEPENDENT_EVIDENCE
const HELPER = process.env.LOWPOLY_INDEPENDENT_HELPER

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, { timeout = 20000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(100)
  }
  throw new Error(`timeout waiting for ${label}${last ? `: ${last.message}` : ''}`)
}

async function clickButton(label) {
  const buttons = await $$('button')
  for (const button of buttons) {
    if (!(await button.isDisplayed())) continue
    if ((await button.getText()).trim() !== label) continue
    if (!(await button.isEnabled())) continue
    await button.click()
    return
  }
  throw new Error(`enabled button not found: ${label}`)
}

async function panelSnapshot() {
  return browser.execute(() => {
    const panel = document.querySelector('.agent-access-panel')
    return {
      status: panel?.getAttribute('data-agent-access-status') ?? null,
      grant:
        document
          .querySelector('[data-agent-access-grant]')
          ?.getAttribute('data-grant-id') ?? null,
    }
  })
}

class McpClient {
  constructor(helper) {
    this.nextId = 1
    this.buffer = ''
    this.lines = []
    this.stderr = ''
    this.pending = new Map()
    this.child = spawn(helper, [], {
      env: {
        HOME: process.env.HOME,
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        TMPDIR: process.env.TMPDIR,
        // Keep the sidecar on the same explicit socket as the packaged app;
        // with no override the production default is used.
        ...(process.env.MODLER_SCENE_SOCKET
          ? { MODLER_SCENE_SOCKET: process.env.MODLER_SCENE_SOCKET }
          : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => this.onData(chunk))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk
    })
    this.child.on('close', (code) => {
      this.exit = { code, signal: null, stderr: this.stderr }
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error(`MCP helper exited with ${code}`))
      }
      this.pending.clear()
    })
  }

  onData(chunk) {
    this.buffer += chunk
    for (;;) {
      const index = this.buffer.indexOf('\n')
      if (index < 0) return
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line === '') continue
      this.lines.push(line)
      const value = JSON.parse(line)
      if (value.id !== undefined && this.pending.has(value.id)) {
        const waiter = this.pending.get(value.id)
        this.pending.delete(value.id)
        waiter.resolve(value)
      }
    }
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  request(method, params) {
    const id = this.nextId
    this.nextId += 1
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`timed out waiting for MCP response ${id}`))
      }, 20000)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
    })
    this.send({ jsonrpc: '2.0', id, method, params })
    return promise
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  async initialize() {
    const response = await this.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'independent-installed-smoke', version: '1.0.0' },
    })
    this.notify('notifications/initialized', {})
    return response
  }

  async listTools() {
    const response = await this.request('tools/list', {})
    return response.result.tools.map((tool) => tool.name)
  }

  async callTool(name, args) {
    const response = await this.request('tools/call', {
      name,
      arguments: args,
    })
    return response.result
  }

  async close() {
    this.child.stdin.end()
    await waitFor(() => this.exit !== undefined, {
      timeout: 5000,
      label: 'MCP helper clean exit',
    })
    return this.exit
  }
}

function resultValue(result) {
  const text = result.content?.[0]?.text
  if (text?.startsWith('# TOON 4.4\n')) return inspectionData(text)
  return result.structuredContent ?? {}
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stableValue(value[key])]),
    )
  }
  return value
}

function stableJson(value) {
  return JSON.stringify(stableValue(value))
}

function decodeBase64(value) {
  return Buffer.from(value, 'base64')
}

function readPngHeader(value) {
  const bytes = decodeBase64(value)
  expect(bytes.subarray(0, 8)).toEqual(
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  )
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    byteLength: bytes.length,
  }
}

const GLB_COMPONENT_SIZE = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
}
const GLB_ITEM_SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }

function readGlbAccessor(json, bin, index) {
  const accessor = json.accessors[index]
  const bufferView = json.bufferViews[accessor.bufferView]
  const size = GLB_COMPONENT_SIZE[accessor.componentType]
  const width = GLB_ITEM_SIZE[accessor.type]
  const stride = bufferView.byteStride ?? size * width
  const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const values = []
  for (let element = 0; element < accessor.count; element += 1) {
    for (let component = 0; component < width; component += 1) {
      const at = start + element * stride + component * size
      values.push(
        accessor.componentType === 5126
          ? view.getFloat32(at, true)
          : accessor.componentType === 5125
            ? view.getUint32(at, true)
            : view.getUint16(at, true),
      )
    }
  }
  return values
}

function parseGlb(value) {
  const bytes = decodeBase64(value)
  expect(bytes.readUInt32LE(0)).toBe(0x46546c67)
  expect(bytes.readUInt32LE(4)).toBe(2)
  expect(bytes.readUInt32LE(8)).toBe(bytes.length)
  let offset = 12
  let json = null
  let bin = null
  while (offset < bytes.length) {
    const length = bytes.readUInt32LE(offset)
    const type = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    const chunk = bytes.subarray(start, start + length)
    if (type === 0x4e4f534a) {
      json = JSON.parse(chunk.toString('utf8').replace(/\0+$/u, ''))
    } else if (type === 0x004e4942) {
      bin = chunk
    }
    offset = start + length
  }
  if (json === null || bin === null) {
    throw new Error('GLB is missing its JSON or BIN chunk')
  }
  return { json, bin, bytes }
}

function mappedFaceCount(inspection) {
  return inspection.faces.filter((face) => face.textureId !== null).length
}

function findPart(inspection, partId) {
  return inspection.parts.find((part) => part.id === partId)
}

describe('independent installed weevil MCP client', function () {
  before(function () {
    if (!EVIDENCE || !HELPER) this.skip()
  })

  it('models, rigs, paints, renders and exports a weevil over the packaged MCP bridge', async function () {
    await waitFor(async () => (await $('.app')).isExisting(), {
      label: 'editor app root',
    })
    await clickButton('Open')
    await waitFor(
      async () =>
        (await browser.execute(
          () => document.querySelector('.panel-status')?.textContent ?? '',
        )).includes('Opened'),
      { label: 'weevil fixture open' },
    )

    mkdirSync(dirname(EVIDENCE), { recursive: true })
    const evidence = {
      actualOutcome: 'running',
      packagedLimit: null,
      tools: null,
      structure: {},
      recolor: {},
      rig: {},
      gait: {},
      spots: {},
      atomicity: {},
      undo: {},
      render: {},
      export: {},
    }

    const client = new McpClient(HELPER)
    const init = await client.initialize()
    evidence.serverInfo = init.result.serverInfo
    evidence.tools = await client.listTools()
    expect([...evidence.tools].sort()).toEqual([
      'apply_edits',
      'export_scene',
      'inspect_scene',
      'render_scene',
    ])

    const beforeResult = await client.callTool('inspect_scene', {})
    expect(beforeResult.isError).toBe(false)
    evidence.grant = await waitFor(async () => (await panelSnapshot()).grant, {
      label: 'weevil connection grant',
    })
    const before = resultValue(beforeResult)
    const mappedBefore = mappedFaceCount(before)
    evidence.structure.beforeRevision = before.revision
    evidence.structure.mappedFacesBefore = mappedBefore

    const structureBase = before.revision
    const structure = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: structureBase,
      label: 'Weevil packaged structure',
      commands: [
        { type: 'create-group', groupId: 'group-wsmoke', name: 'Weevil Smoke' },
        {
          type: 'create-group',
          groupId: 'group-wsmoke-body',
          name: 'Body',
          parentGroupId: 'group-wsmoke',
          position: { x: 0, y: 0.7, z: 0 },
        },
        {
          type: 'create-group',
          groupId: 'group-wsmoke-legs',
          name: 'Legs',
          parentGroupId: 'group-wsmoke',
        },
        {
          type: 'create-group',
          groupId: 'group-wsmoke-antennae',
          name: 'Antennae',
          parentGroupId: 'group-wsmoke',
        },
        {
          type: 'add-part',
          primitive: 'sphere',
          parentGroupId: 'group-wsmoke-body',
          name: 'Weevil Shell',
          baseColor: [72, 50, 32, 255],
          position: { x: 0, y: 0.65, z: 0 },
          scale: { x: 0.55, y: 0.4, z: 0.7 },
        },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-wsmoke-legs',
          name: 'Front Left Leg',
          baseColor: [42, 30, 20, 255],
          position: { x: -0.48, y: 0.45, z: 0.28 },
          scale: { x: 0.06, y: 0.5, z: 0.06 },
        },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-wsmoke-legs',
          name: 'Middle Left Leg',
          baseColor: [42, 30, 20, 255],
          position: { x: -0.55, y: 0.45, z: 0 },
          scale: { x: 0.06, y: 0.5, z: 0.06 },
        },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-wsmoke-legs',
          name: 'Back Left Leg',
          baseColor: [42, 30, 20, 255],
          position: { x: -0.5, y: 0.45, z: -0.28 },
          scale: { x: 0.06, y: 0.5, z: 0.06 },
        },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-wsmoke-antennae',
          name: 'Left Antenna',
          baseColor: [30, 24, 18, 255],
          position: { x: -0.12, y: 0.95, z: 0.52 },
          scale: { x: 0.025, y: 0.4, z: 0.025 },
        },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-wsmoke-antennae',
          name: 'Snout Draft',
          baseColor: [30, 24, 18, 255],
          position: { x: 0, y: 0.98, z: 0.58 },
          scale: { x: 0.05, y: 0.3, z: 0.05 },
        },
      ],
    })
    evidence.structure.result = resultValue(structure)
    expect(structure.isError).toBe(false)
    expect(resultValue(structure).revision).toBe(structureBase + 1)
    const shellId = `part-sphere-r${structureBase}-4`
    const leftLegs = [5, 6, 7].map(
      (index) => `part-cylinder-r${structureBase}-${index}`,
    )
    const leftAntenna = `part-cylinder-r${structureBase}-8`
    const snoutDraft = `part-cylinder-r${structureBase}-9`
    expect(resultValue(structure).affected.partIds).toEqual([
      shellId,
      ...leftLegs,
      leftAntenna,
      snoutDraft,
    ])

    const afterStructure = resultValue(
      await client.callTool('inspect_scene', {}),
    )
    const shell = findPart(afterStructure, shellId)
    const shellFaces = afterStructure.faces.filter(
      (face) => face.partId === shellId,
    )
    evidence.structure.after = {
      revision: afterStructure.revision,
      shellId,
      shellName: shell?.name,
      shellParent: shell?.parentGroupId,
      faceCount: shellFaces.length,
      solidFaces: shellFaces.filter((face) => face.textureId === null).length,
      mappedFaces: mappedFaceCount(afterStructure),
      faceColor: shellFaces[0]?.baseColor,
      legsParent: findPart(afterStructure, leftLegs[0])?.parentGroupId,
    }
    expect(shell?.name).toBe('Weevil Shell')
    expect(shell?.parentGroupId).toBe('group-wsmoke-body')
    expect(shellFaces).toHaveLength(32)
    expect(shellFaces.every((face) => face.textureId === null)).toBe(true)
    expect(shellFaces.every((face) => face.baseColor[0] === 72)).toBe(true)
    expect(mappedFaceCount(afterStructure)).toBe(mappedBefore)
    expect(findPart(afterStructure, leftLegs[0])?.parentGroupId).toBe(
      'group-wsmoke-legs',
    )

    const recolor = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: afterStructure.revision,
      label: 'Recolour shell',
      commands: [
        {
          type: 'set-part',
          partId: shellId,
          name: 'Weevil Shell',
          baseColor: [96, 66, 40, 255],
        },
      ],
    })
    evidence.recolor.result = resultValue(recolor)
    expect(recolor.isError).toBe(false)
    const afterRecolor = resultValue(
      await client.callTool('inspect_scene', {}),
    )
    const recoloredFaces = afterRecolor.faces.filter(
      (face) => face.partId === shellId,
    )
    evidence.recolor.after = {
      revision: afterRecolor.revision,
      affectedFaces: resultValue(recolor).affected.faceIds?.length ?? 0,
      mappedFaces: mappedFaceCount(afterRecolor),
      faceColor: recoloredFaces[0]?.baseColor,
    }
    expect(resultValue(recolor).affected.faceIds).toHaveLength(32)
    expect(mappedFaceCount(afterRecolor)).toBe(mappedBefore)
    expect(
      recoloredFaces.every(
        (face) => face.textureId === null && face.baseColor[0] === 96,
      ),
    ).toBe(true)

    const rigBase = afterRecolor.revision
    const rig = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: rigBase,
      label: 'Mirror limbs and replace snout',
      commands: [
        {
          type: 'duplicate-part',
          partId: leftLegs[0],
          newPartId: 'part-wsmoke-front-right',
          name: 'Front Right Leg',
          mirrorAxis: 'x',
        },
        {
          type: 'duplicate-part',
          partId: leftLegs[1],
          newPartId: 'part-wsmoke-middle-right',
          name: 'Middle Right Leg',
          mirrorAxis: 'x',
        },
        {
          type: 'duplicate-part',
          partId: leftLegs[2],
          newPartId: 'part-wsmoke-back-right',
          name: 'Back Right Leg',
          mirrorAxis: 'x',
        },
        {
          type: 'duplicate-part',
          partId: leftAntenna,
          newPartId: 'part-wsmoke-antenna-right',
          name: 'Right Antenna',
          mirrorAxis: 'x',
        },
        { type: 'delete-part', partId: snoutDraft },
        {
          type: 'add-part',
          primitive: 'cylinder',
          parentGroupId: 'group-wsmoke-antennae',
          name: 'Weevil Snout',
          baseColor: [38, 28, 18, 255],
          position: { x: 0, y: 0.98, z: 0.58 },
          scale: { x: 0.05, y: 0.3, z: 0.05 },
        },
        ...[
          ...leftLegs,
          'part-wsmoke-front-right',
          'part-wsmoke-middle-right',
          'part-wsmoke-back-right',
        ].map((partId) => ({
          type: 'set-pivot',
          partId,
          pivot: { x: 0, y: 0.25, z: 0 },
        })),
        ...[leftAntenna, 'part-wsmoke-antenna-right'].map((partId) => ({
          type: 'set-pivot',
          partId,
          pivot: { x: 0, y: -0.2, z: 0 },
        })),
      ],
    })
    evidence.rig.result = resultValue(rig)
    expect(rig.isError).toBe(false)
    const snoutId = `part-cylinder-r${rigBase}-5`
    const afterRig = resultValue(await client.callTool('inspect_scene', {}))
    const rightLeg = findPart(afterRig, 'part-wsmoke-front-right')
    const leftLeg = findPart(afterRig, leftLegs[0])
    evidence.rig.after = {
      revision: afterRig.revision,
      snoutId,
      snoutName: findPart(afterRig, snoutId)?.name,
      draftGone: findPart(afterRig, snoutDraft) === undefined,
      mirroredX: rightLeg?.position.x,
      sourceX: leftLeg?.position.x,
      pivot: findPart(afterRig, leftLegs[0])?.pivot,
      antennaPivot: findPart(afterRig, leftAntenna)?.pivot,
    }
    expect(findPart(afterRig, snoutDraft)).toBeUndefined()
    expect(findPart(afterRig, snoutId)?.name).toBe('Weevil Snout')
    expect(rightLeg?.position.x).toBeCloseTo(-(leftLeg?.position.x ?? 0), 6)
    expect(findPart(afterRig, leftLegs[0])?.pivot).toEqual({
      x: 0,
      y: 0.25,
      z: 0,
    })
    expect(findPart(afterRig, leftAntenna)?.pivot).toEqual({
      x: 0,
      y: -0.2,
      z: 0,
    })

    const gaitBase = afterRig.revision
    const legIds = [
      ...leftLegs,
      'part-wsmoke-front-right',
      'part-wsmoke-middle-right',
      'part-wsmoke-back-right',
    ]
    const antennaIds = [leftAntenna, 'part-wsmoke-antenna-right']
    const phaseA = [
      { x: 0.35, y: 0, z: 0, w: 0.9367497 },
      { x: -0.35, y: 0, z: 0, w: 0.9367497 },
      { x: 0.35, y: 0, z: 0, w: 0.9367497 },
    ]
    const phaseB = [
      { x: -0.35, y: 0, z: 0, w: 0.9367497 },
      { x: 0.35, y: 0, z: 0, w: 0.9367497 },
      { x: -0.35, y: 0, z: 0, w: 0.9367497 },
    ]
    const sway = [
      { x: 0, y: 0, z: 0.12, w: 0.99278 },
      { x: 0, y: 0, z: -0.12, w: 0.99278 },
      { x: 0, y: 0, z: 0.12, w: 0.99278 },
    ]
    const gaitCommands = [
      {
        type: 'create-clip',
        clipId: 'clip-wsmoke-gait',
        name: 'Weevil Gait',
        endFrame: 12,
        loop: true,
      },
    ]
    legIds.forEach((partId, index) => {
      const position = findPart(afterRig, partId).position
      ;[0, 6, 12].forEach((frame, keyIndex) => {
        gaitCommands.push({
          type: 'set-key',
          clipId: 'clip-wsmoke-gait',
          nodeId: partId,
          frame,
          position,
          rotation: index % 2 === 0 ? phaseA[keyIndex] : phaseB[keyIndex],
        })
      })
    })
    antennaIds.forEach((partId) => {
      const position = findPart(afterRig, partId).position
      ;[0, 6, 12].forEach((frame, keyIndex) => {
        gaitCommands.push({
          type: 'set-key',
          clipId: 'clip-wsmoke-gait',
          nodeId: partId,
          frame,
          position,
          rotation: sway[keyIndex],
        })
      })
    })
    const gait = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: gaitBase,
      label: 'Author weevil gait',
      commands: gaitCommands,
    })
    evidence.gait.result = resultValue(gait)
    expect(gait.isError).toBe(false)
    const clips = resultValue(
      await client.callTool('inspect_scene', { query: { kind: 'clips' } }),
    )
    const keys = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'keys', clipId: 'clip-wsmoke-gait' },
      }),
    )
    const gaitClip = clips.items.find(
      (item) => item.clipId === 'clip-wsmoke-gait',
    )
    evidence.gait.after = {
      clip: gaitClip,
      keyCount: keys.items.length,
      frames: [...new Set(keys.items.map((item) => item.frame))],
      nodes: [...new Set(keys.items.map((item) => item.nodeId))].length,
    }
    expect(gaitClip).toMatchObject({
      clipId: 'clip-wsmoke-gait',
      name: 'Weevil Gait',
      endFrame: 12,
      loop: true,
      trackCount: 8,
    })
    expect(keys.items).toHaveLength(24)
    expect([...new Set(keys.items.map((item) => item.frame))]).toEqual([
      0, 6, 12,
    ])
    expect(new Set(keys.items.map((item) => item.nodeId)).size).toBe(8)

    const renderBase = resultValue(await client.callTool('inspect_scene', {}))
      .revision
    const renderBefore = await client.callTool('render_scene', {
      baseRevision: renderBase,
      width: 32,
      height: 32,
      yawDegrees: 0,
    })
    expect(renderBefore.isError).toBe(false)
    const beforeImage = renderBefore.content[0]
    expect(beforeImage.type).toBe('image')
    expect(beforeImage.mimeType).toBe('image/png')
    evidence.render.before = {
      revision: resultValue(renderBefore).revision,
      header: readPngHeader(beforeImage.data),
    }
    expect(evidence.render.before.header.width).toBe(32)
    expect(evidence.render.before.header.height).toBe(32)

    const spotBase = resultValue(
      await client.callTool('inspect_scene', {}),
    ).revision
    const spotFaces = [
      `${shellId}-face-band-1-0`,
      `${shellId}-face-band-1-1`,
      `${shellId}-face-band-1-7`,
      `${shellId}-face-top-0`,
    ]
    const spotCommands = spotFaces.flatMap((faceId) => [
      { type: 'make-face-paintable', faceId },
      {
        type: 'draw-face-shape',
        faceId,
        kind: 'filled-ellipse',
        space: 'face',
        start: { x: 0.2, y: 0.2 },
        end: { x: 0.8, y: 0.8 },
        color: [18, 10, 6, 255],
      },
    ])
    const spots = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: spotBase,
      label: 'Paint atlas spots',
      commands: spotCommands,
    })
    evidence.spots.result = resultValue(spots)
    expect(spots.isError).toBe(false)
    const afterSpots = resultValue(
      await client.callTool('inspect_scene', {}),
    )
    const facePaint = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'face-paint', faceId: spotFaces[0] },
      }),
    )
    evidence.spots.after = {
      revision: afterSpots.revision,
      mappedFaces: mappedFaceCount(afterSpots),
      expectedMappedFaces: mappedBefore + 4,
      facePaint,
    }
    expect(mappedFaceCount(afterSpots)).toBe(mappedBefore + 4)
    expect(facePaint).toMatchObject({
      kind: 'face-paint',
      faceId: spotFaces[0],
      partId: shellId,
      texture: { textureId: 'project-atlas', kind: 'atlas' },
    })
    expect(facePaint.paintBounds).not.toBeNull()

    const renderAfter = await client.callTool('render_scene', {
      baseRevision: afterSpots.revision,
      width: 32,
      height: 32,
      yawDegrees: 0,
    })
    expect(renderAfter.isError).toBe(false)
    evidence.render.afterSpots = {
      revision: resultValue(renderAfter).revision,
      header: readPngHeader(renderAfter.content[0].data),
      differsFromBefore:
        renderAfter.content[0].data !== beforeImage.data,
    }
    expect(renderAfter.content[0].data).not.toBe(beforeImage.data)

    const current = afterSpots
    const beforeFailures = resultValue(
      await client.callTool('inspect_scene', {}),
    )
    const beforeFailureFace = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'face-paint', faceId: spotFaces[1] },
      }),
    )
    const beforeFailureClips = resultValue(
      await client.callTool('inspect_scene', { query: { kind: 'clips' } }),
    )
    const beforeFailureKeys = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'keys', clipId: 'clip-wsmoke-gait' },
      }),
    )

    const stale = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: current.revision - 1,
      label: 'Stale weevil batch',
      commands: [
        { type: 'resize-part', partId: shellId, axis: 'y', factor: 1.5 },
        {
          type: 'fill-face',
          faceId: spotFaces[0],
          color: [1, 2, 3, 255],
        },
      ],
    })
    evidence.atomicity.stale = resultValue(stale)
    expect(stale.isError).toBe(true)
    expect(resultValue(stale).code).toBe('stale-revision')

    const late = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: current.revision,
      label: 'Late mixed failure',
      commands: [
        {
          type: 'fill-face',
          faceId: spotFaces[1],
          color: [9, 9, 9, 255],
        },
        {
          type: 'move-key',
          clipId: 'clip-wsmoke-gait',
          nodeId: leftLegs[0],
          fromFrame: 0,
          toFrame: 6,
        },
      ],
    })
    evidence.atomicity.late = resultValue(late)
    expect(late.isError).toBe(true)
    expect(resultValue(late)).toMatchObject({
      code: 'invalid-batch',
      issues: [
        expect.objectContaining({
          code: 'key-collision',
          commandIndex: 1,
          field: 'toFrame',
        }),
      ],
    })

    const afterFailures = resultValue(
      await client.callTool('inspect_scene', {}),
    )
    const afterFailureFace = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'face-paint', faceId: spotFaces[1] },
      }),
    )
    const afterFailureClips = resultValue(
      await client.callTool('inspect_scene', { query: { kind: 'clips' } }),
    )
    const afterFailureKeys = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'keys', clipId: 'clip-wsmoke-gait' },
      }),
    )
    evidence.atomicity.after = {
      revision: afterFailures.revision,
      sceneStable: stableJson(afterFailures) === stableJson(beforeFailures),
      faceStable:
        stableJson(afterFailureFace) === stableJson(beforeFailureFace),
      clipsStable:
        stableJson(afterFailureClips) === stableJson(beforeFailureClips),
      keysStable: stableJson(afterFailureKeys) === stableJson(beforeFailureKeys),
    }
    expect(afterFailures.revision).toBe(current.revision)
    expect(evidence.atomicity.after.sceneStable).toBe(true)
    expect(evidence.atomicity.after.faceStable).toBe(true)
    expect(evidence.atomicity.after.clipsStable).toBe(true)
    expect(evidence.atomicity.after.keysStable).toBe(true)

    const beforeMixed = afterFailures
    const beforeMixedFace = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'face-paint', faceId: spotFaces[2] },
      }),
    )
    const mixed = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: afterFailures.revision,
      label: 'Mixed adjustments',
      commands: [
        {
          type: 'transform-part',
          partId: 'part-wsmoke-front-right',
          position: { x: 0.48, y: 0.45, z: 0.28 },
        },
        {
          type: 'fill-face',
          faceId: spotFaces[2],
          color: [70, 20, 10, 255],
        },
        {
          type: 'update-clip',
          clipId: 'clip-wsmoke-gait',
          name: 'Weevil Gait Final',
        },
      ],
    })
    evidence.undo.result = resultValue(mixed)
    expect(mixed.isError).toBe(false)
    const afterMixed = resultValue(await client.callTool('inspect_scene', {}))
    expect(afterMixed.revision).toBe(beforeMixed.revision + 1)

    await clickButton('Undo')
    const afterUndo = resultValue(await client.callTool('inspect_scene', {}))
    const afterUndoFace = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'face-paint', faceId: spotFaces[2] },
      }),
    )
    const afterUndoClips = resultValue(
      await client.callTool('inspect_scene', { query: { kind: 'clips' } }),
    )
    const sceneBody = (inspection) => ({
      groups: inspection.groups,
      parts: inspection.parts,
      faces: inspection.faces,
    })
    const paintBody = (facePaint) => ({
      faceId: facePaint.faceId,
      partId: facePaint.partId,
      texture: facePaint.texture,
      paintBounds: facePaint.paintBounds,
    })
    evidence.undo.after = {
      revision: afterUndo.revision,
      expectedRevision: afterMixed.revision + 1,
      sceneRestored:
        stableJson(sceneBody(afterUndo)) === stableJson(sceneBody(beforeMixed)),
      partsRestored:
        stableJson(afterUndo.parts) === stableJson(beforeMixed.parts),
      faceRestored:
        stableJson(paintBody(afterUndoFace)) ===
        stableJson(paintBody(beforeMixedFace)),
      clipsRestored:
        stableJson(afterUndoClips.items) ===
        stableJson(beforeFailureClips.items),
    }
    expect(afterUndo.revision).toBe(afterMixed.revision + 1)
    expect(evidence.undo.after.sceneRestored).toBe(true)
    expect(evidence.undo.after.partsRestored).toBe(true)
    expect(evidence.undo.after.faceRestored).toBe(true)
    expect(evidence.undo.after.clipsRestored).toBe(true)

    const final = afterUndo
    const frontRender = await client.callTool('render_scene', {
      baseRevision: final.revision,
      width: 64,
      height: 64,
      yawDegrees: 0,
    })
    const sideRender = await client.callTool('render_scene', {
      baseRevision: final.revision,
      width: 64,
      height: 64,
      yawDegrees: 90,
    })
    expect(frontRender.isError).toBe(false)
    expect(sideRender.isError).toBe(false)
    evidence.render.front = readPngHeader(frontRender.content[0].data)
    evidence.render.side = readPngHeader(sideRender.content[0].data)
    expect(evidence.render.front.width).toBe(64)
    expect(evidence.render.front.height).toBe(64)
    expect(sideRender.content[0].data).not.toBe(frontRender.content[0].data)

    const exported = await client.callTool('export_scene', {
      baseRevision: final.revision,
    })
    expect(exported.isError).toBe(false)
    const resource = exported.content[0]
    expect(resource.type).toBe('resource')
    expect(resource.resource.mimeType).toBe('model/gltf-binary')
    const glb = parseGlb(resource.resource.blob)
    const nodeNames = glb.json.nodes
      .map((node) => node.name)
      .filter((name) => typeof name === 'string')
    const gaitAnimation = glb.json.animations?.find(
      (animation) => animation.name === 'Weevil Gait',
    )
    expect(nodeNames).toEqual(
      expect.arrayContaining([
        'Weevil Smoke',
        'Body',
        'Legs',
        'Antennae',
        'Weevil Shell',
        'Front Left Leg',
        'Front Right Leg',
        'Left Antenna',
        'Right Antenna',
        'Weevil Snout',
      ]),
    )
    expect(gaitAnimation).toBeDefined()
    expect(gaitAnimation.channels.length).toBeGreaterThan(0)
    const legChannel = gaitAnimation.channels.find(
      (channel) =>
        glb.json.nodes[channel.target.node]?.name === 'Front Left Leg',
    )
    expect(legChannel).toBeDefined()
    const sampler = gaitAnimation.samplers[legChannel.sampler]
    const times = readGlbAccessor(glb.json, glb.bin, sampler.input)
    evidence.export = {
      revision: resultValue(exported).revision,
      filename: resultValue(exported).filename,
      mediaType: resultValue(exported).mediaType,
      byteLength: resultValue(exported).byteLength,
      byteLengthMatches: glb.bytes.length === resultValue(exported).byteLength,
      nodeNames: nodeNames.filter((name) =>
        [
          'Weevil Smoke',
          'Body',
          'Legs',
          'Antennae',
          'Weevil Shell',
          'Front Left Leg',
          'Front Right Leg',
          'Left Antenna',
          'Right Antenna',
          'Weevil Snout',
        ].includes(name),
      ),
      animationNames: (glb.json.animations ?? []).map(
        (animation) => animation.name,
      ),
      sampledLegTimes: times,
      skinless: (glb.json.skins ?? []).length === 0,
    }
    expect(glb.bytes.length).toBe(resultValue(exported).byteLength)
    expect(times).toEqual([0, 0.25, 0.5])

    const afterExport = resultValue(
      await client.callTool('inspect_scene', {}),
    )
    evidence.render.readOnlyRevision = afterExport.revision
    expect(afterExport.revision).toBe(final.revision)

    evidence.actualOutcome = 'passed'
    evidence.packagedLimit =
      'Packaged app plus staged helper; bundled app-bundle installation was not moved outside the checkout.'
    evidence.cleanExit = await client.close()
    evidence.result = resultValue(exported)
    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
  })
})
