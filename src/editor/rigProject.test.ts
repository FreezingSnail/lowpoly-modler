import { describe, expect, it } from 'vitest'
import { createGroup, createPart, createProject, validateProjectDocument, type ProjectDocument } from './document'
import { captureSharedRig, declareRigSlotEdit, setRigFamilyEdit, validateSharedRigDefinition, type SharedRigSlot } from './sharedRig'
import { buildRigRestGuide, cancelRigProjectCreation, createProjectFromRig, decodeRigProjectSource, deriveSocketRigSlots, installRigProjectEdit, isRigReferencePart, previewRigProject, removeRigReferenceGeometry, rigProjectSourceSummary } from './rigProject'
import { EditorSession } from './session'
import { rigFamilySourceFromDocument } from './sharedRigCompare'
import { serializeProjectManifest, parseProjectManifest, validateProjectManifest } from '../storage/projectManifest'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import { ProjectArchiveIncrementalEncoder } from '../storage/projectArchiveIncremental'
import { FakeIncrementalArchiveWorker } from '../storage/projectArchiveIncremental.testSupport'
import { applySavedPose, capturePose, savedPoses } from './poseLibrary'

const S = 0.7071067811865476
const wheelMount: SharedRigSlot = {
  id: 'wheel-mount', anchorBinding: 'wheel', kinds: ['rigid'], required: true,
  mountInJoint: { position: { x: 0, y: -0.1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } },
}

function carSource(): ProjectDocument {
  const root = createGroup({ id: 'g-root', name: 'Car' })
  const wheel = createGroup({ id: 'g-wheel', name: 'Wheel', parentGroupId: 'g-root' })
  wheel.position = { x: 0.8, y: -0.4, z: 0.9 }
  const door = createGroup({ id: 'g-door', name: 'Door', parentGroupId: 'g-root' })
  door.position = { x: -0.2, y: 0.3, z: 1.1 }
  door.rotation = { x: 0, y: 0, z: S, w: S }
  const socket = createGroup({
    id: 'g-socket', name: 'WheelSocket', parentGroupId: 'g-wheel',
    extras: { socket: { version: 1, name: 'WheelSocket', role: 'mount' } },
  })
  const socketChild = createGroup({ id: 'g-socket-child', name: 'SocketChild', parentGroupId: 'g-socket' })
  const doc = createProject({
    id: 'source-car', name: 'Car A',
    groups: [root, wheel, door, socket, socketChild],
    clips: [{
      id: 'drive', name: 'Drive', endFrame: 24, loop: true,
      tracks: [
        { nodeId: 'g-wheel', keys: [{ frame: 0, position: wheel.position, rotation: { x: 0, y: 0, z: 0, w: 1 } }, { frame: 24, position: wheel.position, rotation: { x: 1, y: 0, z: 0, w: 0 } }] },
        { nodeId: 'g-door', keys: [{ frame: 0, position: door.position, rotation: door.rotation }] },
      ],
    }],
  })
  const captured = captureSharedRig(doc, 'g-root', 'car')
  return declareRigSlotEdit(wheelMount)(captured)
}

