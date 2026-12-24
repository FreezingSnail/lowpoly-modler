import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  validateProjectDocument,
  type PointLightRecord,
  type ProjectDocument,
  type ProjectPresentation,
  type Quaternion,
  type ValidationIssue,
  type Vec3,
} from './document'
import {
  PROJECT_FORMAT_VERSION,
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
} from '../storage/projectManifest'
import {
  MAX_LOCAL_LIGHT_SLOTS,
  MAX_TYPED_LIGHTS,
  TypedLightValidationError,
  activeLocalTypedLightCount,
  cloneTypedLight,
  cloneTypedLightInDocument,
  cloneTypedLights,
  convertLegacyPointLightToTyped,
  documentTypedLights,
  nextTypedLightId,
  pruneTypedLightsForDeletedNodes,
  remapTypedLight,
  setTypedLights,
  totalActiveLocalLightCount,
  typedLightsEqual,
  validateTypedLightRecords,
  withTypedLightAdded,
  withTypedLightRemoved,
  withTypedLightUpdated,
  type DirectionalTypedLight,
  type PointTypedLight,
  type RectangularTypedLight,
  type SpotTypedLight,
  type TypedLightRecord,
} from './typedLights'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

const pointLight = (overrides: Partial<PointTypedLight> = {}): PointTypedLight => ({
  id: 'lamp-point',
  kind: 'point',
  parentNodeId: null,
  position: { x: 1, y: 2, z: 3 },
  rotation: { ...IDENTITY },
  enabled: true,
  intensity: 2,
  color: [255, 180, 90],
  range: 6,
  ...overrides,
})

const spotLight = (overrides: Partial<SpotTypedLight> = {}): SpotTypedLight => ({
  id: 'lamp-spot',
  kind: 'spot',
  parentNodeId: null,
  position: { x: 0, y: 3, z: 0 },
  rotation: { ...IDENTITY },
  enabled: true,
  intensity: 3,
  color: [255, 220, 160],
  range: 12,
  innerAngleDegrees: 10,
  outerAngleDegrees: 35,
  ...overrides,
})

const directionalLight = (
  overrides: Partial<DirectionalTypedLight> = {},
): DirectionalTypedLight => ({
  id: 'lamp-sun',
  kind: 'directional',
  parentNodeId: null,
  position: { x: 0, y: 0, z: 0 },
  rotation: { ...IDENTITY },
  enabled: true,
  intensity: 1,
  color: [255, 255, 255],
  ...overrides,
})

const rectangularLight = (
  overrides: Partial<RectangularTypedLight> = {},
): RectangularTypedLight => ({
  id: 'lamp-panel',
  kind: 'rectangular',
  parentNodeId: null,
  position: { x: 0, y: 2, z: 0 },
  rotation: { ...IDENTITY },
  enabled: true,
  intensity: 1.5,
  color: [200, 220, 255],
  width: 2,
  height: 1,
  range: 8,
  ...overrides,
})

const grp = () => createGroup({ id: 'grp', name: 'Rig' })
const grpB = () => createGroup({ id: 'grp-b', name: 'Rig B' })
const partA = () =>
  createPart({ id: 'part-a', name: 'Hull', parentGroupId: 'grp' })
const partB = () =>
  createPart({ id: 'part-b', name: 'Pod', parentGroupId: 'grp-b' })

function docWith(
  lights: readonly TypedLightRecord[],
  presentation?: ProjectPresentation,
  extra: { groups?: ReturnType<typeof grp>[]; parts?: ReturnType<typeof partA>[] } = {},
): ProjectDocument {
  return createProject({
    id: 'proj-lights',
    name: 'Lights',
    groups: extra.groups ?? [grp()],
    parts: extra.parts ?? [partA()],
    ...(presentation === undefined ? {} : { presentation }),
    lights: [...lights],
  })
}

const messages = (document: ProjectDocument): string[] =>
  validateProjectDocument(document).map(
    (issue) => `${issue.path}: ${issue.message}`,
  )

const legacyPoint = (n: number, over: Partial<PointLightRecord> = {}): PointLightRecord => ({
  id: `point-${n}`,
  color: [10 + n, 20 + n, 30 + n],
  position: { x: n, y: n + 1, z: n + 2 },
  intensity: 2.5,
  range: 4,
  ...over,
})

