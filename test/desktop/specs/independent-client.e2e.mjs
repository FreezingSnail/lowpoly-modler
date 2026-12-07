/**
 * Independent stdio MCP client against an installed app bundle.
 *
 * The client is a separate native helper process with Node/npm removed from its
 * PATH. It exercises initialize, tools/list, pre-approval denial for both scene
 * tools, approval, a real revision-checked edit, stale/invalid batches, one
 * Undo, revoke, project replacement and a fresh grant. A second connection is
 * denied explicitly before the approved connection is created.
 */
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'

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

async function inspect() {
  return browser.execute(() => window.lowpolyEditorApi.inspect())
}

async function inspectDetails(query) {
  return browser.execute(
    (value) => window.lowpolyEditorApi.inspectDetails(value),
    query,
  )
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

async function editorMode() {
  return browser.execute(
    () => document.querySelector('.app')?.dataset.editorMode ?? '',
  )
}

async function selectPartRow(partId) {
  const row = await $(`.part-row[data-part-id="${partId}"]`)
  await waitFor(
    async () => (await row.isExisting()) && (await row.isDisplayed()),
    { label: `part row ${partId}` },
  )
  await row.click()
}

async function textureHash() {
  return browser.execute(() => {
    const canvas = document.querySelector('.texture-canvas-image')
    if (!(canvas instanceof HTMLCanvasElement)) return null
    const { data } = canvas
      .getContext('2d')
      .getImageData(0, 0, canvas.width, canvas.height)
    let hash = 0x811c9dc5
    for (let index = 0; index < data.length; index += 1) {
      hash ^= data[index]
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return { width: canvas.width, height: canvas.height, hash: hash >>> 0 }
  })
}

async function panelSnapshot() {
  return browser.execute(() => {
    const panel = document.querySelector('.agent-access-panel')
    return {
      status: panel?.getAttribute('data-agent-access-status') ?? null,
      pending: Array.from(
        document.querySelectorAll('[data-agent-access-pending]'),
      ).map((item) => ({
        attachmentId: item.getAttribute('data-attachment-id'),
        text: item.textContent?.trim() ?? '',
      })),
      grant:
        document
          .querySelector('[data-agent-access-grant]')
          ?.getAttribute('data-grant-id') ?? null,
    }
  })
}

async function decide(attachmentId, action) {
  await browser.execute(
    ({ attachmentId, action }) => {
      const selector =
        action === 'allow'
          ? '[data-agent-access-allow]'
          : '[data-agent-access-deny]'
      const button = document.querySelector(
        `[data-agent-access-pending][data-attachment-id="${attachmentId}"] ${selector}`,
      )
      if (button instanceof HTMLElement) button.click()
    },
    { attachmentId, action },
  )
}

async function disconnect() {
  await browser.execute(() => {
    const button = document.querySelector('[data-agent-access-disconnect]')
    if (button instanceof HTMLElement) button.click()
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

describe('independent installed MCP client', function () {
  before(function () {
    if (!EVIDENCE || !HELPER) this.skip()
  })

  it('handles denial, approval, edit, stale/invalid, undo, revoke and replacement', async function () {
    await waitFor(async () => (await $('.app')).isExisting(), { label: 'editor app root' })
    await waitFor(
      async () => (await panelSnapshot()).status !== null,
      { label: 'project access panel' },
    )
    await clickButton('Open')
    await waitFor(
      async () =>
        (await browser.execute(
          () => document.querySelector('.panel-status')?.textContent ?? '',
        )).includes('Opened'),
      { label: 'fixture open' },
    )
    const evidence = { preApproval: {}, denied: {}, approved: {}, failures: {}, undo: {}, revoke: {}, replacement: {}, freshGrant: {} }

    // An explicit Deny removes only this pending connection.
    const denied = new McpClient(HELPER)
    const deniedInit = await denied.initialize()
    evidence.denied.tools = await denied.listTools()
    const deniedPre = await denied.callTool('inspect_scene', {})
    evidence.denied.preApproval = resultValue(deniedPre)
    const deniedPending = await waitFor(
      async () => (await panelSnapshot()).pending[0],
      { label: 'denied pending attachment' },
    )
    evidence.denied.attachmentId = deniedPending.attachmentId
    await decide(deniedPending.attachmentId, 'deny')
    const deniedInspect = await denied.callTool('inspect_scene', {})
    evidence.denied.inspect = resultValue(deniedInspect)
    evidence.denied.isError = deniedInspect.isError
    evidence.denied.cleanExit = await denied.close()
    evidence.denied.serverInfo = deniedInit.result.serverInfo

    const before = await inspect()

    // Pre-approval inspect and apply must both fail without mutation.
    const client = new McpClient(HELPER)
    const init = await client.initialize()
    evidence.preApproval.serverInfo = init.result.serverInfo
    evidence.preApproval.protocolVersion = init.result.protocolVersion
    evidence.preApproval.tools = await client.listTools()
    const preInspect = await client.callTool('inspect_scene', {})
    evidence.preApproval.inspect = resultValue(preInspect)
    evidence.preApproval.inspectError = preInspect.isError
    const part = before.parts[0]
    const preApply = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: before.revision,
      label: 'pre-approval attempt',
      commands: [
        { type: 'resize-part', partId: part.id, axis: 'y', factor: 1.25 },
      ],
    })
    evidence.preApproval.apply = resultValue(preApply)
    evidence.preApproval.applyError = preApply.isError
    const afterPre = await inspect()
    evidence.preApproval.revisionBefore = before.revision
    evidence.preApproval.revisionAfter = afterPre.revision
    expect(afterPre.revision).toBe(before.revision)

    // Approve the same pending connection, then use the real scene path.
    const pending = await waitFor(
      async () => (await panelSnapshot()).pending[0],
      { label: 'approved pending attachment' },
    )
    evidence.approved.attachmentId = pending.attachmentId
    await decide(pending.attachmentId, 'allow')
    await waitFor(
      async () => (await panelSnapshot()).grant !== null,
      { label: 'connected grant' },
    )
    const approved = await client.callTool('inspect_scene', {})
    evidence.approved.inspect = resultValue(approved)
    evidence.approved.isError = approved.isError
    expect(approved.isError).toBe(false)
    const revision = resultValue(approved).revision

    const validApply = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: revision,
      label: 'Independent client smoke resize',
      commands: [
        { type: 'resize-part', partId: part.id, axis: 'y', factor: 1.5 },
      ],
    })
    evidence.approved.edit = resultValue(validApply)
    evidence.approved.editError = validApply.isError
    expect(validApply.isError).toBe(false)
    const edited = await inspect()
    evidence.approved.afterEdit = {
      revision: edited.revision,
      scale: edited.parts.find((entry) => entry.id === part.id)?.scale ?? null,
    }

    const stale = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: revision,
      label: 'stale smoke',
      commands: [
        { type: 'resize-part', partId: part.id, axis: 'y', factor: 1.25 },
      ],
    })
    evidence.failures.stale = resultValue(stale)
    evidence.failures.staleIsError = stale.isError

    const invalid = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: edited.revision,
      label: 'invalid smoke',
      commands: [
        {
          type: 'resize-part',
          partId: part.id,
          axis: 'y',
          factor: 1.25,
          speed: 2,
        },
      ],
    })
    evidence.failures.invalid = resultValue(invalid)
    evidence.failures.invalidIsError = invalid.isError

    const afterFailures = await inspect()
    evidence.failures.revision = afterFailures.revision
    evidence.failures.sceneUnchanged =
      stableJson(afterFailures.parts) === stableJson(edited.parts)
    expect(afterFailures.revision).toBe(edited.revision)
    expect(evidence.failures.sceneUnchanged).toBe(true)

    // One Undo removes the accepted edit; the rejected batches added no steps.
    await clickButton('Undo')
    const afterUndo = await inspect()
    evidence.undo.revision = afterUndo.revision
    evidence.undo.sceneRestored =
      stableJson(afterUndo.parts) === stableJson(before.parts)
    expect(afterUndo.revision).toBe(edited.revision + 1)
    expect(evidence.undo.sceneRestored).toBe(true)

    // Painted hinge through the real approval flow. Select the mapped hinge
    // part and expose the shared atlas so both the pixels and the MCP reads
    // are checked from the packaged renderer.
    await selectPartRow(part.id)
    await clickButton('Paint')
    await waitFor(async () => (await editorMode()) === 'paint', {
      label: 'paint mode',
    })
    const baselinePixels = await waitFor(textureHash, {
      label: 'project atlas canvas',
    })
    evidence.paint = {
      baseline: {
        revision: afterUndo.revision,
        pixels: baselinePixels,
      },
    }

    const setup = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: afterUndo.revision,
      label: 'Independent paint setup',
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 3, y: 0.5, z: 0 },
        },
      ],
    })
    evidence.paint.setup = resultValue(setup)
    expect(setup.isError).toBe(false)
    const setupPartId = resultValue(setup).affected.partIds[0]
    expect(typeof setupPartId).toBe('string')
    const afterSetup = await inspect()
    const setupPart = afterSetup.parts.find((entry) => entry.id === setupPartId)
    expect(setupPart).toBeDefined()
    const addedFace = afterSetup.faces.find(
      (face) => face.partId === setupPartId,
    )
    expect(addedFace).toBeDefined()
    const addedFaceId = addedFace.id
    evidence.paint.setupPartId = setupPartId
    evidence.paint.setupPosition = setupPart.position
    evidence.paint.addedFaceId = addedFaceId

    const clipsBefore = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'clips' },
      }),
    )
    const keysBefore = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'keys', clipId: clipsBefore.items[0].clipId },
      }),
    )
    const faceBefore = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'face-paint', faceId: addedFaceId },
      }),
    )
    const browserClipsBefore = await inspectDetails({ kind: 'clips' })
    const browserKeysBefore = await inspectDetails({
      kind: 'keys',
      clipId: clipsBefore.items[0].clipId,
    })
    const browserFaceBefore = await inspectDetails({
      kind: 'face-paint',
      faceId: addedFaceId,
    })
    evidence.paint.preBatch = {
      revision: afterSetup.revision,
      clips: clipsBefore,
      keys: keysBefore,
      face: faceBefore,
      browserParity: {
        clips: stableJson(browserClipsBefore) === stableJson(clipsBefore),
        keys: stableJson(browserKeysBefore) === stableJson(keysBefore),
        face: stableJson(browserFaceBefore) === stableJson(faceBefore),
      },
    }
    expect(browserClipsBefore).toEqual(clipsBefore)
    expect(browserKeysBefore).toEqual(keysBefore)
    expect(browserFaceBefore).toEqual(faceBefore)
    expect(faceBefore.texture).toBeNull()

    const fillColor = [18, 52, 86, 255]
    const lineColor = [231, 111, 81, 255]
    const mixed = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: afterSetup.revision,
      label: 'Independent painted hinge',
      commands: [
        {
          type: 'create-clip',
          clipId: 'clip-smoke-paint',
          name: 'Smoke Paint',
          endFrame: 24,
        },
        {
          type: 'set-key',
          clipId: 'clip-smoke-paint',
          nodeId: setupPartId,
          frame: 0,
          position: setupPart.position,
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
        {
          type: 'set-key',
          clipId: 'clip-smoke-paint',
          nodeId: setupPartId,
          frame: 12,
          position: { ...setupPart.position, x: setupPart.position.x + 0.75 },
          rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
        },
        {
          type: 'set-key',
          clipId: 'clip-smoke-paint',
          nodeId: setupPartId,
          frame: 24,
          position: setupPart.position,
          rotation: { x: 0, y: 0, z: 0, w: 1 },
        },
        { type: 'make-face-paintable', faceId: addedFaceId },
        { type: 'fill-face', faceId: addedFaceId, color: fillColor },
        {
          type: 'draw-face-shape',
          faceId: addedFaceId,
          kind: 'line',
          space: 'face',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 1 },
          color: lineColor,
        },
      ],
    })
    evidence.paint.mixed = resultValue(mixed)
    expect(mixed.isError).toBe(false)
    expect(resultValue(mixed)).toMatchObject({
      ok: true,
      revision: afterSetup.revision + 1,
      affected: {
        partIds: [],
        faceIds: [addedFaceId],
        clipIds: ['clip-smoke-paint'],
        textureIds: ['project-atlas'],
      },
    })
    const afterPaint = await inspect()
    expect(afterPaint.revision).toBe(afterSetup.revision + 1)

    const clipsAfter = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'clips' },
      }),
    )
    const smokeClip = clipsAfter.items.find(
      (item) => item.clipId === 'clip-smoke-paint',
    )
    const keysAfter = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'keys', clipId: 'clip-smoke-paint' },
      }),
    )
    const faceAfter = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'face-paint', faceId: addedFaceId },
      }),
    )
    const browserClipsAfter = await inspectDetails({ kind: 'clips' })
    const browserKeysAfter = await inspectDetails({
      kind: 'keys',
      clipId: 'clip-smoke-paint',
    })
    const browserFaceAfter = await inspectDetails({
      kind: 'face-paint',
      faceId: addedFaceId,
    })
    evidence.paint.after = {
      revision: afterPaint.revision,
      clips: clipsAfter,
      keys: keysAfter,
      face: faceAfter,
      browserParity: {
        clips: stableJson(browserClipsAfter) === stableJson(clipsAfter),
        keys: stableJson(browserKeysAfter) === stableJson(keysAfter),
        face: stableJson(browserFaceAfter) === stableJson(faceAfter),
      },
    }
    expect(browserClipsAfter).toEqual(clipsAfter)
    expect(browserKeysAfter).toEqual(keysAfter)
    expect(browserFaceAfter).toEqual(faceAfter)
    expect(smokeClip).toMatchObject({
      clipId: 'clip-smoke-paint',
      name: 'Smoke Paint',
      endFrame: 24,
      loop: false,
      trackCount: 1,
    })
    expect(keysAfter.items.map((item) => item.frame)).toEqual([0, 12, 24])
    expect(keysAfter.items.every((item) => item.nodeId === setupPartId)).toBe(
      true,
    )
    expect(faceAfter).toMatchObject({
      kind: 'face-paint',
      revision: afterPaint.revision,
      faceId: addedFaceId,
      partId: setupPartId,
      texture: {
        textureId: 'project-atlas',
        kind: 'atlas',
      },
    })
    expect(faceAfter.paintBounds).not.toBeNull()
    const paintedPixels = await waitFor(
      async () => {
        const current = await textureHash()
        return current !== null && current.hash !== baselinePixels.hash
          ? current
          : null
      },
      { label: 'painted atlas bytes' },
    )
    evidence.paint.after.pixels = paintedPixels

    // A late failure paints into the candidate first, then collides a key.
    const late = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: afterPaint.revision,
      label: 'Independent paint late failure',
      commands: [
        { type: 'fill-face', faceId: addedFaceId, color: [9, 9, 9, 255] },
        {
          type: 'move-key',
          clipId: 'clip-smoke-paint',
          nodeId: setupPartId,
          fromFrame: 0,
          toFrame: 12,
        },
      ],
    })
    evidence.paint.lateFailure = resultValue(late)
    expect(late.isError).toBe(true)
    expect(resultValue(late)).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: afterPaint.revision,
      issues: [
        expect.objectContaining({
          code: 'key-collision',
          commandIndex: 1,
          field: 'toFrame',
        }),
      ],
    })
    const afterLate = await inspect()
    const clipsLate = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'clips' },
      }),
    )
    const faceLate = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'face-paint', faceId: addedFaceId },
      }),
    )
    const latePixels = await textureHash()
    const browserClipsLate = await inspectDetails({ kind: 'clips' })
    const browserFaceLate = await inspectDetails({
      kind: 'face-paint',
      faceId: addedFaceId,
    })
    evidence.paint.late = {
      revision: afterLate.revision,
      clips: clipsLate,
      face: faceLate,
      pixels: latePixels,
      browserParity: {
        clips: stableJson(browserClipsLate) === stableJson(clipsLate),
        face: stableJson(browserFaceLate) === stableJson(faceLate),
      },
    }
    expect(browserClipsLate).toEqual(clipsLate)
    expect(browserFaceLate).toEqual(faceLate)
    expect(afterLate.revision).toBe(afterPaint.revision)
    expect(stableJson(afterLate.parts)).toBe(stableJson(afterPaint.parts))
    expect(clipsLate.items).toEqual(clipsAfter.items)
    expect(faceLate).toEqual(faceAfter)
    expect(latePixels.hash).toBe(paintedPixels.hash)

    // Re-read the current revision before the next apply. A no-op metadata
    // update is accepted at that revision and does not add history.
    const reRead = resultValue(await client.callTool('inspect_scene', {}))
    const noop = await client.callTool('apply_edits', {
      dslVersion: 1,
      baseRevision: reRead.revision,
      label: 'Independent re-read no-op',
      commands: [
        {
          type: 'update-clip',
          clipId: 'clip-smoke-paint',
          endFrame: 24,
        },
      ],
    })
    evidence.paint.reRead = {
      revision: reRead.revision,
      result: resultValue(noop),
    }
    expect(noop.isError).toBe(false)
    expect(resultValue(noop)).toMatchObject({
      ok: true,
      revision: reRead.revision,
      affected: { partIds: [], faceIds: [] },
    })
    expect(resultValue(noop).affected.clipIds).toBeUndefined()
    expect(resultValue(noop).affected.textureIds).toBeUndefined()

    // One UI Undo removes clips, mapping and pixels while keeping the setup
    // part, and restores the atlas bytes exactly.
    await clickButton('Undo')
    const afterPaintUndo = await inspect()
    const clipsUndone = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'clips' },
      }),
    )
    const faceUndone = resultValue(
      await client.callTool('inspect_scene', {
        query: { kind: 'face-paint', faceId: addedFaceId },
      }),
    )
    const undonePixels = await waitFor(
      async () => {
        const current = await textureHash()
        return current !== null && current.hash === baselinePixels.hash
          ? current
          : null
      },
      { label: 'restored atlas bytes' },
    )
    const browserClipsUndone = await inspectDetails({ kind: 'clips' })
    const browserFaceUndone = await inspectDetails({
      kind: 'face-paint',
      faceId: addedFaceId,
    })
    evidence.paint.undo = {
      revision: afterPaintUndo.revision,
      clips: clipsUndone,
      face: faceUndone,
      pixels: undonePixels,
      partsRestored:
        stableJson(afterPaintUndo.parts) === stableJson(afterSetup.parts),
      browserParity: {
        clips: stableJson(browserClipsUndone) === stableJson(clipsUndone),
        face: stableJson(browserFaceUndone) === stableJson(faceUndone),
      },
    }
    expect(browserClipsUndone).toEqual(clipsUndone)
    expect(browserFaceUndone).toEqual(faceUndone)
    expect(afterPaintUndo.revision).toBe(afterPaint.revision + 1)
    expect(evidence.paint.undo.partsRestored).toBe(true)
    expect(clipsUndone.items).toEqual(clipsBefore.items)
    expect(faceUndone.texture).toBeNull()
    expect(faceUndone.paintBounds).toBeNull()
    expect(undonePixels.hash).toBe(baselinePixels.hash)

    await disconnect()
    await waitFor(
      async () => (await panelSnapshot()).status === 'disconnected',
      { label: 'disconnect' },
    )
    const revokedInspect = await client.callTool('inspect_scene', {})
    evidence.revoke.inspect = resultValue(revokedInspect)
    evidence.revoke.isError = revokedInspect.isError
    evidence.revoke.cleanExit = await client.close()

    // A fresh connection gets a fresh grant for the next session.
    const fresh = new McpClient(HELPER)
    await fresh.initialize()
    evidence.freshGrant.tools = await fresh.listTools()
    const freshPre = await fresh.callTool('inspect_scene', {})
    evidence.freshGrant.preApproval = resultValue(freshPre)
    const freshPending = await waitFor(
      async () => (await panelSnapshot()).pending[0],
      { label: 'fresh pending attachment' },
    )
    evidence.freshGrant.attachmentId = freshPending.attachmentId
    await decide(freshPending.attachmentId, 'allow')
    const freshInspect = await fresh.callTool('inspect_scene', {})
    evidence.freshGrant.inspect = resultValue(freshInspect)
    evidence.freshGrant.isError = freshInspect.isError
    expect(freshInspect.isError).toBe(false)

    // Replacing the project revokes the fresh grant.
    await clickButton('Open')
    await waitFor(
      async () => (await panelSnapshot()).status === 'disconnected',
      { label: 'project replacement disconnect' },
    )
    const replacedInspect = await fresh.callTool('inspect_scene', {})
    evidence.replacement.inspect = resultValue(replacedInspect)
    evidence.replacement.isError = replacedInspect.isError
    evidence.replacement.cleanExit = await fresh.close()

    // A separate host exit closes the approved socket; the window returns to
    // disconnected without an explicit Disconnect click.
    const host = new McpClient(HELPER)
    await host.initialize()
    await host.listTools()
    await host.callTool('inspect_scene', {})
    const hostPending = await waitFor(
      async () => (await panelSnapshot()).pending[0],
      { label: 'host-exit pending attachment' },
    )
    await decide(hostPending.attachmentId, 'allow')
    await waitFor(
      async () => (await panelSnapshot()).grant !== null,
      { label: 'host-exit connected grant' },
    )
    evidence.hostExit = {
      connected: (await panelSnapshot()).grant !== null,
    }
    evidence.hostExit.cleanExit = await host.close()
    await waitFor(
      async () => (await panelSnapshot()).status === 'disconnected',
      { label: 'host-exit disconnect' },
    )
    evidence.hostExit.status = (await panelSnapshot()).status

    writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`)
  })
})