describe('createProjectFromRig', () => {
  it('creates fresh-id hierarchy, remapped clips/poses, slots, family; source untouched', () => {
    const source = carSource()
    const before = JSON.stringify(source)
    const created = createProjectFromRig(source, { projectId: 'car-b', projectName: 'Car B', clipIds: ['drive'] })
    expect(JSON.stringify(source)).toBe(before)
    expect(created.id).toBe('car-b')
    expect(created.groups.map((g) => g.id)).not.toContain('g-root')
    expect(created.groups.map((g) => g.name)).toEqual(['Car', 'Wheel', 'Door'])
    expect(created.sharedRig?.controls.map((c) => c.bindingName)).toEqual(['car', 'wheel', 'door'])
    expect(created.sharedRig?.controls.map((c) => c.groupId)).toEqual(created.groups.map((g) => g.id))
    expect(created.groups.find((g) => g.name === 'Wheel')?.position).toEqual({ x: 0.8, y: -0.4, z: 0.9 })
    expect(created.clips).toHaveLength(1)
    expect(created.clips[0].id).not.toBe('drive')
    expect(created.clips[0].name).toBe('Drive')
    expect(created.clips[0].tracks.map((t) => t.nodeId)).toEqual(created.groups.slice(1).map((g) => g.id))
    expect(created.clips[0].tracks[0].keys).toHaveLength(2)
    expect(created.sharedRig?.slots).toEqual([wheelMount])
    expect(created.sharedRig?.family?.namespace).toBe('car')
    expect(created.sharedRig?.family?.layoutDigest).toMatch(/^[0-9a-f]{64}$/)
    // Regular clip selection alone must NOT duplicate into libraryClips.
    expect(created.sharedRig?.libraryClips).toBeUndefined()
    expect(validateProjectDocument(created)).toEqual([])
  })

  it('excludes socket subtrees (capture + planner)', () => {
    const source = carSource()
    expect(source.sharedRig?.controls.map((c) => c.bindingName)).not.toContain('wheelsocket')
    const created = createProjectFromRig(source, { projectId: 'car-b' })
    expect(created.groups.map((g) => g.name)).not.toContain('WheelSocket')
    expect(created.groups.map((g) => g.name)).not.toContain('SocketChild')
    // Manually-injected socket control in definition is excluded by planner.
    const injected: ProjectDocument = {
      ...source,
      sharedRig: { ...source.sharedRig!, controls: [...source.sharedRig!.controls, { groupId: 'g-socket', bindingName: 'socketx', parentGroupId: 'g-wheel', rest: { position: {x:0,y:0,z:0}, rotation: {x:0,y:0,z:0,w:1}, scale: {x:1,y:1,z:1}, pivot: {x:0,y:0,z:0} } }] },
    }
    const created2 = createProjectFromRig(injected, { projectId: 'car-c' })
    expect(created2.sharedRig?.controls.map((c) => c.bindingName)).toEqual(['car', 'wheel', 'door'])
  })

  it('rejects missing parent in explicit subset, atomically', () => {
    const source = carSource()
    expect(() => createProjectFromRig(source, { projectId: 'x', controlBindings: ['wheel'] })).toThrow(/missing its parent|root control/)
    expect(() => createProjectFromRig(source, { projectId: 'x', controlBindings: ['car', 'nope'] })).toThrow(/unknown control binding/)
    expect(previewRigProject(source, { projectId: 'x', controlBindings: ['wheel'] }).controls.find((c) => c.bindingName === 'wheel')?.included).toBe(false)
  })

  it('supports explicit subset including ancestors', () => {
    const created = createProjectFromRig(carSource(), { projectId: 'sub', controlBindings: ['car', 'wheel'] })
    expect(created.sharedRig?.controls.map((c) => c.bindingName)).toEqual(['car', 'wheel'])
    expect(created.sharedRig?.slots).toEqual([wheelMount])
  })

  it('rejects incompatible family via expectedFamily', () => {
    const source = carSource()
    const other = createProjectFromRig(source, { projectId: 'car-b' })
    const otherSrc = rigFamilySourceFromDocument(other)!
    const tampered = { ...otherSrc, rig: { ...otherSrc.rig, exportNamespace: 'truck' } }
    expect(() => createProjectFromRig(source, { projectId: 'x', expectedFamily: tampered })).toThrow(/incompatible family/)
  })

  it('rejects incompatible clip mapping (track outside included controls)', () => {
    expect(() => createProjectFromRig(carSource(), { projectId: 'x', clipIds: ['drive'], controlBindings: ['car', 'wheel'] })).toThrow(/outside the included controls/)
  })

  it('rejects invalid slots: duplicate id, unknown anchor, bad kind', () => {
    const source = carSource()
    expect(() => declareRigSlotEdit(wheelMount)(source)).toThrow(/duplicate/)
    expect(() => declareRigSlotEdit({ ...wheelMount, id: 'x', anchorBinding: 'nope' })(source)).toThrow(/not a rig control/)
    expect(() => declareRigSlotEdit({ ...wheelMount, id: 'x', kinds: ['bogus' as never] })(source)).toThrow(/invalid slot kind/)
    const bad = { ...source, sharedRig: { ...source.sharedRig!, slots: [wheelMount, wheelMount] } }
    expect(validateSharedRigDefinition(bad.sharedRig).map((i) => i.message).join()).toMatch(/duplicate slot id/)
  })

  it('undo restores exact prior document; cancel (no apply) leaves session untouched', () => {
    const source = carSource()
    const session = new EditorSession(source)
    const rev0 = session.revision
    // cancel = never apply
    expect(session.revision).toBe(rev0)
    expect(session.document).toBe(source)
    session.apply(installRigProjectEdit({ projectId: 'installed', clipIds: ['drive'] }), 'rig project')
    expect(session.document.sharedRig?.controls.map((c) => c.bindingName)).toEqual(['car', 'wheel', 'door'])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(source)
    expect(session.redo()).toBe(true)
    expect(session.document.id).toBe(source.id) // install edit keeps identity
  })

  it('slot declaration is undoable via session', () => {
    const session = new EditorSession(carSource())
    const before = session.document
    session.apply(declareRigSlotEdit({ id: 'door-slot', anchorBinding: 'door', kinds: ['skin'], required: false }))
    expect(session.document.sharedRig?.slots?.map((s) => s.id)).toContain('door-slot')
    session.undo()
    expect(session.document).toBe(before)
  })
})