const legacyPoints = (count: number): PointLightRecord[] =>
  Array.from({ length: count }, (_, index) => legacyPoint(index + 1))

const snapshot = (document: ProjectDocument): string =>
  JSON.stringify(document)

describe('typed light records: valid documents', () => {
  it('accepts one record of each kind parented to nodes with aim and shadow', () => {
    const document = docWith(
      [
        pointLight({ parentNodeId: 'grp' }),
        spotLight({
          parentNodeId: 'part-a',
          aimTargetNodeId: 'part-a',
          aimOffset: { x: 0, y: 0.5, z: 0 },
          shadowEnabled: true,
          shadowWeight: 0.75,
          name: 'Searchlight',
        }),
        directionalLight({ enabled: false }),
        rectangularLight({ parentNodeId: 'grp' }),
      ],
      { pointLights: legacyPoints(2) },
    )

    // Spot aims at its own parent part would be a cycle, so re-aim via grp.
    document.lights![1].aimTargetNodeId = 'grp'

    expect(validateProjectDocument(document)).toEqual([])
    expect(documentTypedLights(document)).toHaveLength(4)
    expect(activeLocalTypedLightCount(document.lights!)).toBe(3)
    expect(totalActiveLocalLightCount(document)).toBe(5)
  })

  it('accepts equal spot angles (hard step) and zero intensity', () => {
    const document = docWith([
      spotLight({ innerAngleDegrees: 20, outerAngleDegrees: 20, intensity: 0 }),
    ])
    expect(messages(document)).toEqual([])
  })

  it('omits lights on legacy documents and validates clean', () => {
    const document = createProject({
      presentation: { pointLights: legacyPoints(3) },
    })
    expect(document.lights).toBeUndefined()
    expect(validateProjectDocument(document)).toEqual([])
  })
})

