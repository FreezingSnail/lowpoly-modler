import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Face,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import {
  canonicalCinematicJson,
  cinematicSourceFingerprint,
} from './cinematicDeliveryManifest'
import {
  assertPrefabFamilyDeliveryReady,
  planPrefabFamilyDelivery,
  prefabFamilyAssetId,
  prefabFamilyPlanFingerprint,
  prefabFamilySourceFingerprint,
  PrefabFamilyDeliveryBlockedError,
  type PrefabFamilyDeliveryPlan,
} from './prefabFamilyDelivery'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }
const TEX = 'tex-widget'

function boxWith(
  id: string,
  name: string,
  parentGroupId: string | null,
  materialId: string,
  opts: { mapped?: boolean } = {},
): ProjectDocument['parts'][number] {
  const part = createPart({
    id,
    name,
    parentGroupId,
    mesh: createBoxMesh({ idPrefix: id }),
    transform: createIdentityTransform(),
  })
  const faces = part.mesh.faces.map((face, index) => {
    const withMaterial = { ...face, materialId } as Face
    if (opts.mapped === true && index === 0) {
      return {
        ...withMaterial,
        textureId: TEX,
        slot: 0,
        uvs: face.vertexIds.map(() => ({ u: 0, v: 0 })),
      } as Face
    }
    return withMaterial
  })
  return { ...part, mesh: { ...part.mesh, faces } }
}

interface FixtureOptions {
  withLink?: boolean
  socketRoleCopy?: string
  keepCopySocket?: boolean
}

function fixtureDocument(options: FixtureOptions = {}): ProjectDocument {
  const withLink = options.withLink !== false
  const widgetSrc = createGroup({ id: 'widget-src', name: 'Widget' })
  const socketSrc = createGroup({
    id: 'socket-src',
    name: 'Mount',
    parentGroupId: 'widget-src',
    extras: { socket: { version: 1, name: 'Mount', role: 'mount', spanM: 1 } },
  })
  const widgetCopy = createGroup({ id: 'widget-copy', name: 'Widget' })
  const socketCopy = createGroup({
    id: 'socket-copy',
    name: 'Mount',
    parentGroupId: 'widget-copy',
    extras: {
      socket: { version: 1, name: 'Mount', role: options.socketRoleCopy ?? 'mount', spanM: 1 },
    },
  })
  const key = (frame: number) => ({ frame, position: { x: 0, y: 0, z: 0 }, rotation: { ...IDENTITY } })
  return createProject({
    id: 'project-prefab',
    name: 'Prefab fixture',
    groups: [widgetSrc, socketSrc, widgetCopy, socketCopy],
    parts: [
      boxWith('hull-src', 'Hull', 'widget-src', 'mat-hull', { mapped: true }),
      boxWith('mount-src', 'MountPlate', 'socket-src', 'mat-trim'),
      boxWith('hull-copy', 'Hull', 'widget-copy', 'mat-hull', { mapped: true }),
      boxWith('mount-copy', 'MountPlate', 'socket-copy', 'mat-trim'),
      boxWith('loose', 'Loose', null, 'mat-trim'),
    ],
    materials: [
      { id: 'mat-hull', name: 'HullPaint', color: [200, 120, 60, 255] },
      { id: 'mat-trim', name: 'TrimPaint', color: [40, 40, 48, 255] },
    ],
    textures: [{ id: TEX, ownerPartId: 'hull-src', width: 16, height: 16, pixels: new Uint8Array(16 * 16 * 4) }],
    cameras: [
      { id: 'cam-wide', name: 'Wide', position: { x: 0, y: 1, z: 8 }, target: { x: 0, y: 0.5, z: 0 } },
      { id: 'cam-close', name: 'Close', position: { x: 0, y: 1, z: 3 }, target: { x: 0, y: 0.5, z: 0 } },
    ],
    clips: [
      {
        id: 'clip-drive',
        name: 'Drive',
        endFrame: 96,
        loop: false,
        tracks: [
          { nodeId: 'widget-src', keys: [key(0), key(96)] },
          { nodeId: 'widget-copy', keys: [key(0), key(96)] },
        ],
        cameraCuts: [
          { frame: 0, cameraId: 'cam-wide' },
          { frame: 48, cameraId: 'cam-close' },
        ],
      },
    ],
    ...(withLink
      ? {
          instanceLinks: [
            {
              sourceGroupId: 'widget-src',
              copyRootId: 'widget-copy',
              signature: 'sig-widget-1',
              nodeIds: {
                'widget-src': 'widget-copy',
                'socket-src': 'socket-copy',
                'hull-src': 'hull-copy',
                'mount-src': 'mount-copy',
              },
              faceIds: {},
            },
          ],
        }
      : {}),
  })
}