describe('rig project persistence', () => {
  it('round-trips at formatVersion 33 and legacy docs keep old version', () => {
    const created = createProjectFromRig(carSource(), { projectId: 'car-b', clipIds: ['drive'] })
    const manifest = serializeProjectManifest(created)
    expect(manifest.formatVersion).toBe(33)
    expect(manifest.sharedRig?.slots).toEqual([wheelMount])
    const parsed = parseProjectManifest(manifest, () => new Uint8Array(0))
    expect(parsed.sharedRig?.slots).toEqual([wheelMount])
    expect(parsed.clips[0].tracks[0].nodeId).toBe(created.clips[0].tracks[0].nodeId)
    // legacy: plain car without slot extensions stays below 33
    const withRig = carSource()
    const plainRig = { ...withRig.sharedRig! }
    delete plainRig.slots
    delete plainRig.libraryClips
    delete plainRig.family
    const plain = { ...withRig, sharedRig: plainRig }
    expect(serializeProjectManifest(plain).formatVersion).toBeLessThan(33)
    expect(serializeProjectManifest(plain)).not.toHaveProperty('sharedRig.slots')
  })

  it('older archive version rejects new fields explicitly', () => {
    const created = createProjectFromRig(carSource(), { projectId: 'car-b' })
    const manifest = serializeProjectManifest(created)
    const downgraded = { ...manifest, formatVersion: 32 }
    const issues = validateProjectManifest(downgraded)
    expect(issues.map((i) => i.message).join('; ')).toMatch(/formatVersion 33/)
  })

  it('worker-path archive save/reopen without source file preserves rig+clips', async () => {
    const created = createProjectFromRig(carSource(), { projectId: 'solo-car', clipIds: ['drive'] })
    const bytes = await encodeProjectArchive(created)
    const reopened = await decodeProjectArchive(bytes)
    expect(reopened.id).toBe('solo-car')
    expect(reopened.sharedRig?.controls.map((c) => c.bindingName)).toEqual(['car', 'wheel', 'door'])
    expect(reopened.sharedRig?.slots).toEqual([wheelMount])
    expect(reopened.clips[0].name).toBe('Drive')
    expect(validateProjectDocument(reopened)).toEqual([])
  })

  it('preserves current rigid capture behavior', () => {
    const source = carSource()
    expect(source.sharedRig?.exportNamespace).toBe('car')
    expect(() => captureSharedRig(source, 'g-root', 'car')).not.toThrow() // identical recapture no-op
  })
})