describe('typed light records: per-type validation', () => {
  const invalidCases: Array<{
    name: string
    light: TypedLightRecord
    pathFragment: string
  }> = [
    { name: 'point range zero', light: pointLight({ range: 0 }), pathFragment: 'lights[0].range' },
    { name: 'point range negative', light: pointLight({ range: -1 }), pathFragment: 'lights[0].range' },
    { name: 'point range NaN', light: pointLight({ range: Number.NaN }), pathFragment: 'lights[0].range' },
    { name: 'point range infinite', light: pointLight({ range: Number.POSITIVE_INFINITY }), pathFragment: 'lights[0].range' },
    { name: 'negative intensity', light: pointLight({ intensity: -0.5 }), pathFragment: 'lights[0].intensity' },
    { name: 'NaN intensity', light: pointLight({ intensity: Number.NaN }), pathFragment: 'lights[0].intensity' },
    { name: 'nonfinite position', light: pointLight({ position: { x: Number.POSITIVE_INFINITY, y: 0, z: 0 } }), pathFragment: 'lights[0].position.x' },
    { name: 'zero quaternion', light: pointLight({ rotation: { x: 0, y: 0, z: 0, w: 0 } }), pathFragment: 'lights[0].rotation' },
    { name: 'non-unit quaternion', light: pointLight({ rotation: { x: 0, y: 0, z: 0, w: 2 } }), pathFragment: 'lights[0].rotation' },
    { name: 'color byte too large', light: pointLight({ color: [256, 0, 0] }), pathFragment: 'lights[0].color' },
    { name: 'color fractional', light: pointLight({ color: [1.5, 0, 0] }), pathFragment: 'lights[0].color' },
    { name: 'color wrong length', light: pointLight({ color: [0, 0] as unknown as [number, number, number] }), pathFragment: 'lights[0].color' },
    { name: 'spot inner above outer', light: spotLight({ innerAngleDegrees: 30, outerAngleDegrees: 20 }), pathFragment: 'lights[0].innerAngleDegrees' },
    { name: 'spot outer at 90', light: spotLight({ innerAngleDegrees: 10, outerAngleDegrees: 90 }), pathFragment: 'lights[0].outerAngleDegrees' },
    { name: 'spot outer above 90', light: spotLight({ innerAngleDegrees: 10, outerAngleDegrees: 120 }), pathFragment: 'lights[0].outerAngleDegrees' },
    { name: 'spot inner negative', light: spotLight({ innerAngleDegrees: -5 }), pathFragment: 'lights[0].innerAngleDegrees' },
    { name: 'rectangular width zero', light: rectangularLight({ width: 0 }), pathFragment: 'lights[0].width' },
    { name: 'rectangular height negative', light: rectangularLight({ height: -2 }), pathFragment: 'lights[0].height' },
    { name: 'rectangular range zero', light: rectangularLight({ range: 0 }), pathFragment: 'lights[0].range' },
    { name: 'shadow weight above 1', light: spotLight({ shadowEnabled: true, shadowWeight: 2 }), pathFragment: 'lights[0].shadowWeight' },
    { name: 'blank name', light: pointLight({ name: '   ' }), pathFragment: 'lights[0].name' },
    { name: 'overlong name', light: pointLight({ name: 'x'.repeat(121) }), pathFragment: 'lights[0].name' },
  ]

  for (const testCase of invalidCases) {
    it(`rejects ${testCase.name}`, () => {
      const issues = messages(docWith([testCase.light])).join('\n')
      expect(issues).toContain(testCase.pathFragment)
    })
  }

  it('rejects mismatched and unknown per-kind fields', () => {
    const withRange = {
      ...directionalLight(),
      range: 5,
    } as unknown as TypedLightRecord
    const withWidth = {
      ...pointLight(),
      width: 2,
    } as unknown as TypedLightRecord
    const laser = {
      ...pointLight({ id: 'lamp-laser' }),
      kind: 'laser',
    } as unknown as TypedLightRecord
    const missingOuter = {
      ...spotLight(),
    } as unknown as Record<string, unknown>
    delete missingOuter.outerAngleDegrees

    const issues = messages(
      docWith([withRange, withWidth, laser, missingOuter as unknown as TypedLightRecord]),
    ).join('\n')

    expect(issues).toContain('lights[0].range')
    expect(issues).toContain('unknown typed light field "range"')
    expect(issues).toContain('lights[1].width')
    expect(issues).toContain('unknown typed light field "width"')
    expect(issues).toContain('lights[2].kind')
    expect(issues).toContain('lights[3].outerAngleDegrees')
  })

  it('rejects non-boolean enabled and shadow flags', () => {
    const badEnabled = {
      ...pointLight(),
      enabled: 'yes',
    } as unknown as TypedLightRecord
    const badShadow = {
      ...spotLight(),
      shadowEnabled: 'yes',
    } as unknown as TypedLightRecord
    const issues = messages(docWith([badEnabled, badShadow])).join('\n')
    expect(issues).toContain('lights[0].enabled')
    expect(issues).toContain('lights[1].shadowEnabled')
  })

  it('rejects a null aim offset vector component and offset without target', () => {
    const orphanOffset = pointLight({ aimOffset: { x: 0, y: 0, z: 0 } })
    const badOffset = spotLight({
      aimTargetNodeId: 'grp',
      aimOffset: { x: Number.NaN, y: 0, z: 0 },
    })
    const issues = messages(docWith([orphanOffset, badOffset])).join('\n')
    expect(issues).toContain('lights[0].aimOffset')
    expect(issues).toContain('aimOffset requires an aim target')
    expect(issues).toContain('lights[1].aimOffset.x')
  })
})