function lodDocument(source: ProjectDocument): ProjectDocument {
  const clone = structuredClone(source)
  for (const part of clone.parts) {
    if (part.id === 'hull-src' || part.id === 'hull-copy') {
      const mapped = part.mesh.faces.find((f) => f.textureId === TEX)
      const solid = part.mesh.faces.find((f) => f.textureId !== TEX)
      part.mesh.faces = [mapped!, solid!]
    }
  }
  return clone
}

const widgetFamilies = [{ familyId: 'widget', sourceRootId: 'widget-src' }]

function byInstance(plan: PrefabFamilyDeliveryPlan, rootId: string) {
  const instance = plan.instances.find((i) => i.instanceId === rootId)
  if (instance === undefined) throw new Error(`missing instance ${rootId}`)
  return instance
}

describe('prefab family delivery (D4)', () => {
  it('two instances share one asset, keep clip + socket identity, and never mutate the source', () => {
    const document = fixtureDocument()
    const before = canonicalCinematicJson(document)
    const plan = planPrefabFamilyDelivery({ document, families: widgetFamilies })

    expect(plan.schemaVersion).toBe(1)
    expect(plan.deliverySchemaVersion).toBe(1)
    expect(plan.kind).toBe('prefab-family-delivery-plan')
    expect(plan.ok).toBe(true)
    expect(plan.readyToWrite).toBe(true)
    expect(plan.header.engineBinaryGuessed).toBe(false)
    expect(plan.evidence.playbackVerified).toBe(false)
    expect(plan.header.source.fingerprint).toBe(cinematicSourceFingerprint(document))
    expect(prefabFamilySourceFingerprint(document)).toBe(plan.header.source.fingerprint)
    expect(canonicalCinematicJson(document)).toBe(before)

    expect(plan.families).toHaveLength(1)
    const family = plan.families[0]
    expect(family.familyId).toBe('widget')
    expect(family.assetId).toBe(prefabFamilyAssetId('widget'))
    expect(family.assetId).toBe('prefab:widget')
    // Shared asset stored once: 2 box parts x 12 triangles.
    expect(family.sharedAsset.estimatedTriangles).toBe(24)
    expect(family.sharedAsset.measuredTriangles).toBeNull()
    expect(family.sharedAsset.materialIds).toEqual(['mat-hull', 'mat-trim'])
    expect(family.sharedAsset.textureIds).toEqual([TEX])
    expect(family.sharedAsset.textureMemoryEstimatedBytes).toBe(16 * 16 * 4)
    expect(family.sharedAsset.sockets).toEqual([
      { groupId: 'socket-src', name: 'Mount', role: 'mount', spanM: 1 },
    ])
    expect(family.sharedAsset.clips).toEqual([
      { clipId: 'clip-drive', trackNodeIds: ['widget-src'] },
    ])

    expect(plan.instances.map((i) => i.instanceId)).toEqual(['widget-copy', 'widget-src'])
    for (const instance of plan.instances) {
      expect(instance.assetId).toBe('prefab:widget')
      expect(instance.lodId).toBe('lod0')
      expect(instance.effectiveCounts.estimatedTriangles).toBe(24)
      expect(instance.effectiveCounts.measuredTriangles).toBeNull()
      expect(instance.socketBindings).toEqual([
        expect.objectContaining({
          sourceGroupId: 'socket-src',
          name: 'Mount',
          role: 'mount',
          spanM: 1,
          preserved: true,
        }),
      ])
    }
    const copy = byInstance(plan, 'widget-copy')
    expect(copy.socketBindings[0].instanceGroupId).toBe('socket-copy')
    expect(copy.nodeMap).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceNodeId: 'socket-src', instanceNodeId: 'socket-copy' }),
      expect.objectContaining({ sourceNodeId: 'hull-src', instanceNodeId: 'hull-copy' }),
      expect.objectContaining({ sourceNodeId: 'widget-src', instanceNodeId: 'widget-copy' }),
    ]))
    // Same stable clip id resolves on both instances.
    expect(byInstance(plan, 'widget-src').clipBindings).toEqual([
      { clipId: 'clip-drive', instanceNodeId: 'widget-src', sourceNodeId: 'widget-src' },
    ])
    expect(copy.clipBindings).toEqual([
      { clipId: 'clip-drive', instanceNodeId: 'widget-copy', sourceNodeId: 'widget-src' },
    ])

    // Shared materials/textures deduplicated across instances.
    const hull = plan.sharedMaterials.find((m) => m.materialId === 'mat-hull')
    expect(hull).toMatchObject({ name: 'HullPaint', familyIds: ['widget'] })
    expect(hull?.instanceIds).toEqual(['widget-copy', 'widget-src'])
    expect(plan.sharedTextures).toEqual([
      expect.objectContaining({ textureId: TEX, estimatedMemoryBytes: 1024, measuredMemoryBytes: null }),
    ])

    // Default single shot: per-instance triangles double, shared asset/texture counted once.
    expect(plan.shots).toHaveLength(1)
    expect(plan.shots[0].shotId).toBe('shot-all')
    expect(plan.shots[0].counts.estimated.trianglesByInstance).toBe(48)
    expect(plan.shots[0].counts.estimated.trianglesUniqueAssets).toBe(24)
    expect(plan.shots[0].counts.estimated.textureMemoryBytes).toBe(1024)
    expect(plan.shots[0].counts.measured.trianglesByInstance).toBeNull()
    expect(family.savings.sharingSavingsEstimatedTriangles).toBe(24)
    expect(family.savings.textureSharingSavingsEstimatedBytes).toBe(1024)

    // Portable manifests only — no guessed engine binaries.
    expect(plan.artifacts.map((a) => a.destination)).toEqual([
      'prefabs/prefab-families.json',
      'prefabs/widget.json',
    ])
    for (const artifact of plan.artifacts) {
      expect(artifact.destination.endsWith('.json')).toBe(true)
      expect(artifact.destination).not.toMatch(/\.(prefab|tscn|uasset|unity)$/)
    }
    expect(plan.integrity).toMatchObject({ writesAttempted: false, sourcesMutated: false, previousOutputsIntact: true, previousOutputIds: [] })
  })

  it('repeated plans agree exactly (editor/MCP parity) and fingerprints recompute', () => {
    const document = fixtureDocument()
    const first = planPrefabFamilyDelivery({ document, families: widgetFamilies })
    const second = planPrefabFamilyDelivery({ document: structuredClone(document), families: widgetFamilies })
    expect(second).toEqual(first)
    expect(prefabFamilyPlanFingerprint(second)).toBe(first.evidence.planFingerprint)
    expect(first.evidence.planFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.parse(JSON.stringify(first))).toEqual(JSON.parse(JSON.stringify(second)))
  })

  it('name-path instance matching works without an instance link', () => {
    const document = fixtureDocument({ withLink: false })
    const plan = planPrefabFamilyDelivery({
      document,
      families: [{ familyId: 'widget', sourceRootId: 'widget-src', instanceRootIds: ['widget-copy'] }],
    })
    expect(plan.ok).toBe(true)
    expect(plan.instances.map((i) => i.instanceId)).toEqual(['widget-copy', 'widget-src'])
    expect(byInstance(plan, 'widget-copy').nodeMap).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceNodeId: 'hull-src', instanceNodeId: 'hull-copy' }),
    ]))
  })

  it('LOD swap changes only effective counts; clip/socket/node identity is unchanged', () => {
    const document = fixtureDocument()
    const lodDoc = lodDocument(document)
    // lod1: hull faces 12 -> 4 triangles per hull part, mount unchanged: 4 + 12 = 16.
    const lodVariants = [
      { familyId: 'widget', lodId: 'lod1', level: 1, document: lodDoc, measuredTriangles: 15, measuredPrimitives: 2 },
    ]
    const base = planPrefabFamilyDelivery({ document, families: widgetFamilies, lodVariants })
    const swapped = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      lodVariants,
      lodSelections: [{ instanceRootId: 'widget-copy', lodId: 'lod1' }],
    })
    expect(base.ok).toBe(true)
    expect(swapped.ok).toBe(true)

    const variant = swapped.families[0].lodVariants.find((v) => v.lodId === 'lod1')
    expect(variant).toBeDefined()
    expect(variant!.variantId).toBe('widget:lod1')
    expect(variant!.qualified).toBe(true)
    expect(variant!.verification).toMatchObject({ ok: true, clipIdentityOk: true, socketIdentityOk: true })
    // Estimated (from the variant document) and measured (decoded, caller-supplied) stay separate.
    expect(variant!.counts).toEqual({
      estimatedTriangles: 16,
      measuredTriangles: 15,
      estimatedPrimitives: expect.any(Number),
      measuredPrimitives: 2,
    })

    const copyBase = byInstance(base, 'widget-copy')
    const copySwapped = byInstance(swapped, 'widget-copy')
    expect(copyBase.lodId).toBe('lod0')
    expect(copySwapped.lodId).toBe('lod1')
    expect(copySwapped.lodVariantId).toBe('widget:lod1')
    expect(copySwapped.effectiveCounts.estimatedTriangles).toBe(16)
    expect(copySwapped.effectiveCounts.measuredTriangles).toBe(15)
    expect(byInstance(swapped, 'widget-src').effectiveCounts.estimatedTriangles).toBe(24)

    // Targets survive the swap byte-for-byte at the binding level.
    expect(copySwapped.nodeMap).toEqual(copyBase.nodeMap)
    expect(copySwapped.clipBindings).toEqual(copyBase.clipBindings)
    expect(copySwapped.socketBindings).toEqual(copyBase.socketBindings)
    expect(copySwapped.assetId).toBe(copyBase.assetId)
    expect(copySwapped.materialIds).toEqual(copyBase.materialIds)

    // Per-shot estimated total drops accordingly; savings record the swap.
    expect(swapped.shots[0].counts.estimated.trianglesByInstance).toBe(24 + 16)
    expect(swapped.shots[0].counts.measured.trianglesByInstance).toBeNull()
    expect(swapped.families[0].savings.lodSavingsEstimatedTriangles).toBe(8)
  })

  it('a LOD variant that drops a target node blocks before writes', () => {
    const document = fixtureDocument()
    const broken = lodDocument(document)
    broken.parts = broken.parts.filter((p) => p.id !== 'hull-copy')
    const plan = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      lodVariants: [{ familyId: 'widget', lodId: 'lod1', level: 1, document: broken }],
    })
    expect(plan.ok).toBe(false)
    expect(plan.readyToWrite).toBe(false)
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'lod-breaks-targets', severity: 'error', lodId: 'lod1' }),
    ]))
    expect(() => assertPrefabFamilyDeliveryReady(plan)).toThrow(PrefabFamilyDeliveryBlockedError)
  })

  it('per-shot budgets from camera cuts: estimated and measured reported separately, worst case recorded', () => {
    const document = fixtureDocument()
    const plan = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      deriveShotsFromClipId: 'clip-drive',
      lodVariants: [
        { familyId: 'widget', lodId: 'lod0', level: 0, measuredTriangles: 20, measuredPrimitives: 5 },
      ],
      measuredTextureMemoryBytes: { [TEX]: 900 },
      measuredDrawCallsPerShot: { 'clip-drive:cut:0': 7, 'clip-drive:cut:48': 9 },
      budgets: {
        maxEstimatedTrianglesPerShot: 48,
        maxMeasuredTrianglesPerShot: 40,
        maxEstimatedExportedPrimitivesPerShot: 10,
        maxMeasuredExportedPrimitivesPerShot: 5,
        maxEstimatedDrawCallsPerShot: 20,
        maxMeasuredDrawCallsPerShot: 10,
        maxTextureMemoryBytesPerShot: 1024,
        maxMeasuredTextureMemoryBytesPerShot: 900,
      },
    })
    expect(plan.ok).toBe(true)
    expect(plan.shots.map((s) => s.shotId)).toEqual(['clip-drive:cut:0', 'clip-drive:cut:48'])
    expect(plan.shots[0]).toMatchObject({ cameraId: 'cam-wide', startFrame: 0, endFrameExclusive: 48 })
    expect(plan.shots[1]).toMatchObject({ cameraId: 'cam-close', startFrame: 48, endFrameExclusive: 96 })
    for (const shot of plan.shots) {
      // Estimated (document faces) vs measured (caller decoded counts) never conflated.
      expect(shot.counts.estimated.trianglesByInstance).toBe(48)
      expect(shot.counts.measured.trianglesByInstance).toBe(40)
      expect(shot.counts.estimated.trianglesUniqueAssets).toBe(24)
      expect(shot.counts.measured.trianglesUniqueAssets).toBe(20)
      expect(shot.counts.measured.primitivesExportedUniqueAssets).toBe(5)
      // Estimated exported primitives = distinct appearance buckets (mapped hull, solid hull, trim).
      expect(shot.counts.estimated.primitivesExportedUniqueAssets).toBe(3)
      expect(shot.counts.estimated.drawCalls).toBe(6)
      expect(shot.counts.estimated.textureMemoryBytes).toBe(1024)
      expect(shot.counts.measured.textureMemoryBytes).toBe(900)
      expect(shot.budgetResults.every((r) => r.status === 'pass')).toBe(true)
    }
    expect(plan.shots[0].counts.measured.drawCalls).toBe(7)
    expect(plan.shots[1].counts.measured.drawCalls).toBe(9)
    expect(plan.worstCase.estimatedTrianglesByInstance).toEqual({ value: 48, shotId: 'clip-drive:cut:0' })
    expect(plan.worstCase.measuredTrianglesByInstance).toEqual({ value: 40, shotId: 'clip-drive:cut:0' })
    expect(plan.worstCase.estimatedTextureMemoryBytes).toEqual({ value: 1024, shotId: 'clip-drive:cut:0' })
    expect(plan.worstCase.measuredTextureMemoryBytes).toEqual({ value: 900, shotId: 'clip-drive:cut:0' })
    // Source-level measured counts surface on the shared asset, separately from estimates.
    expect(plan.families[0].sharedAsset.measuredTriangles).toBe(20)
    expect(plan.families[0].sharedAsset.measuredPrimitives).toBe(5)
    expect(plan.families[0].sharedAsset.texturesMeasuredBytes).toBe(900)
  })

  it('explicit shots with instance subsets budget independently', () => {
    const document = fixtureDocument()
    const plan = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      shots: [
        { shotId: 'wide', instanceRootIds: ['widget-src'] },
        { shotId: 'close', instanceRootIds: ['widget-copy'] },
      ],
      budgets: { maxEstimatedTrianglesPerShot: 24 },
    })
    expect(plan.ok).toBe(true)
    expect(plan.shots.map((s) => [s.shotId, s.counts.estimated.trianglesByInstance])).toEqual([
      ['close', 24],
      ['wide', 24],
    ])
    expect(plan.worstCase.estimatedTrianglesByInstance?.value).toBe(24)
  })

  it('budget failure blocks the plan and leaves source + previous outputs intact', () => {
    const document = fixtureDocument()
    const before = canonicalCinematicJson(document)
    const previousOutputIds = ['prefabs/widget.json@v1', 'prefabs/prefab-families.json@v1']
    const plan = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      budgets: { maxEstimatedTrianglesPerShot: 10 },
      previousOutputIds,
    })
    expect(plan.ok).toBe(false)
    expect(plan.readyToWrite).toBe(false)
    expect(plan.status).toBe('blocked')
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'budget-exceeded', severity: 'error', shotId: 'shot-all' }),
    ]))
    expect(plan.shots[0].budgetResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: 'triangles-by-instance', basis: 'estimated', value: 48, limit: 10, status: 'fail' }),
    ]))
    expect(plan.integrity.previousOutputIds).toEqual([...previousOutputIds].sort())
    expect(plan.integrity.previousOutputsIntact).toBe(true)
    expect(plan.integrity.writesAttempted).toBe(false)
    expect(canonicalCinematicJson(document)).toBe(before)
    // The write gate refuses before any writer could run.
    let written = false
    expect(() => {
      assertPrefabFamilyDeliveryReady(plan)
      written = true
    }).toThrow(PrefabFamilyDeliveryBlockedError)
    expect(written).toBe(false)
  })

  it('a measured budget with no measurement blocks instead of falling back to estimates', () => {
    const plan = planPrefabFamilyDelivery({
      document: fixtureDocument(),
      families: widgetFamilies,
      budgets: { maxMeasuredTrianglesPerShot: 1000 },
    })
    expect(plan.ok).toBe(false)
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'budget-unmeasured', severity: 'error' }),
    ]))
    expect(plan.shots[0].budgetResults[0]).toMatchObject({ basis: 'measured', value: null, status: 'unmeasured' })
  })

  it('cancellation (signal and mid-plan probe) leaves sources and previous outputs intact', () => {
    const document = fixtureDocument()
    const before = canonicalCinematicJson(document)
    const previousOutputIds = ['prefabs/widget.json@v1']

    const signalled = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      previousOutputIds,
      signal: { aborted: true },
    })
    expect(signalled.status).toBe('cancelled')
    expect(signalled.ok).toBe(false)
    expect(signalled.readyToWrite).toBe(false)
    expect(signalled.integrity.previousOutputIds).toEqual(previousOutputIds)
    expect(() => assertPrefabFamilyDeliveryReady(signalled)).toThrow(/cancelled/i)

    let calls = 0
    const midPlan = planPrefabFamilyDelivery({
      document,
      families: [
        { familyId: 'widget', sourceRootId: 'widget-src' },
        { familyId: 'zz-loose', sourceRootId: 'loose' },
      ],
      previousOutputIds,
      shouldCancel: () => {
        calls += 1
        return calls >= 3
      },
    })
    expect(midPlan.status).toBe('cancelled')
    expect(midPlan.ok).toBe(false)
    expect(midPlan.families.map((f) => f.familyId)).toEqual(['widget'])
    expect(midPlan.integrity.previousOutputsIntact).toBe(true)
    expect(canonicalCinematicJson(document)).toBe(before)
  })

  it('protected exclusions are reported: socket boundary, instance-linked, keyed ancestor, caller protection', () => {
    const document = fixtureDocument()
    const plan = planPrefabFamilyDelivery({ document, families: widgetFamilies })
    const reasonFor = (partId: string, instanceRootId: string) =>
      plan.exclusions.find((e) => e.partId === partId && e.instanceRootId === instanceRootId)?.reason
    expect(reasonFor('mount-src', 'widget-src')).toBe('socket-boundary')
    expect(reasonFor('mount-copy', 'widget-copy')).toBe('socket-boundary')
    expect(reasonFor('hull-copy', 'widget-copy')).toBe('instance-linked')
    expect(reasonFor('hull-src', 'widget-src')).toBe('instance-linked')
    expect(plan.exclusions.every((e) => e.disposition === 'preserved')).toBe(true)
    expect(plan.ok).toBe(true)
    expect(plan.status).toBe('ready-with-losses')

    const protectedPlan = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      protectedPartIds: ['mount-src'],
    })
    expect(
      protectedPlan.exclusions.find((e) => e.partId === 'mount-src' && e.instanceRootId === 'widget-src')?.reason,
    ).toBe('caller-protected-part')
  })

  it('validation failures block: unknown root, unsafe id, duplicate instance, stale pin, socket mismatch, unknown LOD', () => {
    const document = fixtureDocument()
    const unknown = planPrefabFamilyDelivery({
      document,
      families: [{ familyId: 'widget', sourceRootId: 'no-such-root' }],
    })
    expect(unknown.ok).toBe(false)
    expect(unknown.issues.map((i) => i.code)).toContain('unknown-source-root')

    const unsafe = planPrefabFamilyDelivery({
      document,
      families: [{ familyId: '../evil', sourceRootId: 'widget-src' }],
    })
    expect(unsafe.ok).toBe(false)
    expect(unsafe.issues.map((i) => i.code)).toContain('unsafe-family-id')

    const dupInstance = planPrefabFamilyDelivery({
      document,
      families: [
        { familyId: 'widget', sourceRootId: 'widget-src' },
        { familyId: 'widget-again', sourceRootId: 'widget-copy' },
      ],
    })
    expect(dupInstance.ok).toBe(false)
    expect(dupInstance.issues.map((i) => i.code)).toContain('duplicate-instance-root')

    const stale = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      sourceFingerprint: '0'.repeat(64),
    })
    expect(stale.ok).toBe(false)
    expect(stale.issues.map((i) => i.code)).toContain('source-fingerprint-mismatch')

    const pinned = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      sourceFingerprint: cinematicSourceFingerprint(document),
    })
    expect(pinned.header.source.fingerprintMatches).toBe(true)
    expect(pinned.ok).toBe(true)

    const socketMismatch = planPrefabFamilyDelivery({
      document: fixtureDocument({ socketRoleCopy: 'hitch' }),
      families: widgetFamilies,
    })
    expect(socketMismatch.ok).toBe(false)
    expect(socketMismatch.issues.map((i) => i.code)).toContain('socket-identity-mismatch')

    const unknownLod = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      lodSelections: [{ instanceRootId: 'widget-copy', lodId: 'lod99' }],
    })
    expect(unknownLod.ok).toBe(false)
    expect(unknownLod.issues.map((i) => i.code)).toContain('unknown-lod-selection')

    const noFamilies = planPrefabFamilyDelivery({ document, families: [] })
    expect(noFamilies.ok).toBe(false)
    expect(noFamilies.issues.map((i) => i.code)).toContain('no-families')
  })

  it('reviewer repair: LOD variants breaking copy socket, copy material, or camera binding block and are unqualified', () => {
    const document = fixtureDocument()

    // Copy-socket role change inside the variant document only.
    const socketBroken = lodDocument(document)
    const copySocket = socketBroken.groups.find((g) => g.id === 'socket-copy')!
    copySocket.extras = { socket: { version: 1, name: 'Mount', role: 'hitch', spanM: 1 } }
    const socketPlan = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      lodVariants: [{ familyId: 'widget', lodId: 'lod1', level: 1, document: socketBroken }],
    })
    expect(socketPlan.ok).toBe(false)
    expect(socketPlan.readyToWrite).toBe(false)
    expect(socketPlan.issues.map((i) => i.code)).toContain('lod-breaks-targets')
    const socketVariant = socketPlan.families[0].lodVariants.find((v) => v.lodId === 'lod1')!
    expect(socketVariant.verification?.socketIdentityOk).toBe(false)
    expect(socketVariant.qualified).toBe(false)

    // Copy-material change inside the variant document only.
    const materialBroken = lodDocument(document)
    const hullCopy = materialBroken.parts.find((p) => p.id === 'hull-copy')!
    hullCopy.mesh.faces = hullCopy.mesh.faces.map((f) => ({ ...f, materialId: 'mat-trim' }) as Face)
    const materialPlan = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      lodVariants: [{ familyId: 'widget', lodId: 'lod1', level: 1, document: materialBroken }],
    })
    expect(materialPlan.ok).toBe(false)
    expect(materialPlan.readyToWrite).toBe(false)
    expect(materialPlan.issues.map((i) => i.code)).toContain('lod-breaks-targets')
    const materialVariant = materialPlan.families[0].lodVariants.find((v) => v.lodId === 'lod1')!
    expect(materialVariant.verification?.materialIdentityOk).toBe(false)
    expect(materialVariant.qualified).toBe(false)

    // Camera rebind to a different (existing) node inside the variant document.
    const bound = fixtureDocument()
    bound.cameras![0]!.binding = {
      attachment: { nodeId: 'hull-src', offset: { x: 0, y: 0, z: 0 }, space: 'local' },
      aim: { nodeId: 'widget-src', offset: { x: 0, y: 0, z: 0 }, space: 'world' },
    }
    const rebound = lodDocument(bound)
    rebound.cameras![0]!.binding = {
      attachment: { nodeId: 'hull-copy', offset: { x: 0, y: 0, z: 0 }, space: 'local' },
      aim: { nodeId: 'widget-src', offset: { x: 0, y: 0, z: 0 }, space: 'world' },
    }
    const cameraPlan = planPrefabFamilyDelivery({
      document: bound,
      families: widgetFamilies,
      lodVariants: [{ familyId: 'widget', lodId: 'lod1', level: 1, document: rebound }],
    })
    expect(cameraPlan.ok).toBe(false)
    expect(cameraPlan.readyToWrite).toBe(false)
    expect(cameraPlan.issues.map((i) => i.code)).toContain('lod-breaks-targets')
    const cameraVariant = cameraPlan.families[0].lodVariants.find((v) => v.lodId === 'lod1')!
    expect(cameraVariant.verification?.targetBindingOk).toBe(false)
    expect(cameraVariant.qualified).toBe(false)
  })

  it('reviewer repair: an extra unmapped node in an instance subtree blocks instead of silently ready', () => {
    const document = fixtureDocument()
    document.parts.push(boxWith('extra-copy', 'Extra', 'widget-copy', 'mat-trim'))
    const plan = planPrefabFamilyDelivery({ document, families: widgetFamilies })
    expect(plan.ok).toBe(false)
    expect(plan.readyToWrite).toBe(false)
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'instance-node-unmapped', severity: 'error', instanceRootId: 'widget-copy' }),
    ]))
    expect(plan.issues.find((i) => i.code === 'instance-node-unmapped')?.message).toContain('extra-copy')
    // The blocked plan must not present honest-looking shared counts over the extra geometry.
    expect(() => assertPrefabFamilyDeliveryReady(plan)).toThrow(PrefabFamilyDeliveryBlockedError)
  })

  it('reviewer repair: reserved familyId prefab-families collides with the index destination and blocks', () => {
    const plan = planPrefabFamilyDelivery({
      document: fixtureDocument(),
      families: [{ familyId: 'prefab-families', sourceRootId: 'widget-src' }],
    })
    expect(plan.ok).toBe(false)
    expect(plan.readyToWrite).toBe(false)
    expect(plan.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'duplicate-destination', severity: 'error', familyId: 'prefab-families' }),
    ]))
    const destinations = plan.artifacts.map((a) => a.destination)
    expect(new Set(destinations).size).toBe(destinations.length)
  })

  it('reviewer repair: explicit shot clip/camera references must resolve in the pinned document', () => {
    const document = fixtureDocument()
    const badClip = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      shots: [{ shotId: 's-clip', clipId: 'no-such-clip' }],
    })
    expect(badClip.ok).toBe(false)
    expect(badClip.readyToWrite).toBe(false)
    expect(badClip.issues.map((i) => i.code)).toContain('unknown-shot-clip')

    const badCamera = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      shots: [{ shotId: 's-cam', cameraId: 'no-such-camera' }],
    })
    expect(badCamera.ok).toBe(false)
    expect(badCamera.readyToWrite).toBe(false)
    expect(badCamera.issues.map((i) => i.code)).toContain('unknown-shot-camera')

    const goodRefs = planPrefabFamilyDelivery({
      document,
      families: widgetFamilies,
      shots: [{ shotId: 's-ok', clipId: 'clip-drive', cameraId: 'cam-wide', startFrame: 0, endFrameExclusive: 48 }],
    })
    expect(goodRefs.ok).toBe(true)
    expect(goodRefs.shots[0]).toMatchObject({ clipId: 'clip-drive', cameraId: 'cam-wide' })
  })
})