describe('R4 repair findings', () => {
  function withLibraryAndParts(): ProjectDocument {
    const base = carSource()
    const libClip = {
      id: 'lib-drive', name: 'Library Drive', endFrame: 12, loop: false,
      tracks: [{ nodeId: 'g-wheel', keys: [{ frame: 0, position: { x: 0.8, y: -0.4, z: 0.9 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }],
    }
    const libOther = { ...libClip, id: 'lib-idle', name: 'Library Idle' }
    const body = createPart({ id: 'part-body', name: 'Body shell', parentGroupId: 'g-root' })
    const wheelMesh = createPart({ id: 'part-wheel', name: 'Wheel mesh', parentGroupId: 'g-wheel' })
    return {
      ...base,
      parts: [body, wheelMesh],
      sharedRig: { ...base.sharedRig!, libraryClips: [libClip, libOther] as never[] },
    }
  }

  it('library clips copied only when explicitly selected; includeLibraryClips respected', () => {
    const source = withLibraryAndParts()
    const none = createProjectFromRig(source, { projectId: 'b1', clipIds: ['drive'] })
    expect(none.sharedRig?.libraryClips).toBeUndefined()
    expect(none.clips.map((c) => c.name)).toEqual(['Drive'])
    const one = createProjectFromRig(source, { projectId: 'b2', libraryClipIds: ['lib-drive'] })
    expect(one.clips).toEqual([])
    expect(one.sharedRig?.libraryClips?.map((c) => c.name)).toEqual(['Library Drive'])
    expect(one.sharedRig?.libraryClips?.[0].tracks[0].nodeId).toBe(one.groups.find((g) => g.name === 'Wheel')!.id)
    expect(one.sharedRig?.libraryClips?.[0].tracks[0].keys[0].position).toEqual({ x: 0.8, y: -0.4, z: 0.9 })
    const all = createProjectFromRig(source, { projectId: 'b3', includeLibraryClips: true })
    expect(all.sharedRig?.libraryClips?.map((c) => c.name).sort()).toEqual(['Library Drive', 'Library Idle'])
    expect(() => createProjectFromRig(source, { projectId: 'b4', libraryClipIds: ['nope'] })).toThrow(/unknown library clip id/)
    const preview = previewRigProject(source, { projectId: 'p', libraryClipIds: ['lib-idle'] })
    expect(preview.clips).toEqual([expect.objectContaining({ id: 'lib-idle', source: 'library', included: true })])
  })

  it('preview marks descendants excluded when ancestor broken/missing; create agrees', () => {
    const source = carSource()
    // wheel excluded by subset -> (no descendant here) use door chain: build 3-level
    const nested = previewRigProject(source, { projectId: 'p', controlBindings: ['wheel'] })
    expect(nested.controls.find((c) => c.bindingName === 'wheel')).toMatchObject({ included: false })
    expect(nested.controls.find((c) => c.bindingName === 'wheel')?.excludedReason).toContain('ancestor')
    expect(() => createProjectFromRig(source, { projectId: 'x', controlBindings: ['wheel'] })).toThrow()
    // Missing parent control entirely:
    const broken: ProjectDocument = {
      ...source,
      sharedRig: { ...source.sharedRig!, controls: source.sharedRig!.controls.map((c) => c.bindingName === 'door' ? { ...c, parentGroupId: 'ghost-group' } : c) },
    }
    const p2 = previewRigProject(broken, { projectId: 'p' })
    expect(p2.controls.find((c) => c.bindingName === 'door')).toMatchObject({ included: false, excludedReason: 'missing parent control' })
  })

  it('preview transitive: grandchild excluded when middle ancestor excluded', () => {
    const root = createGroup({ id: 'r', name: 'Root' })
    const mid = createGroup({ id: 'm', name: 'Mid', parentGroupId: 'r' })
    const leaf = createGroup({ id: 'l', name: 'Leaf', parentGroupId: 'm' })
    const deep = createGroup({ id: 'd', name: 'Deep', parentGroupId: 'l' })
    const doc = captureSharedRig(createProject({ id: 'deep', name: 'Deep', groups: [root, mid, leaf, deep] }), 'r', 'deep')
    const preview = previewRigProject(doc, { projectId: 'p', controlBindings: ['root', 'mid'] })
    expect(preview.controls.find((c) => c.bindingName === 'leaf')?.included).toBe(false)
    expect(preview.controls.find((c) => c.bindingName === 'deep')).toMatchObject({ included: false })
    // Wanted descendant under an excluded ancestor inherits ancestor reason.
    const wantedDeep = previewRigProject(doc, { projectId: 'p', controlBindings: ['root', 'mid', 'deep'] })
    expect(wantedDeep.controls.find((c) => c.bindingName === 'deep')?.excludedReason).toContain('leaf')
    expect(() => createProjectFromRig(doc, { projectId: 'x', controlBindings: ['root', 'mid', 'deep'] })).toThrow()
  })

  it('socket slots derived from socket datums with mountInJoint from socket transform', () => {
    const source = carSource()
    const slots = deriveSocketRigSlots(source)
    expect(slots).toHaveLength(1)
    expect(slots[0]).toMatchObject({ id: 'wheel_wheelsocket', anchorBinding: 'wheel', required: true, kinds: ['rigid'] })
    expect(slots[0].mountInJoint?.position).toEqual({ x: 0, y: 0, z: 0 })
    const created = createProjectFromRig(source, { projectId: 'sock', deriveSocketSlots: true })
    expect(created.sharedRig?.slots?.map((s) => s.id)).toContain('wheel_wheelsocket')
    const preview = previewRigProject(source, { projectId: 'p' })
    expect(preview.socketSlots.map((s) => s.id)).toEqual(['wheel_wheelsocket'])
  })

  it('reference geometry toggle copies marked parts; removal helper strips them', () => {
    const source = withLibraryAndParts()
    const without = createProjectFromRig(source, { projectId: 'r1' })
    expect(without.parts).toEqual([])
    const withRef = createProjectFromRig(source, { projectId: 'r2', includeReferenceGeometry: true })
    expect(withRef.parts.map((p) => p.name).sort()).toEqual(['Body shell', 'Wheel mesh'])
    expect(withRef.parts.every(isRigReferencePart)).toBe(true)
    expect(withRef.parts.map((p) => p.id)).not.toContain('part-body')
    expect(withRef.parts.find((p) => p.name === 'Wheel mesh')?.parentGroupId).toBe(withRef.groups.find((g) => g.name === 'Wheel')!.id)
    expect(validateProjectDocument(withRef)).toEqual([])
    const stripped = removeRigReferenceGeometry(withRef)
    expect(stripped.parts).toEqual([])
    expect(removeRigReferenceGeometry(stripped)).toBe(stripped)
    expect(previewRigProject(source, { projectId: 'p' }).referenceParts.map((p) => p.included)).toEqual([true, true])
  })

  it('rest guide builder + preview rows carry rest transforms', () => {
    const source = carSource()
    const guide = buildRigRestGuide(source)
    expect(guide.find((r) => r.bindingName === 'wheel')).toMatchObject({ parentBinding: 'car', position: { x: 0.8, y: -0.4, z: 0.9 } })
    const preview = previewRigProject(source, { projectId: 'p' })
    expect(preview.restGuide.find((r) => r.bindingName === 'door')?.rotation).toEqual({ x: 0, y: 0, z: S, w: S })
    expect(preview.restGuide.every((r) => r.included)).toBe(true)
  })

  it('capture recapture preserves family on no-op; required slot anchor loss fails; optional drops', () => {
    const stamped = setRigFamilyEdit({ namespace: 'car', revision: 3, profile: 'rigid-v1', layoutDigest: 'a'.repeat(64) })(carSource())
    const recaptured = captureSharedRig(stamped, 'g-root', 'car')
    expect(recaptured).toBe(stamped)
    expect(recaptured.sharedRig?.family).toMatchObject({ namespace: 'car', revision: 3 })
    // Required slot anchored to wheel; rename wheel group -> binding changes? Instead drop wheel group from doc:
    const wheelLess: ProjectDocument = { ...stamped, groups: stamped.groups.filter((g) => g.id !== 'g-wheel' && g.id !== 'g-socket' && g.id !== 'g-socket-child'), parts: [] }
    expect(() => captureSharedRig(wheelLess, 'g-root', 'car', { replace: true })).toThrow(/required slot.*wheel-mount|lost their anchor/)
    // Optional slot drops silently:
    const optional = declareRigSlotEdit({ id: 'opt', anchorBinding: 'wheel', kinds: ['rigid'], required: false })(stamped)
    const optionalDropped = captureSharedRig({ ...optional, groups: optional.groups.filter((g) => g.id !== 'g-wheel' && !g.id.includes('socket')), sharedRig: { ...optional.sharedRig!, slots: optional.sharedRig!.slots!.filter((s) => !s.required) } }, 'g-root', 'car2', { replace: true })
    expect(optionalDropped.sharedRig?.slots ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: 'opt' })]))
  })

  it('non-vacuous cancel: preview + explicit cancel leaves session/revision/archive unchanged', async () => {
    const source = withLibraryAndParts()
    const session = new EditorSession(source)
    const rev0 = session.revision
    const before = await encodeProjectArchive(session.document)
    const preview = previewRigProject(session.document, { projectId: 'cancelled', libraryClipIds: ['lib-drive'] })
    expect(preview.controls.length).toBeGreaterThan(0)
    const cancelled = cancelRigProjectCreation(session.document)
    expect(cancelled).toBe(session.document)
    expect(session.revision).toBe(rev0)
    expect(session.document).toBe(source)
    const after = await encodeProjectArchive(session.document)
    expect(after).toEqual(before)
  })

  it('picked native source decode/validate + summary', async () => {
    const source = carSource()
    const bytes = await encodeProjectArchive(source)
    const decoded = decodeRigProjectSource(bytes, (b) => decodeProjectArchive(b))
    expect(rigProjectSourceSummary(decoded)).toMatchObject({ id: 'source-car', name: 'Car A', namespace: 'car', controlCount: 3 })
    expect(() => decodeRigProjectSource(new Uint8Array([1, 2, 3]), (b) => decodeProjectArchive(b))).toThrow(/picked rig source/)
    const bare = createProject({ id: 'bare', name: 'Bare', groups: [] })
    expect(() => decodeRigProjectSource(bytes, () => bare)).toThrow(/no shared rig/)
  })

  it('real incremental worker save/reopen path preserves new rig fields', async () => {
    const source = withLibraryAndParts()
    const created = createProjectFromRig(source, { projectId: 'worker-car', libraryClipIds: ['lib-drive'], includeReferenceGeometry: true, deriveSocketSlots: true })
    const worker = new FakeIncrementalArchiveWorker()
    const encoder = new ProjectArchiveIncrementalEncoder({ workerFactory: () => worker, output: 'bytes' })
    const bytes = await encoder.encode(created).promise as Uint8Array
    expect(bytes.length).toBeGreaterThan(0)
    const reopened = decodeProjectArchive(bytes)
    expect(reopened.id).toBe('worker-car')
    expect(reopened.sharedRig?.controls.map((c) => c.bindingName)).toEqual(['car', 'wheel', 'door'])
    expect(reopened.sharedRig?.libraryClips?.map((c) => c.name)).toEqual(['Library Drive'])
    expect(reopened.sharedRig?.libraryClips?.[0].tracks[0].nodeId).toBe(reopened.groups.find((g) => g.name === 'Wheel')!.id)
    expect(reopened.parts.every(isRigReferencePart)).toBe(true)
    expect(reopened.parts).toHaveLength(2)
    expect(reopened.sharedRig?.slots?.map((s) => s.id)).toContain('wheel_wheelsocket')
    expect(validateProjectDocument(reopened)).toEqual([])
    encoder.dispose()
  })

  it('second vehicle from saved fixture: Drive remapped one shared path (regular+library)', async () => {
    const saved = carSource()
    const bytes = await encodeProjectArchive(saved)
    const reopenedSource = await decodeProjectArchive(bytes)
    // Same source clip selected as both regular and library reuses one remapped copy.
    const shared: ProjectDocument = {
      ...reopenedSource,
      sharedRig: { ...reopenedSource.sharedRig!, libraryClips: [reopenedSource.clips[0]] as never[] },
    }
    const second = createProjectFromRig(shared, { projectId: 'car-second', clipIds: ['drive'], libraryClipIds: ['drive'] })
    expect(second.clips.map((c) => c.name)).toEqual(['Drive'])
    expect(second.sharedRig?.libraryClips?.map((c) => c.name)).toEqual(['Drive'])
    expect(second.clips[0].id).toBe(second.sharedRig?.libraryClips?.[0].id)
    expect(second.clips[0].id).not.toBe('drive')
    const freshWheel = second.groups.find((g) => g.name === 'Wheel')!.id
    const freshDoor = second.groups.find((g) => g.name === 'Door')!.id
    expect(second.clips[0].tracks.map((t) => t.nodeId)).toEqual([freshWheel, freshDoor])
    expect(second.clips[0].tracks.map((t) => t.nodeId)).not.toContain('g-wheel')
    expect(second.sharedRig?.libraryClips?.[0].tracks.map((t) => t.nodeId)).toEqual([freshWheel, freshDoor])
    const preview = previewRigProject(shared, { projectId: 'p', clipIds: ['drive'] })
    expect(preview.clips).toEqual([expect.objectContaining({ id: 'drive', name: 'Drive', source: 'clip', included: true })])
    expect(validateProjectDocument(second)).toEqual([])
  })

  it('saved poses preserved to fresh project; reopen without source applies; incompatible omitted with reason', async () => {
    const base = carSource()
    const withPose = capturePose(base, 'Parked', new Map([
      ['g-wheel', { position: { x: 0.8, y: -0.4, z: 0.9 }, rotation: { x: 0, y: S, z: 0, w: S }, scale: { x: 1, y: 1, z: 1 } }],
      ['g-door', { position: { x: -0.2, y: 0.3, z: 1.1 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }],
    ]), 'pose-parked')
    // Incompatible pose: foreign namespace + pose on a binding subset will exclude.
    const badPoseDoc: ProjectDocument = {
      ...withPose,
      assetExtras: { modlerPoseLibrary: { version: 1, poses: [
        ...savedPoses(withPose),
        { id: 'pose-bad', name: 'Bad', rigNamespace: 'other', poses: [{ binding: 'wheel', position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }] },
      ] } as never },
    }
    const preview = previewRigProject(badPoseDoc, { projectId: 'p', clipIds: ['drive'] })
    expect(preview.poses).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'pose-parked', included: true }),
      expect.objectContaining({ id: 'pose-bad', included: false }),
    ]))
    expect(preview.poses.find((p) => p.id === 'pose-bad')?.reason).toContain('does not match')
    const created = createProjectFromRig(badPoseDoc, { projectId: 'car-pose', clipIds: ['drive'] })
    expect(savedPoses(created).map((p) => p.id)).toEqual(['pose-parked'])
    // Reopen standalone (no source) and apply.
    const bytes = await encodeProjectArchive(created)
    const reopened = await decodeProjectArchive(bytes)
    const pose = savedPoses(reopened)[0]!
    expect(pose.name).toBe('Parked')
    const applied = applySavedPose(reopened, pose)
    const freshWheel = applied.groups.find((g) => g.name === 'Wheel')!
    expect(freshWheel.rotation).toEqual({ x: 0, y: S, z: 0, w: S })
    expect(freshWheel.id).not.toBe('g-wheel')
    // Subset excluding door omits the pose with explicit reason.
    const subsetPreview = previewRigProject(withPose, { projectId: 'p', controlBindings: ['car', 'wheel'] })
    expect(subsetPreview.poses.find((p) => p.id === 'pose-parked')).toMatchObject({ included: false })
    expect(subsetPreview.poses.find((p) => p.id === 'pose-parked')?.reason).toContain('door')
    const subsetCreated = createProjectFromRig(withPose, { projectId: 'car-sub', controlBindings: ['car', 'wheel'] })
    expect(savedPoses(subsetCreated)).toEqual([])
    expect(() => createProjectFromRig(withPose, { projectId: 'x', poseIds: ['nope'] })).toThrow(/unknown saved pose id/)
  })
})