describe('typed light records: ids, links and budget', () => {
  it('rejects duplicate typed light ids', () => {
    const issues = messages(
      docWith([pointLight({ id: 'dup' }), spotLight({ id: 'dup' })]),
    ).join('\n')
    expect(issues).toContain('lights[1].id')
    expect(issues).toContain('duplicate typed light id "dup"')
  })

  it('rejects a typed id colliding with a surviving legacy point id', () => {
    const issues = messages(
      docWith([pointLight({ id: 'point-1' })], {
        pointLights: legacyPoints(1),
      }),
    ).join('\n')
    expect(issues).toContain('collides with a legacy point light id')
  })

  it('rejects dangling parent and aim references', () => {
    const issues = messages(
      docWith([
        pointLight({ parentNodeId: 'missing-parent' }),
        spotLight({ aimTargetNodeId: 'missing-target' }),
      ]),
    ).join('\n')
    expect(issues).toContain('lights[0].parentNodeId')
    expect(issues).toContain('references unknown node "missing-parent"')
    expect(issues).toContain('lights[1].aimTargetNodeId')
    expect(issues).toContain('references unknown node "missing-target"')
  })

  it('rejects aiming a light at its own parent (cyclic target)', () => {
    const issues = messages(
      docWith([
        spotLight({ parentNodeId: 'grp', aimTargetNodeId: 'grp' }),
      ]),
    ).join('\n')
    expect(issues).toContain('aim target must not be the parent node')
  })

  it('rejects a ninth active local light counting legacy points once', () => {
    const issues = messages(
      docWith([pointLight()], { pointLights: legacyPoints(8) }),
    ).join('\n')
    expect(issues).toContain('lights:')
    expect(issues).toContain(
      `expected at most ${MAX_LOCAL_LIGHT_SLOTS} active local lights, received 9`,
    )
  })

  it('rejects nine enabled typed locals with no legacy points', () => {
    const lights = Array.from({ length: 9 }, (_, index) =>
      pointLight({ id: `lamp-${index}` }),
    )
    const issues = messages(docWith(lights)).join('\n')
    expect(issues).toContain('received 9 (legacy 0 + enabled typed local 9)')
  })

  it('allows disabled locals beyond the budget and enabled directionals', () => {
    const document = docWith(
      [
        pointLight({ id: 'off-1', enabled: false }),
        pointLight({ id: 'off-2', enabled: false }),
        directionalLight(),
      ],
      { pointLights: legacyPoints(8) },
    )
    expect(validateProjectDocument(document)).toEqual([])
    expect(totalActiveLocalLightCount(document)).toBe(8)
  })

  it('rejects more stored records than the storage cap', () => {
    const lights = Array.from({ length: MAX_TYPED_LIGHTS + 1 }, (_, index) =>
      pointLight({ id: `lamp-${index}`, enabled: false }),
    )
    const issues: ValidationIssue[] = []
    validateTypedLightRecords(lights, 'lights', issues)
    expect(
      issues.some(
        (issue) =>
          issue.path === 'lights' &&
          issue.message.includes(`at most ${MAX_TYPED_LIGHTS}`),
      ),
    ).toBe(true)
  })
})

describe('typed light transitions reject before mutation', () => {
  it('withTypedLightAdded rejects a duplicate id and leaves the document untouched', () => {
    const document = docWith([pointLight()])
    const before = snapshot(document)

    expect(() =>
      withTypedLightAdded(document, pointLight({ position: { x: 9, y: 9, z: 9 } })),
    ).toThrow(TypedLightValidationError)
    expect(snapshot(document)).toBe(before)
  })

  it('withTypedLightAdded rejects exceeding the active budget before mutation', () => {
    const document = docWith([pointLight()], {
      pointLights: legacyPoints(8),
    })
    // The seed itself is already over budget; adding must still reject
    // without touching the input document object.
    const before = snapshot(document)
    expect(() => withTypedLightAdded(document, directionalLight())).toThrow(
      TypedLightValidationError,
    )
    expect(snapshot(document)).toBe(before)
  })

  it('withTypedLightAdded appends a cloned record to a new document', () => {
    const document = docWith([])
    const light = pointLight()
    const next = withTypedLightAdded(document, light)

    expect(next).not.toBe(document)
    expect(document.lights ?? []).toEqual([])
    expect(next.lights).toEqual([pointLight()])
    light.position.x = 999
    expect(next.lights![0].position.x).toBe(1)
  })

  it('withTypedLightUpdated patches, and rejects invalid patches and id changes', () => {
    const document = docWith([pointLight()])
    const before = snapshot(document)

    const next = withTypedLightUpdated(document, 'lamp-point', {
      intensity: 5,
      shadowEnabled: true,
    } as Partial<TypedLightRecord>)
    expect(next.lights![0].intensity).toBe(5)
    expect(snapshot(document)).toBe(before)

    expect(() =>
      withTypedLightUpdated(document, 'lamp-point', {
        intensity: -1,
      } as Partial<TypedLightRecord>),
    ).toThrow(TypedLightValidationError)
    expect(() =>
      withTypedLightUpdated(document, 'lamp-point', {
        id: 'other',
      } as Partial<TypedLightRecord>),
    ).toThrow(/must not change id/)
    expect(() =>
      withTypedLightUpdated(document, 'missing', {
        intensity: 1,
      } as Partial<TypedLightRecord>),
    ).toThrow(/unknown typed light "missing"/)
    expect(snapshot(document)).toBe(before)
  })

  it('withTypedLightRemoved frees the slot, omits an empty list and rejects unknown ids', () => {
    const document = docWith([pointLight()], {
      pointLights: legacyPoints(7),
    })
    expect(totalActiveLocalLightCount(document)).toBe(8)

    const emptied = withTypedLightRemoved(document, 'lamp-point')
    expect(emptied.lights).toBeUndefined()
    expect(totalActiveLocalLightCount(emptied)).toBe(7)

    // The freed slot accepts a different enabled local immediately.
    const refilled = withTypedLightAdded(emptied, spotLight())
    expect(refilled.lights).toHaveLength(1)
    expect(totalActiveLocalLightCount(refilled)).toBe(8)

    expect(() => withTypedLightRemoved(document, 'missing')).toThrow(
      /unknown typed light "missing"/,
    )
    expect(document.lights).toHaveLength(1)
  })

  it('setTypedLights replaces wholesale and deletes the field when empty', () => {
    const document = docWith([pointLight()])
    const emptied = setTypedLights(document, [])
    expect(emptied.lights).toBeUndefined()
    expect(document.lights).toHaveLength(1)
    expect(() =>
      setTypedLights(document, [pointLight(), pointLight()]),
    ).toThrow(TypedLightValidationError)
  })
})

describe('typed light conversion from legacy points', () => {
  it('frees the legacy slot in the same transaction and preserves settings', () => {
    const document = docWith([], { pointLights: legacyPoints(8) })
    const before = snapshot(document)

    const converted = convertLegacyPointLightToTyped(
      document,
      'point-2',
      'lamp-converted',
    )

    // One new document: slot freed and typed record gained together,
    // budget unchanged, input untouched (one-step undo restores it).
    expect(converted.presentation?.pointLights).toHaveLength(7)
    expect(
      converted.presentation?.pointLights?.some((p) => p.id === 'point-2'),
    ).toBe(false)
    expect(totalActiveLocalLightCount(converted)).toBe(8)
    expect(validateProjectDocument(converted)).toEqual([])
    const typed = converted.lights![0]
    expect(typed.kind).toBe('point')
    expect(typed.parentNodeId).toBeNull()
    expect(typed.rotation).toEqual(IDENTITY)
    expect(typed.enabled).toBe(true)
    if (typed.kind === 'point') {
      expect(typed.range).toBe(4)
    }
    expect(typed.intensity).toBe(2.5)
    expect(typed.color).toEqual([12, 22, 32])
    expect(typed.position).toEqual({ x: 2, y: 3, z: 4 })
    expect(snapshot(document)).toBe(before)

    // Simulated undo: the previous document snapshot is the restored rig.
    expect(document.presentation?.pointLights).toHaveLength(8)
    expect(document.lights ?? []).toEqual([])
  })

  it('converts the last legacy point away, dropping the empty presentation', () => {
    const document = docWith([], { pointLights: legacyPoints(1) })
    const converted = convertLegacyPointLightToTyped(
      document,
      'point-1',
      'lamp-only',
      { parentNodeId: 'grp', position: { x: 0, y: 1, z: 0 } },
    )
    expect(converted.presentation).toBeUndefined()
    expect(converted.lights![0].parentNodeId).toBe('grp')
    expect(converted.lights![0].position).toEqual({ x: 0, y: 1, z: 0 })
    expect(validateProjectDocument(converted)).toEqual([])
  })

  it('rejects unknown legacy ids, collisions and dangling overrides untouched', () => {
    const document = docWith([pointLight()], {
      pointLights: legacyPoints(2),
    })
    const before = snapshot(document)

    expect(() =>
      convertLegacyPointLightToTyped(document, 'missing', 'lamp-x'),
    ).toThrow(/unknown legacy point light "missing"/)
    expect(() =>
      convertLegacyPointLightToTyped(document, 'point-1', 'lamp-point'),
    ).toThrow(TypedLightValidationError)
    expect(() =>
      convertLegacyPointLightToTyped(document, 'point-1', 'point-2'),
    ).toThrow(TypedLightValidationError)
    expect(() =>
      convertLegacyPointLightToTyped(document, 'point-1', 'lamp-x', {
        parentNodeId: 'missing-node',
      }),
    ).toThrow(TypedLightValidationError)
    expect(snapshot(document)).toBe(before)
  })
})