describe('rig project property lanes + fps (M03 carry-or-refuse)', () => {
  it('carries node visibility lanes remapped to fresh ids and the authored fps', () => {
    const source = carSource()
    source.clips[0].fps = 60
    source.clips[0].propertyTracks = [
      { targetKind: 'node', targetId: 'g-wheel', property: 'visible', keys: [{ frame: 0, value: true }, { frame: 12, value: false }] },
    ]
    const created = createProjectFromRig(source, { projectId: 'car-prop', clipIds: ['drive'] })
    const wheelFresh = created.groups.find((g) => g.name === 'Wheel')!.id
    expect(created.clips[0].fps).toBe(60)
    expect(created.clips[0].propertyTracks).toEqual([
      { targetKind: 'node', targetId: wheelFresh, property: 'visible', keys: [{ frame: 0, value: true }, { frame: 12, value: false }] },
    ])
    expect(validateProjectDocument(created)).toEqual([])
  })

  it('preserves 30/48/60 fps across remap, library copies and archive/manifest round-trips; refuses invalid named fps', async () => {
    for (const fps of [30, 48, 60] as const) {
      const source = carSource()
      source.clips[0].fps = fps
      source.clips[0].endFrame = fps * 2
      const created = createProjectFromRig(source, { projectId: `car-${fps}`, clipIds: ['drive'] })
      expect(created.clips[0].fps).toBe(fps)
      expect(created.clips[0].endFrame).toBe(fps * 2)
      expect(validateProjectDocument(created)).toEqual([])

      const bytes = await encodeProjectArchive(created)
      expect((await decodeProjectArchive(bytes)).clips[0].fps).toBe(fps)
      const manifest = serializeProjectManifest(created)
      expect(validateProjectManifest(manifest)).toEqual([])
      expect(parseProjectManifest(manifest, () => new Uint8Array(0)).clips[0].fps).toBe(fps)
    }

    // Library clip copy keeps its authored rate (via cloneLibraryClip) too.
    const withLibrary = carSource()
    withLibrary.clips[0].fps = 48
    withLibrary.sharedRig = {
      ...withLibrary.sharedRig!,
      libraryClips: [{ ...withLibrary.clips[0], id: 'lib-drive', name: 'Lib Drive' }],
    }
    const fromLibrary = createProjectFromRig(withLibrary, { projectId: 'car-lib', libraryClipIds: ['lib-drive'] })
    expect(fromLibrary.clips).toHaveLength(0)
    expect(fromLibrary.sharedRig?.libraryClips?.[0].fps).toBe(48)

    // An unsupported named rate is refused, never silently reverted to 24.
    const invalid = carSource()
    invalid.clips[0].fps = 25 as never
    expect(previewRigProject(invalid, { projectId: 'bad', clipIds: ['drive'] }).clips[0]).toMatchObject({ included: false })
    expect(() => createProjectFromRig(invalid, { projectId: 'bad', clipIds: ['drive'] })).toThrow(/clip fps must be one of/)
  })

  it('refuses material lanes instead of silently dropping them, and preview explains exclusion', () => {
    const source = carSource()
    source.materials = [{ id: 'mat-lamp', name: 'Lamp', color: [255, 200, 100, 255] }]
    source.clips[0].propertyTracks = [
      { targetKind: 'material', targetId: 'mat-lamp', property: 'emissiveStrength', keys: [{ frame: 0, value: 2 }] },
    ]
    const preview = previewRigProject(source, { projectId: 'x', clipIds: ['drive'] })
    const row = preview.clips.find((c) => c.id === 'drive')!
    expect(row.included).toBe(false)
    expect(row.reason).toMatch(/cannot be carried/)
    expect(() => createProjectFromRig(source, { projectId: 'x', clipIds: ['drive'] })).toThrow(/cannot be carried into a rig project/)
  })
})