describe('typed light clone, remap and node-prune', () => {
  it('clones records deeply and reports equality', () => {
    const source = spotLight({
      aimTargetNodeId: 'grp',
      aimOffset: { x: 1, y: 0, z: 0 },
    })
    const clone = cloneTypedLight(source)
    expect(clone).toEqual(source)
    expect(clone).not.toBe(source)
    clone.position.x = 42
    if (clone.kind === 'spot') clone.aimOffset!.x = 42
    expect(source.position.x).toBe(0)
    expect(source.aimOffset!.x).toBe(1)
    expect(typedLightsEqual([source], [cloneTypedLight(source)])).toBe(true)
    expect(
      typedLightsEqual([source], [spotLight({ intensity: 9 })]),
    ).toBe(false)
    expect(cloneTypedLights([source])).toEqual([source])
  })

  it('remaps parent and aim through a node id map at record level', () => {
    const source = spotLight({
      parentNodeId: 'grp',
      aimTargetNodeId: 'part-a',
    })
    const remapped = remapTypedLight(source, {
      newId: 'lamp-copy',
      nodeIdMap: { grp: 'grp-b', 'part-a': 'part-b' },
    })
    expect(remapped.id).toBe('lamp-copy')
    expect(remapped.parentNodeId).toBe('grp-b')
    expect(remapped.aimTargetNodeId).toBe('part-b')
    expect(source.parentNodeId).toBe('grp')
  })

  it('cloneTypedLightInDocument appends a validated remapped clone', () => {
    const document = docWith(
      [spotLight({ parentNodeId: 'grp', aimTargetNodeId: 'part-a' })],
      undefined,
      { groups: [grp(), grpB()], parts: [partA(), partB()] },
    )
    const before = snapshot(document)
    const next = cloneTypedLightInDocument(document, 'lamp-spot', 'lamp-spot-copy', {
      nodeIdMap: new Map([
        ['grp', 'grp-b'],
        ['part-a', 'part-b'],
      ]),
    })
    expect(next.lights).toHaveLength(2)
    expect(next.lights![1].parentNodeId).toBe('grp-b')
    expect(next.lights![1].aimTargetNodeId).toBe('part-b')
    expect(validateProjectDocument(next)).toEqual([])
    expect(snapshot(document)).toBe(before)

    expect(() =>
      cloneTypedLightInDocument(document, 'lamp-spot', 'lamp-spot'),
    ).toThrow(TypedLightValidationError)
    expect(() =>
      cloneTypedLightInDocument(document, 'missing', 'lamp-x'),
    ).toThrow(/unknown typed light "missing"/)
    expect(snapshot(document)).toBe(before)
  })

  it('pruneTypedLightsForDeletedNodes drops parented lights and frees aims', () => {
    const document = docWith([
      pointLight({ id: 'parented', parentNodeId: 'grp' }),
      spotLight({ id: 'aimer', parentNodeId: null, aimTargetNodeId: 'part-a', aimOffset: { x: 0, y: 1, z: 0 } }),
      directionalLight({ id: 'free-sun' }),
    ])

    const pruned = pruneTypedLightsForDeletedNodes(document, ['grp', 'part-a'])
    expect(documentTypedLights(pruned).map((l) => l.id)).toEqual([
      'aimer',
      'free-sun',
    ])
    const aimer = pruned.lights![0]
    expect(aimer.aimTargetNodeId).toBeUndefined()
    expect(aimer.aimOffset).toBeUndefined()

    // Untouched references return the same document reference.
    expect(pruneTypedLightsForDeletedNodes(document, ['nope'])).toBe(document)
    expect(pruneTypedLightsForDeletedNodes(document, [])).toBe(document)
  })

  it('generates deterministic per-kind ids', () => {
    expect(nextTypedLightId([])).toBe('point-1')
    expect(nextTypedLightId([pointLight({ id: 'point-1' }), pointLight({ id: 'point-2' })])).toBe('point-3')
    expect(nextTypedLightId([spotLight()], 'spot')).toBe('spot-1')
    expect(nextTypedLightId([rectangularLight()], 'rectangular')).toBe('rectangular-1')
  })
})