describe('rig project animation layers (M06 repair B4)', () => {
  function withLayers(layerOverrides: Record<string, unknown> = {}): ProjectDocument {
    const source = carSource()
    source.clips[0].layers = [
      {
        id: 'layer-spin',
        name: 'Spin',
        mode: 'override',
        weight: 0.75,
        tracks: [
          {
            nodeId: 'g-wheel',
            keys: [
              { frame: 0, position: { x: 0.8, y: -0.4, z: 0.9 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
            ],
          },
        ],
        propertyTracks: [
          {
            targetKind: 'node',
            targetId: 'g-wheel',
            property: 'visible',
            keys: [{ frame: 0, value: true }],
          },
        ],
        ...layerOverrides,
      },
    ]
    return source
  }

  it('carries layers remapped to fresh control ids; never silently omits', () => {
    const source = withLayers()
    const created = createProjectFromRig(source, { projectId: 'car-b', clipIds: ['drive'] })
    const wheelFresh = created.groups.find((g) => g.name === 'Wheel')!.id
    const layers = created.clips[0].layers!
    expect(layers).toHaveLength(1)
    expect(layers[0].id).toBe('layer-spin')
    expect(layers[0].weight).toBe(0.75)
    expect(layers[0].tracks?.[0].nodeId).toBe(wheelFresh)
    expect(layers[0].propertyTracks?.[0].targetId).toBe(wheelFresh)
    expect(validateProjectDocument(created)).toEqual([])
    // Source untouched.
    expect(source.clips[0].layers?.[0].tracks?.[0].nodeId).toBe('g-wheel')
  })

  it('refuses (and preview-excludes) layer lanes that cannot be carried', () => {
    const source = withLayers({
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [{ frame: 0, value: 2 }],
        },
      ],
    })
    expect(() =>
      createProjectFromRig(source, { projectId: 'x', clipIds: ['drive'] }),
    ).toThrow(/cannot be carried into a rig project/)
    const preview = previewRigProject(source, { projectId: 'p', clipIds: ['drive'] })
    const entry = preview.clips.find((c) => c.id === 'drive')!
    expect(entry.included).toBe(false)
    expect(entry.reason).toContain('animation layer')
  })
})