describe('typed lights: manifest signaling and legacy round-trip', () => {
  const readPixels = (): Uint8Array => new Uint8Array(0)

  it('exposes format version >= 36 as the current writer version', () => {
    expect(PROJECT_FORMAT_VERSION).toBeGreaterThanOrEqual(36)
  })

  it('round-trips a legacy point-light project without automatic migration', () => {
    const legacy = createProject({
      id: 'legacy-proj',
      name: 'Legacy',
      presentation: { pointLights: legacyPoints(8), glow: true },
    })
    const manifest = serializeProjectManifest(legacy)

    expect(manifest.formatVersion).toBeLessThan(36)
    expect(manifest.formatVersion).toBe(22)
    expect('lights' in manifest).toBe(false)
    expect(manifest.presentation?.pointLights).toHaveLength(8)

    const parsed = parseProjectManifest(manifest, readPixels)
    expect(parsed.lights).toBeUndefined()
    expect(parsed.presentation?.pointLights).toEqual(legacyPoints(8))

    // Re-serializing the untouched legacy document stays byte-signaled
    // below 36 (no lights key materializes on load).
    const reserialized = serializeProjectManifest(parsed)
    expect(reserialized.formatVersion).toBe(manifest.formatVersion)
    expect('lights' in reserialized).toBe(false)
  })

  it('serializes typed lights at v36 and parses them back losslessly', () => {
    const document = docWith(
      [
        pointLight({ parentNodeId: 'grp' }),
        spotLight({
          aimTargetNodeId: 'part-a',
          shadowEnabled: true,
          shadowWeight: 0.5,
        }),
        directionalLight(),
        rectangularLight(),
      ],
      { pointLights: legacyPoints(2) },
    )

    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(36)
    expect(manifest.lights).toHaveLength(4)

    const parsed = parseProjectManifest(manifest, readPixels)
    expect(validateProjectDocument(parsed)).toEqual([])
    expect(parsed.lights).toEqual(document.lights)
    expect(parsed.presentation?.pointLights).toEqual(legacyPoints(2))
    expect(serializeProjectManifest(parsed).formatVersion).toBe(36)
  })

  it('rejects typed lights below formatVersion 36 explicitly', () => {
    const document = docWith([pointLight()])
    const manifest = serializeProjectManifest(document)
    const downgraded = { ...manifest, formatVersion: 35 as const }

    const issues = validateProjectManifest(downgraded)
    expect(
      issues.some(
        (issue) =>
          issue.path === 'lights' && issue.message.includes('formatVersion 36'),
      ),
    ).toBe(true)
    expect(() => parseProjectManifest(downgraded, readPixels)).toThrow(
      /Invalid project manifest/,
    )
  })

  it('rejects a v36 manifest whose light parent dangles', () => {
    const document = docWith([pointLight({ parentNodeId: 'grp' })])
    const manifest = serializeProjectManifest(document)
    const tampered = {
      ...manifest,
      lights: manifest.lights!.map((light) => ({
        ...light,
        parentNodeId: 'missing-node',
      })),
    }
    const issues = validateProjectManifest(tampered)
    expect(
      issues.some(
        (issue) =>
          issue.path === 'lights[0].parentNodeId' &&
          issue.message.includes('missing-node'),
      ),
    ).toBe(true)
  })

  it('keeps documents without typed lights byte-identical below v36', () => {
    const bare = createProject({ id: 'bare', name: 'Bare' })
    const manifest = serializeProjectManifest(bare)
    expect(manifest.formatVersion).toBeLessThan(36)
    expect('lights' in manifest).toBe(false)
    expect(parseProjectManifest(manifest, readPixels).lights).toBeUndefined()
  })

  it('rejects a future format version above the current maximum', () => {
    const document = docWith([pointLight()])
    const manifest = serializeProjectManifest(document)
    const issues = validateProjectManifest({
      ...manifest,
      formatVersion: PROJECT_FORMAT_VERSION + 1,
    })
    expect(
      issues.some((issue) => issue.path === 'formatVersion'),
    ).toBe(true)
  })
})

describe('typed lights: createProject cloning', () => {
  it('deep-clones lights supplied to createProject', () => {
    const light = pointLight()
    const document = docWith([light])
    light.position.x = 777
    ;(light.color as unknown as number[])[0] = 1
    expect(document.lights![0].position.x).toBe(1)
    expect(document.lights![0].color[0]).toBe(255)
  })

  it('keeps an explicitly empty lights list empty and valid', () => {
    const document = createProject({ lights: [] })
    expect(document.lights).toEqual([])
    expect(validateProjectDocument(document)).toEqual([])
    const position: Vec3 = { x: 0, y: 0, z: 0 }
    expect(position.x).toBe(0)
  })
})
