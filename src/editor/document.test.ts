import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  cloneCinematicToneRecord,
  cloneMaterialRecord,
  cloneMaterialCinematicRecord,
  materialCinematicEqual,
  patchMaterialCinematic,
  patchMaterialRecordCinematic,
  cloneLocalFogVolumesConfig,
  cloneOrderedFogRecord,
  cloneProjectPresentation,
  cloneSeededParticlesConfig,
  cloneContactAORecord,
  MAX_SEEDED_PARTICLE_EMITTERS,
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  patchProjectPresentation,
  validateProjectDocument,
  type CinematicToneRecord,
  type MaterialCinematicRecord,
  type LocalFogVolumesConfig,
  type OrderedFogRecord,
  type ProjectDocument,
  type SeededParticlesConfig,
} from './document'
import { createSampleDocument } from './document.fixtures'

const messages = (document: ProjectDocument): string[] =>
  validateProjectDocument(document).map(
    (issue) => `${issue.path}: ${issue.message}`,
  )

describe('createProject', () => {
  it('creates an empty project that validates', () => {
    const document = createProject()

    expect(document.groups).toEqual([])
    expect(document.parts).toEqual([])
    expect(document.textures).toEqual([])
    expect(document.clips).toEqual([])
    expect(validateProjectDocument(document)).toEqual([])
    expect(() => assertValidProjectDocument(document)).not.toThrow()
  })
})

describe('createPart', () => {
  it('defaults nodes to the identity transform and an empty mesh', () => {
    const part = createPart({ id: 'part-a', name: 'Part A' })

    expect(part.position).toEqual({ x: 0, y: 0, z: 0 })
    expect(part.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(part.scale).toEqual({ x: 1, y: 1, z: 1 })
    expect(part.pivot).toEqual({ x: 0, y: 0, z: 0 })
    expect(part.mesh).toEqual({ vertices: [], faces: [] })
    expect(part.parentGroupId).toBeNull()
    expect(createIdentityTransform()).not.toBe(createIdentityTransform())
  })
})

describe('validateProjectDocument', () => {
  it('accepts a group with two parts and one mapped face', () => {
    const document = createSampleDocument()

    expect(validateProjectDocument(document)).toEqual([])
    expect(() => assertValidProjectDocument(document)).not.toThrow()
    expect(document.groups).toHaveLength(1)
    expect(document.parts).toHaveLength(2)
    expect(document.parts[0].mesh.faces[0].textureId).toBe('texture-sign')
  })

  it('rejects a face corner that references a dangling vertex', () => {
    const document = createSampleDocument()
    document.parts[0].mesh.faces[0].vertexIds.push('vertex-missing')

    const issues = messages(document)

    expect(issues).toContain(
      'parts[0].mesh.faces[0].vertexIds[4]: references unknown vertex "vertex-missing" in this part mesh',
    )
  })

  it('rejects a parent group cycle with the cycle path', () => {
    const groupA = createGroup({ id: 'group-a', name: 'Group A' })
    const groupB = createGroup({
      id: 'group-b',
      name: 'Group B',
      parentGroupId: groupA.id,
    })
    groupA.parentGroupId = groupB.id

    const issues = messages(createProject({ groups: [groupA, groupB] }))

    expect(issues).toContain(
      'groups[0].parentGroupId: group hierarchy cycle detected: group-a -> group-b -> group-a',
    )
  })

  it('rejects a texture whose byte count does not match its dimensions', () => {
    const document = createSampleDocument()
    document.textures[0] = {
      ...document.textures[0],
      pixels: new Uint8Array(15),
    }

    const issues = messages(document)

    expect(issues).toContain(
      'textures[0].pixels: expected 16 RGBA bytes for 2x2, received 15',
    )
  })

  it('rejects a mapped face with a mismatched UV count', () => {
    const document = createSampleDocument()
    const face = document.parts[0].mesh.faces[0]
    if (face.textureId === null) {
      throw new Error('fixture face should be mapped')
    }
    face.uvs.pop()

    const issues = messages(document)

    expect(issues).toContain(
      'parts[0].mesh.faces[0].uvs: expected 4 UV pairs for 4 corners, received 3',
    )
  })

  it('rejects non-finite coordinates', () => {
    const document = createSampleDocument()
    document.parts[1].mesh.vertices[0].position.x = Number.POSITIVE_INFINITY

    const issues = messages(document)

    expect(issues).toContain(
      'parts[1].mesh.vertices[0].position.x: expected a finite number',
    )
  })

  it('accepts clips that target its parts and rejects unknown targets', () => {
    const document = createSampleDocument()
    document.clips = [
      {
        id: 'clip-open',
        name: 'Open',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'part-sign',
            keys: [
              {
                frame: 0,
                position: { x: 0, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
              {
                frame: 24,
                position: { x: 1, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
            ],
          },
        ],
      },
    ]

    expect(validateProjectDocument(document)).toEqual([])

    document.clips[0].tracks[0].nodeId = 'part-missing'

    expect(messages(document)).toContain(
      'clips[0].tracks[0].nodeId: references unknown node "part-missing"',
    )
  })

  it('reports actionable detail when asserted', () => {
    const document = createSampleDocument()
    document.textures[0] = {
      ...document.textures[0],
      pixels: new Uint8Array(0),
    }

    expect(() => assertValidProjectDocument(document)).toThrowError(
      /Invalid project document:\n- textures\[0\]\.pixels: expected 16 RGBA bytes/,
    )
  })
})

describe('typed lights (R01, additive)', () => {
  it('creates a project with typed lights, deep-cloned from the options', () => {
    const group = createGroup({ id: 'grp-lights', name: 'Rig' })
    const lights = [
      {
        id: 'lamp-main',
        kind: 'spot' as const,
        parentNodeId: 'grp-lights',
        position: { x: 0, y: 2, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        enabled: true,
        intensity: 3,
        color: [255, 220, 160] as [number, number, number],
        range: 12,
        innerAngleDegrees: 10,
        outerAngleDegrees: 35,
      },
    ]
    const document = createProject({ groups: [group], lights })

    expect(validateProjectDocument(document)).toEqual([])
    expect(document.lights).toHaveLength(1)

    lights[0].position.x = 99
    lights[0].color[0] = 1
    expect(document.lights![0].position.x).toBe(0)
    expect(document.lights![0].color[0]).toBe(255)
  })

  it('rejects a typed light whose parent dangles and one over the shared budget', () => {
    const dangling = createProject({
      lights: [
        {
          id: 'lamp-dangling',
          kind: 'point' as const,
          parentNodeId: 'missing-group',
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          enabled: true,
          intensity: 1,
          color: [255, 255, 255] as [number, number, number],
          range: 5,
        },
      ],
    })
    const danglingMessages = validateProjectDocument(dangling).map(
      (issue) => `${issue.path}: ${issue.message}`,
    )
    expect(danglingMessages.join('\n')).toContain(
      'lights[0].parentNodeId: references unknown node "missing-group"',
    )

    const overBudget = createProject({
      presentation: {
        pointLights: Array.from({ length: 8 }, (_, index) => ({
          id: `point-${index + 1}`,
          color: [255, 255, 255] as [number, number, number],
          position: { x: 0, y: 0, z: 0 },
          intensity: 1,
          range: 5,
        })),
      },
      lights: [
        {
          id: 'lamp-ninth',
          kind: 'point' as const,
          parentNodeId: null,
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          enabled: true,
          intensity: 1,
          color: [255, 255, 255] as [number, number, number],
          range: 5,
        },
      ],
    })
    const budgetMessages = validateProjectDocument(overBudget).map(
      (issue) => `${issue.path}: ${issue.message}`,
    )
    expect(budgetMessages.join('\n')).toContain(
      'expected at most 8 active local lights, received 9',
    )
  })

  it('leaves legacy-only documents without a lights field', () => {
    const document = createProject()
    expect(document.lights).toBeUndefined()
    expect(validateProjectDocument(document)).toEqual([])
  })
})

describe('cinematic tone presentation (R05 wiring, additive)', () => {
  const fullTone: CinematicToneRecord = {
    enabled: true,
    blackPoint: 0.05,
    shadowFloor: 0.02,
    exposure: 2.5,
    shoulder: 0.6,
    bands: 5,
    strength: 0.75,
    cellPx: 3,
    restCellSize: 0.25,
    anchor: 'screen',
    localCoupling: 'legacy',
  }

  it('leaves legacy documents without a cinematicTone field', () => {
    const document = createProject()
    expect(document.presentation).toBeUndefined()
    expect(cloneProjectPresentation({})).toEqual({})
    expect('cinematicTone' in cloneProjectPresentation({})).toBe(false)
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('creates, clones and patches a full tone record without aliasing', () => {
    const tone = { ...fullTone }
    const document = createProject({ presentation: { cinematicTone: tone } })
    expect(validateProjectDocument(document)).toEqual([])
    expect(document.presentation?.cinematicTone).toEqual(fullTone)
    expect(document.presentation?.cinematicTone).not.toBe(tone)

    const clone = cloneProjectPresentation(document.presentation!)
    expect(clone.cinematicTone).toEqual(fullTone)
    expect(clone.cinematicTone).not.toBe(document.presentation?.cinematicTone)
    clone.cinematicTone!.exposure = 99
    expect(document.presentation?.cinematicTone?.exposure).toBe(2.5)

    const recordClone = cloneCinematicToneRecord(tone)
    expect(recordClone).toEqual(fullTone)
    expect(recordClone).not.toBe(tone)

    // Equal patch is a no-op (same reference); null clears the field,
    // and clearing the only field removes the presentation record.
    expect(
      patchProjectPresentation(document, { cinematicTone: { ...fullTone } }),
    ).toBe(document)
    expect(patchProjectPresentation(document, {})).toBe(document)
    const changed = patchProjectPresentation(document, {
      cinematicTone: { ...fullTone, exposure: 1.25 },
    })
    expect(changed).not.toBe(document)
    expect(changed.presentation?.cinematicTone?.exposure).toBe(1.25)
    expect(document.presentation?.cinematicTone?.exposure).toBe(2.5)
    expect(
      patchProjectPresentation(changed, { cinematicTone: null }).presentation,
    ).toBeUndefined()
  })

  it('accepts partial and boundary tone records', () => {
    for (const tone of [
      {},
      { enabled: false },
      { blackPoint: 0.999, exposure: 32, bands: 32, cellPx: 16, restCellSize: 10 },
      { exposure: 0, bands: 2, cellPx: 1, restCellSize: 1e-6 },
    ] satisfies CinematicToneRecord[]) {
      const document = createProject({ presentation: { cinematicTone: tone } })
      expect(validateProjectDocument(document)).toEqual([])
    }
  })

  it('rejects out-of-range tone fields with exact paths', () => {
    const cases: Array<[unknown, string]> = [
      [{ exposure: 33 }, 'presentation.cinematicTone.exposure'],
      [{ exposure: -1 }, 'presentation.cinematicTone.exposure'],
      [{ blackPoint: 1 }, 'presentation.cinematicTone.blackPoint'],
      [{ shadowFloor: 1.5 }, 'presentation.cinematicTone.shadowFloor'],
      [{ shoulder: Number.NaN }, 'presentation.cinematicTone.shoulder'],
      [{ bands: 33 }, 'presentation.cinematicTone.bands'],
      [{ bands: 2.5 }, 'presentation.cinematicTone.bands'],
      [{ strength: -0.1 }, 'presentation.cinematicTone.strength'],
      [{ cellPx: 0 }, 'presentation.cinematicTone.cellPx'],
      [{ cellPx: 17 }, 'presentation.cinematicTone.cellPx'],
      [{ restCellSize: 0 }, 'presentation.cinematicTone.restCellSize'],
      [{ restCellSize: 11 }, 'presentation.cinematicTone.restCellSize'],
      [{ anchor: 'world' }, 'presentation.cinematicTone.anchor'],
      [{ localCoupling: 'coupled' }, 'presentation.cinematicTone.localCoupling'],
      [{ enabled: 'yes' }, 'presentation.cinematicTone.enabled'],
      [42, 'presentation.cinematicTone'],
    ]
    for (const [badTone, path] of cases) {
      // Assigned after creation: `createProject` clones the record, and
      // cloning a non-record would read as an empty (valid) record.
      const document = createProject()
      document.presentation = {
        cinematicTone: badTone,
      } as unknown as ProjectDocument['presentation']
      expect(
        validateProjectDocument(document).map((issue) => issue.path),
        path,
      ).toContain(path)
    }
  })
})

describe('per-material cinematic tone overrides (3.15, additive)', () => {
  const fullCinematic: MaterialCinematicRecord = {
    emissiveBypass: false,
    localLightIsolation: true,
    bands: 5,
    strength: 0.4,
  }
  const baseMaterial = () => ({
    id: 'mat-1',
    name: 'Lamp',
    color: [255, 180, 90, 255] as const,
  })

  it('leaves legacy materials without a cinematic field', () => {
    const document = createProject({ materials: [baseMaterial()] })
    expect('cinematic' in document.materials![0]!).toBe(false)
    expect(cloneMaterialRecord(baseMaterial())).toEqual(baseMaterial())
    expect('cinematic' in cloneMaterialRecord(baseMaterial())).toBe(false)
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('clones, patches (omitted/null) and compares equality without aliasing', () => {
    const authored = { ...fullCinematic }
    const document = createProject({
      materials: [{ ...baseMaterial(), cinematic: authored }],
    })
    expect(validateProjectDocument(document)).toEqual([])
    expect(document.materials![0]!.cinematic).toEqual(fullCinematic)
    expect(document.materials![0]!.cinematic).not.toBe(authored)

    const clone = cloneMaterialRecord(document.materials![0]!)
    expect(clone.cinematic).toEqual(fullCinematic)
    expect(clone.cinematic).not.toBe(document.materials![0]!.cinematic)
    clone.cinematic!.bands = 32
    expect(document.materials![0]!.cinematic!.bands).toBe(5)

    const recordClone = cloneMaterialCinematicRecord(authored)
    expect(recordClone).toEqual(fullCinematic)
    expect(recordClone).not.toBe(authored)

    expect(materialCinematicEqual(fullCinematic, { ...fullCinematic })).toBe(true)
    expect(materialCinematicEqual(fullCinematic, { ...fullCinematic, bands: 6 })).toBe(false)
    expect(materialCinematicEqual(undefined, {})).toBe(false)
    expect(materialCinematicEqual(undefined, undefined)).toBe(true)

    // Whole-record replace and null clear (same reference on equal patches).
    expect(
      patchMaterialRecordCinematic(document.materials![0]!, { ...fullCinematic }),
    ).toBe(document.materials![0]!)
    const replaced = patchMaterialRecordCinematic(document.materials![0]!, {
      bands: 9,
    })
    expect(replaced.cinematic).toEqual({ bands: 9 })
    expect(document.materials![0]!.cinematic).toEqual(fullCinematic)
    const cleared = patchMaterialRecordCinematic(replaced, null)
    expect('cinematic' in cleared).toBe(false)
    expect(validateProjectDocument({ ...document, materials: [cleared] })).toEqual([])

    // Field-level patch-null semantics: omitted preserves, null clears.
    expect(patchMaterialCinematic(fullCinematic, {})).toBe(fullCinematic)
    expect(patchMaterialCinematic(fullCinematic, { bands: 5 })).toBe(fullCinematic)
    const patched = patchMaterialCinematic(fullCinematic, {
      emissiveBypass: null,
      strength: 0.8,
    })
    expect(patched).toEqual({
      localLightIsolation: true,
      bands: 5,
      strength: 0.8,
    })
    expect(fullCinematic.emissiveBypass).toBe(false)
    expect(patchMaterialCinematic(patched, null)).toBeUndefined()
    expect(patchMaterialCinematic(undefined, { bands: null })).toBeUndefined()
  })

  it('accepts partial and boundary override records', () => {
    for (const cinematic of [
      {},
      { emissiveBypass: false },
      { localLightIsolation: true },
      { bands: 2, strength: 0 },
      { bands: 32, strength: 1 },
    ] satisfies MaterialCinematicRecord[]) {
      const document = createProject({
        materials: [{ ...baseMaterial(), cinematic }],
      })
      expect(validateProjectDocument(document)).toEqual([])
    }
  })

  it('rejects out-of-domain override fields with exact paths', () => {
    const cases: Array<[unknown, string]> = [
      [{ emissiveBypass: 'yes' }, 'materials[0].cinematic.emissiveBypass'],
      [{ localLightIsolation: 1 }, 'materials[0].cinematic.localLightIsolation'],
      [{ bands: 1 }, 'materials[0].cinematic.bands'],
      [{ bands: 33 }, 'materials[0].cinematic.bands'],
      [{ bands: 2.5 }, 'materials[0].cinematic.bands'],
      [{ strength: -0.1 }, 'materials[0].cinematic.strength'],
      [{ strength: 1.5 }, 'materials[0].cinematic.strength'],
      [{ strength: Number.NaN }, 'materials[0].cinematic.strength'],
      [42, 'materials[0].cinematic'],
    ]
    for (const [badCinematic, path] of cases) {
      const document = createProject({ materials: [baseMaterial()] })
      document.materials![0] = {
        ...document.materials![0]!,
        cinematic: badCinematic,
      } as unknown as NonNullable<ProjectDocument['materials']>[number]
      expect(validateProjectDocument(document).map((issue) => issue.path)).toContain(path)
    }
  })
})

describe('ordered fog presentation (R06 wiring, additive)', () => {
  const fullFog: OrderedFogRecord = {
    enabled: true,
    density: 0.06,
    heightDensity: 0.02,
    clearDistance: 2,
    farDistance: 40,
    skyDistance: 80,
    levels: 4,
    orderedStrength: 0.9,
    cellPx: 2,
    worldCellSize: 0.25,
    anchor: 'screen',
    tint: [128, 140, 160],
    scattering: 1.1,
    referenceHeight: 0,
    heightScale: 4,
    driftX: 0.5,
    driftY: -0.25,
    alphaPolicy: 'preserve',
    backgroundPolicy: 'clear',
  }

  it('leaves legacy documents without an orderedFog field', () => {
    const document = createProject()
    expect(document.presentation).toBeUndefined()
    expect(cloneProjectPresentation({})).toEqual({})
    expect('orderedFog' in cloneProjectPresentation({})).toBe(false)
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('creates, clones and patches a full fog record without aliasing', () => {
    const fog: OrderedFogRecord = { ...fullFog, tint: [...fullFog.tint!] as [number, number, number] }
    const document = createProject({ presentation: { orderedFog: fog } })
    expect(validateProjectDocument(document)).toEqual([])
    expect(document.presentation?.orderedFog).toEqual(fullFog)
    expect(document.presentation?.orderedFog).not.toBe(fog)

    const clone = cloneProjectPresentation(document.presentation!)
    expect(clone.orderedFog).toEqual(fullFog)
    expect(clone.orderedFog).not.toBe(document.presentation?.orderedFog)
    clone.orderedFog!.density = 99
    ;(clone.orderedFog!.tint as [number, number, number])[0] = 7
    expect(document.presentation?.orderedFog?.density).toBe(0.06)
    expect(document.presentation?.orderedFog?.tint?.[0]).toBe(128)

    const recordClone = cloneOrderedFogRecord(fog)
    expect(recordClone).toEqual(fullFog)
    expect(recordClone).not.toBe(fog)
    expect(recordClone.tint).not.toBe(fog.tint)

    // Equal patch is a no-op (same reference, tint compared by value);
    // null clears the field, and clearing the only field removes the
    // presentation record.
    expect(
      patchProjectPresentation(document, {
        orderedFog: { ...fullFog, tint: [...fullFog.tint!] as [number, number, number] },
      }),
    ).toBe(document)
    expect(patchProjectPresentation(document, {})).toBe(document)
    const changed = patchProjectPresentation(document, {
      orderedFog: { ...fullFog, density: 0.12 },
    })
    expect(changed).not.toBe(document)
    expect(changed.presentation?.orderedFog?.density).toBe(0.12)
    expect(document.presentation?.orderedFog?.density).toBe(0.06)
    expect(
      patchProjectPresentation(changed, { orderedFog: null }).presentation,
    ).toBeUndefined()
  })

  it('accepts partial and boundary fog records', () => {
    for (const fog of [
      {},
      { enabled: false },
      { density: 0, heightDensity: 4, clearDistance: 0, farDistance: 0, levels: 32, cellPx: 16, worldCellSize: 10, heightScale: 1000, scattering: 0 },
      { density: 4, clearDistance: 1e6, farDistance: 1e6, skyDistance: 1e6, levels: 2, orderedStrength: 1, cellPx: 1, worldCellSize: 1e-6, heightScale: 1e-6, driftX: -100, driftY: 100, referenceHeight: -1e6 },
      { farDistance: 5 },
      { clearDistance: 5 },
    ] satisfies OrderedFogRecord[]) {
      const document = createProject({ presentation: { orderedFog: fog } })
      expect(validateProjectDocument(document)).toEqual([])
    }
  })

  it('rejects out-of-range fog fields with exact paths', () => {
    const cases: Array<[unknown, string]> = [
      [{ density: 4.1 }, 'presentation.orderedFog.density'],
      [{ density: -0.1 }, 'presentation.orderedFog.density'],
      [{ heightDensity: 5 }, 'presentation.orderedFog.heightDensity'],
      [{ clearDistance: -1 }, 'presentation.orderedFog.clearDistance'],
      [{ clearDistance: 1e6 + 1 }, 'presentation.orderedFog.clearDistance'],
      [{ farDistance: -1 }, 'presentation.orderedFog.farDistance'],
      [{ clearDistance: 10, farDistance: 9 }, 'presentation.orderedFog.farDistance'],
      [{ skyDistance: 0 }, 'presentation.orderedFog.skyDistance'],
      [{ skyDistance: 1e6 + 1 }, 'presentation.orderedFog.skyDistance'],
      [{ levels: 33 }, 'presentation.orderedFog.levels'],
      [{ levels: 2.5 }, 'presentation.orderedFog.levels'],
      [{ orderedStrength: 1.1 }, 'presentation.orderedFog.orderedStrength'],
      [{ cellPx: 0 }, 'presentation.orderedFog.cellPx'],
      [{ cellPx: 17 }, 'presentation.orderedFog.cellPx'],
      [{ worldCellSize: 0 }, 'presentation.orderedFog.worldCellSize'],
      [{ worldCellSize: 11 }, 'presentation.orderedFog.worldCellSize'],
      [{ anchor: 'rest' }, 'presentation.orderedFog.anchor'],
      [{ tint: [256, 0, 0] }, 'presentation.orderedFog.tint[0]'],
      [{ tint: [0, 1.5, 0] }, 'presentation.orderedFog.tint[1]'],
      [{ tint: [0, 0] }, 'presentation.orderedFog.tint'],
      [{ scattering: 5 }, 'presentation.orderedFog.scattering'],
      [{ referenceHeight: Number.NaN }, 'presentation.orderedFog.referenceHeight'],
      [{ heightScale: 0 }, 'presentation.orderedFog.heightScale'],
      [{ heightScale: 1001 }, 'presentation.orderedFog.heightScale'],
      [{ driftX: 101 }, 'presentation.orderedFog.driftX'],
      [{ driftY: -101 }, 'presentation.orderedFog.driftY'],
      [{ alphaPolicy: 'bogus' }, 'presentation.orderedFog.alphaPolicy'],
      [{ backgroundPolicy: 'bogus' }, 'presentation.orderedFog.backgroundPolicy'],
      [{ enabled: 'yes' }, 'presentation.orderedFog.enabled'],
      [42, 'presentation.orderedFog'],
    ]
    for (const [badFog, path] of cases) {
      // Assigned after creation: `createProject` clones the record, and
      // cloning a non-record would read as an empty (valid) record.
      const document = createProject()
      document.presentation = {
        orderedFog: badFog,
      } as unknown as ProjectDocument['presentation']
      expect(
        validateProjectDocument(document).map((issue) => issue.path),
        path,
      ).toContain(path)
    }
  })
})

describe('local fog volumes presentation (R07 wiring, additive)', () => {
  const fullLocalFog: LocalFogVolumesConfig = {
    enabled: true,
    volumes: [
      {
        id: 'bank-1',
        kind: 'sphere',
        enabled: true,
        density: 0.12,
        softness: 0.4,
        tint: [200, 210, 230],
        scattering: 1.2,
        noiseScale: 2.5,
        noiseAmount: 0.5,
        driftX: 0.1,
        driftY: -0.2,
        driftZ: 0,
        center: { x: 1, y: 2, z: 3 },
        radius: 4,
        lightId: null,
      },
      {
        id: 'shaft-1',
        kind: 'cone',
        density: 0.08,
        softness: 0.25,
        range: 12,
        lightId: 'beam',
      },
      {
        id: 'crate-1',
        kind: 'box',
        center: { x: 0, y: 0, z: 0 },
        halfExtents: { x: 1, y: 2, z: 3 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
      },
      {
        id: 'cone-1',
        kind: 'cone',
        apex: { x: 0, y: 5, z: 0 },
        direction: { x: 0, y: -1, z: 0 },
        outerAngleDegrees: 30,
        range: 10,
      },
    ],
    maxSamplesPerRay: 6,
    tier: 'marched',
    levels: 6,
    orderedStrength: 0.8,
  }

  const cloneFull = (): LocalFogVolumesConfig =>
    JSON.parse(JSON.stringify(fullLocalFog)) as LocalFogVolumesConfig

  it('leaves legacy documents without a localFogVolumes field', () => {
    const document = createProject()
    expect(document.presentation).toBeUndefined()
    expect('localFogVolumes' in cloneProjectPresentation({})).toBe(false)
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('creates, clones and patches a full config without aliasing', () => {
    const config = cloneFull()
    const document = createProject({
      presentation: { localFogVolumes: config },
    })
    expect(validateProjectDocument(document)).toEqual([])
    expect(document.presentation?.localFogVolumes).toEqual(fullLocalFog)
    expect(document.presentation?.localFogVolumes).not.toBe(config)
    expect(document.presentation?.localFogVolumes?.volumes![0]).not.toBe(
      config.volumes![0],
    )

    const clone = cloneProjectPresentation(document.presentation!)
    expect(clone.localFogVolumes).toEqual(fullLocalFog)
    expect(clone.localFogVolumes).not.toBe(
      document.presentation?.localFogVolumes,
    )
    clone.localFogVolumes!.volumes![0]!.density = 99
    ;(clone.localFogVolumes!.volumes![0]!.tint as [number, number, number])[0] =
      7
    clone.localFogVolumes!.volumes![0]!.center!.x = 99
    expect(document.presentation?.localFogVolumes?.volumes![0]?.density).toBe(
      0.12,
    )
    expect(document.presentation?.localFogVolumes?.volumes![0]?.tint?.[0]).toBe(
      200,
    )
    expect(document.presentation?.localFogVolumes?.volumes![0]?.center?.x).toBe(
      1,
    )

    const recordClone = cloneLocalFogVolumesConfig(config)
    expect(recordClone).toEqual(fullLocalFog)
    expect(recordClone).not.toBe(config)
    expect(recordClone.volumes).not.toBe(config.volumes)
    expect(recordClone.volumes![0]).not.toBe(config.volumes![0])

    // Equal patch is a no-op (same reference, compared by value down
    // to tint/vec/rotation); null clears the field, and clearing the
    // only field removes the presentation record.
    expect(
      patchProjectPresentation(document, {
        localFogVolumes: cloneFull(),
      }),
    ).toBe(document)
    expect(patchProjectPresentation(document, {})).toBe(document)
    const changed = patchProjectPresentation(document, {
      localFogVolumes: {
        ...cloneFull(),
        volumes: cloneFull().volumes!.map((volume, index) =>
          index === 0 ? { ...volume, density: 0.2 } : volume,
        ),
      },
    })
    expect(changed).not.toBe(document)
    expect(changed.presentation?.localFogVolumes?.volumes![0]?.density).toBe(
      0.2,
    )
    expect(
      document.presentation?.localFogVolumes?.volumes![0]?.density,
    ).toBe(0.12)
    expect(
      patchProjectPresentation(changed, {
        localFogVolumes: null,
      }).presentation,
    ).toBeUndefined()
  })

  it('accepts partial, boundary and shaft-minimal configs', () => {
    for (const config of [
      // Shaft cone may omit apex/direction/range (inherits the lamp).
      { volumes: [{ id: 's', kind: 'cone', lightId: 'beam' }] },
      // Standalone cone via the center alias.
      {
        volumes: [
          {
            id: 'c',
            kind: 'cone',
            center: { x: 0, y: 0, z: 0 },
            direction: { x: 0, y: -1, z: 0 },
            range: 5,
          },
        ],
      },
      {
        enabled: false,
        maxSamplesPerRay: 0,
        tier: 'analytic',
        levels: 2,
        orderedStrength: 0,
        volumes: [
          {
            id: 'b',
            kind: 'sphere',
            center: { x: -1e6, y: 0, z: 1e6 },
            radius: 1e6,
            density: 0,
            softness: 1,
            scattering: 4,
            noiseScale: 100,
            noiseAmount: 1,
            driftX: -100,
            driftY: 100,
            driftZ: 0,
            tint: [0, 255, 128],
          },
        ],
      },
      {
        maxSamplesPerRay: 8,
        levels: 32,
        orderedStrength: 1,
        volumes: [
          {
            id: 'x',
            kind: 'box',
            center: { x: 0, y: 0, z: 0 },
            halfExtents: { x: 1e-9, y: 1, z: 1 },
            outerAngleDegrees: 0,
          },
        ],
      },
    ] satisfies LocalFogVolumesConfig[]) {
      const document = createProject({
        presentation: { localFogVolumes: config },
      })
      expect(validateProjectDocument(document)).toEqual([])
    }
  })

  it('accepts persisted vfx + project local-fog lanes at the document boundary (3.21)', () => {
    const document = createProject({
      presentation: {
        localFogVolumes: {
          volumes: [
            {
              id: 'bank-1',
              kind: 'sphere',
              center: { x: 0, y: 0, z: 0 },
              radius: 2,
            },
          ],
        },
      },
      clips: [
        {
          id: 'clip-fog',
          name: 'Fog',
          endFrame: 24,
          loop: false,
          tracks: [],
          propertyTracks: [
            {
              targetKind: 'vfx',
              targetId: 'bank-1',
              property: 'localFogDensity',
              keys: [{ frame: 0, value: 0.2 }],
            },
            {
              targetKind: 'project',
              targetId: 'project',
              property: 'localFogVolumesEnabled',
              keys: [{ frame: 0, value: false }],
            },
          ],
        },
      ],
    })
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('rejects out-of-range config and volume fields with exact paths', () => {
    const goodVolume = {
      id: 'bank-1',
      kind: 'sphere',
      center: { x: 0, y: 0, z: 0 },
      radius: 2,
    }
    const cases: Array<[unknown, string]> = [
      [42, 'presentation.localFogVolumes'],
      [{ enabled: 'yes', volumes: [goodVolume] }, 'presentation.localFogVolumes.enabled'],
      [{ volumes: [goodVolume], maxSamplesPerRay: 9 }, 'presentation.localFogVolumes.maxSamplesPerRay'],
      [{ volumes: [goodVolume], maxSamplesPerRay: 2.5 }, 'presentation.localFogVolumes.maxSamplesPerRay'],
      [{ volumes: [goodVolume], maxSamplesPerRay: -1 }, 'presentation.localFogVolumes.maxSamplesPerRay'],
      [{ volumes: [goodVolume], tier: 'fast' }, 'presentation.localFogVolumes.tier'],
      [{ volumes: [goodVolume], levels: 33 }, 'presentation.localFogVolumes.levels'],
      [{ volumes: [goodVolume], levels: 1 }, 'presentation.localFogVolumes.levels'],
      [{ volumes: [goodVolume], orderedStrength: 1.1 }, 'presentation.localFogVolumes.orderedStrength'],
      [{}, 'presentation.localFogVolumes.volumes'],
      [{ volumes: [] }, 'presentation.localFogVolumes.volumes'],
      [
        {
          volumes: [
            goodVolume,
            { ...goodVolume, id: 'b2' },
            { ...goodVolume, id: 'b3' },
            { ...goodVolume, id: 'b4' },
            { ...goodVolume, id: 'b5' },
          ],
        },
        'presentation.localFogVolumes.volumes',
      ],
      [{ volumes: 'bank' }, 'presentation.localFogVolumes.volumes'],
      [{ volumes: [42] }, 'presentation.localFogVolumes.volumes[0]'],
      [
        { volumes: [{ kind: 'sphere', center: { x: 0, y: 0, z: 0 }, radius: 1 }] },
        'presentation.localFogVolumes.volumes[0].id',
      ],
      [
        {
          volumes: [
            goodVolume,
            { ...goodVolume },
          ],
        },
        'presentation.localFogVolumes.volumes[1].id',
      ],
      [
        { volumes: [{ ...goodVolume, kind: 'pyramid' }] },
        'presentation.localFogVolumes.volumes[0].kind',
      ],
      [
        { volumes: [{ ...goodVolume, enabled: 'yes' }] },
        'presentation.localFogVolumes.volumes[0].enabled',
      ],
      [
        { volumes: [{ ...goodVolume, density: 4.1 }] },
        'presentation.localFogVolumes.volumes[0].density',
      ],
      [
        { volumes: [{ ...goodVolume, density: -0.1 }] },
        'presentation.localFogVolumes.volumes[0].density',
      ],
      [
        { volumes: [{ ...goodVolume, softness: 1.1 }] },
        'presentation.localFogVolumes.volumes[0].softness',
      ],
      [
        { volumes: [{ ...goodVolume, scattering: 5 }] },
        'presentation.localFogVolumes.volumes[0].scattering',
      ],
      [
        { volumes: [{ ...goodVolume, noiseScale: 0 }] },
        'presentation.localFogVolumes.volumes[0].noiseScale',
      ],
      [
        { volumes: [{ ...goodVolume, noiseScale: 101 }] },
        'presentation.localFogVolumes.volumes[0].noiseScale',
      ],
      [
        { volumes: [{ ...goodVolume, noiseAmount: -0.1 }] },
        'presentation.localFogVolumes.volumes[0].noiseAmount',
      ],
      [
        { volumes: [{ ...goodVolume, driftX: 101 }] },
        'presentation.localFogVolumes.volumes[0].driftX',
      ],
      [
        { volumes: [{ ...goodVolume, driftZ: Number.NaN }] },
        'presentation.localFogVolumes.volumes[0].driftZ',
      ],
      [
        { volumes: [{ ...goodVolume, tint: [256, 0, 0] }] },
        'presentation.localFogVolumes.volumes[0].tint[0]',
      ],
      [
        { volumes: [{ ...goodVolume, tint: [0, 1.5, 0] }] },
        'presentation.localFogVolumes.volumes[0].tint[1]',
      ],
      [
        { volumes: [{ ...goodVolume, tint: [0, 0] }] },
        'presentation.localFogVolumes.volumes[0].tint',
      ],
      [
        { volumes: [{ ...goodVolume, center: { x: Number.NaN, y: 0, z: 0 } }] },
        'presentation.localFogVolumes.volumes[0].center.x',
      ],
      [
        { volumes: [{ ...goodVolume, center: 7 }] },
        'presentation.localFogVolumes.volumes[0].center',
      ],
      [
        { volumes: [{ ...goodVolume, radius: 0 }] },
        'presentation.localFogVolumes.volumes[0].radius',
      ],
      [
        { volumes: [{ ...goodVolume, radius: 1e6 + 1 }] },
        'presentation.localFogVolumes.volumes[0].radius',
      ],
      [
        { volumes: [{ ...goodVolume, lightId: '' }] },
        'presentation.localFogVolumes.volumes[0].lightId',
      ],
      [
        { volumes: [{ id: 'b', kind: 'box', center: { x: 0, y: 0, z: 0 } }] },
        'presentation.localFogVolumes.volumes[0].halfExtents',
      ],
      [
        {
          volumes: [
            {
              id: 'b',
              kind: 'box',
              center: { x: 0, y: 0, z: 0 },
              halfExtents: { x: 0, y: 1, z: 1 },
            },
          ],
        },
        'presentation.localFogVolumes.volumes[0].halfExtents.x',
      ],
      [
        {
          volumes: [
            {
              id: 'b',
              kind: 'box',
              halfExtents: { x: 1, y: 1, z: 1 },
            },
          ],
        },
        'presentation.localFogVolumes.volumes[0].center',
      ],
      [
        {
          volumes: [
            {
              id: 'b',
              kind: 'box',
              center: { x: 0, y: 0, z: 0 },
              halfExtents: { x: 1, y: 1, z: 1 },
              rotation: { x: 0, y: 0, z: 0, w: 0 },
            },
          ],
        },
        'presentation.localFogVolumes.volumes[0].rotation',
      ],
      [
        {
          volumes: [
            {
              id: 'b',
              kind: 'box',
              center: { x: 0, y: 0, z: 0 },
              halfExtents: { x: 1, y: 1, z: 1 },
              rotation: { x: Number.NaN, y: 0, z: 0, w: 1 },
            },
          ],
        },
        'presentation.localFogVolumes.volumes[0].rotation.x',
      ],
      [
        { volumes: [{ id: 's', kind: 'sphere', radius: 1 }] },
        'presentation.localFogVolumes.volumes[0].center',
      ],
      [
        { volumes: [{ id: 's', kind: 'sphere', center: { x: 0, y: 0, z: 0 } }] },
        'presentation.localFogVolumes.volumes[0].radius',
      ],
      [
        { volumes: [{ id: 'c', kind: 'cone', range: 5 }] },
        'presentation.localFogVolumes.volumes[0].apex',
      ],
      [
        {
          volumes: [
            {
              id: 'c',
              kind: 'cone',
              apex: { x: 0, y: 0, z: 0 },
              range: 5,
            },
          ],
        },
        'presentation.localFogVolumes.volumes[0].direction',
      ],
      [
        {
          volumes: [
            {
              id: 'c',
              kind: 'cone',
              apex: { x: 0, y: 0, z: 0 },
              direction: { x: 0, y: 0, z: 0 },
              range: 5,
            },
          ],
        },
        'presentation.localFogVolumes.volumes[0].direction',
      ],
      [
        {
          volumes: [
            {
              id: 'c',
              kind: 'cone',
              apex: { x: 0, y: 0, z: 0 },
              direction: { x: 0, y: -1, z: 0 },
            },
          ],
        },
        'presentation.localFogVolumes.volumes[0].range',
      ],
      [
        {
          volumes: [
            {
              id: 'c',
              kind: 'cone',
              apex: { x: 0, y: 0, z: 0 },
              direction: { x: 0, y: -1, z: 0 },
              range: 0,
            },
          ],
        },
        'presentation.localFogVolumes.volumes[0].range',
      ],
      [
        {
          volumes: [
            {
              id: 'c',
              kind: 'cone',
              apex: { x: 0, y: 0, z: 0 },
              direction: { x: 0, y: -1, z: 0 },
              range: 5,
              outerAngleDegrees: 90,
            },
          ],
        },
        'presentation.localFogVolumes.volumes[0].outerAngleDegrees',
      ],
    ]
    for (const [badConfig, path] of cases) {
      const document = createProject()
      document.presentation = {
        localFogVolumes: badConfig,
      } as unknown as ProjectDocument['presentation']
      expect(
        validateProjectDocument(document).map((issue) => issue.path),
        path,
      ).toContain(path)
    }
  })
})

describe('seeded particles presentation (R10 wiring, additive)', () => {
  const fullSeeded: SeededParticlesConfig = {
    enabled: true,
    maxLiveParticles: 512,
    levels: 6,
    orderedStrength: 0.75,
    emitters: [
      {
        id: 'dust-1',
        preset: 'dust',
        enabled: true,
        parentId: 'rig-1',
        position: { x: 1, y: 2, z: 3 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        shape: 'box',
        halfExtents: { x: 0.5, y: 0.25, z: 1 },
        spawnRate: 12,
        lifetimeSeconds: 3,
        lifetimeJitter: 0.4,
        velocity: { x: 0.1, y: -0.2, z: 0.3 },
        velocityJitter: 0.05,
        drag: 0.4,
        acceleration: { x: 0, y: 0.05, z: 0 },
        wobbleAmplitude: 0.1,
        wobbleFrequency: 0.8,
        startSize: 0.02,
        endSize: 0.05,
        sizeJitter: 0.5,
        peakAlpha: 0.4,
        alphaFadeIn: 0.2,
        alphaFadeOut: 0.3,
        tint: [200, 190, 170],
        emissiveIntensity: 1.1,
        softDistance: 0.3,
        nearFadeDistance: 0.5,
        seed: 4294967295,
        startTimeSeconds: -2.5,
      },
      { id: 'jet-1', preset: 'exhaust', parentId: null },
    ],
  }
  const cloneFull = (): SeededParticlesConfig =>
    JSON.parse(JSON.stringify(fullSeeded)) as SeededParticlesConfig

  it('leaves legacy documents without a seededParticles field', () => {
    expect('seededParticles' in cloneProjectPresentation({})).toBe(false)
    expect(validateProjectDocument(createProject())).toEqual([])
  })

  it('creates, clones and patches a full config without aliasing', () => {
    const config = cloneFull()
    const document = createProject({ presentation: { seededParticles: config } })
    expect(validateProjectDocument(document)).toEqual([])
    expect(document.presentation?.seededParticles).toEqual(fullSeeded)
    expect(document.presentation?.seededParticles?.emitters![0]).not.toBe(config.emitters![0])
    const clone = cloneProjectPresentation(document.presentation!)
    clone.seededParticles!.emitters![0]!.position!.x = 99
    ;(clone.seededParticles!.emitters![0]!.tint as [number, number, number])[0] = 7
    clone.seededParticles!.emitters![0]!.rotation!.w = 99
    expect(document.presentation?.seededParticles?.emitters![0]?.position?.x).toBe(1)
    expect(document.presentation?.seededParticles?.emitters![0]?.tint?.[0]).toBe(200)
    expect(document.presentation?.seededParticles?.emitters![0]?.rotation?.w).toBe(1)
    const recordClone = cloneSeededParticlesConfig(config)
    expect(recordClone).toEqual(fullSeeded)
    expect(recordClone.emitters).not.toBe(config.emitters)
    expect(patchProjectPresentation(document, { seededParticles: cloneFull() })).toBe(document)
    expect(patchProjectPresentation(document, {})).toBe(document)
    const changed = patchProjectPresentation(document, {
      seededParticles: {
        ...cloneFull(),
        emitters: cloneFull().emitters!.map((e, i) => (i === 0 ? { ...e, spawnRate: 99 } : e)),
      },
    })
    expect(changed.presentation?.seededParticles?.emitters![0]?.spawnRate).toBe(99)
    expect(document.presentation?.seededParticles?.emitters![0]?.spawnRate).toBe(12)
    expect(patchProjectPresentation(changed, { seededParticles: null }).presentation).toBeUndefined()
  })

  it('accepts boundary values at the authored emitter cap', () => {
    const emitters = Array.from({ length: MAX_SEEDED_PARTICLE_EMITTERS }, (_, i) => ({
      id: `e-${i}`,
      spawnRate: 0,
      lifetimeSeconds: 0,
      startSize: 100,
      seed: 0,
    }))
    const document = createProject({ presentation: { seededParticles: { emitters, maxLiveParticles: 0, levels: 32 } } })
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('rejects out-of-range config and emitter fields with exact paths', () => {
    const good = { id: 'dust-1', preset: 'dust' }
    const cases: Array<[unknown, string]> = [
      [42, 'presentation.seededParticles'],
      [{ enabled: 'yes', emitters: [good] }, 'presentation.seededParticles.enabled'],
      [{ emitters: [good], maxLiveParticles: 1025 }, 'presentation.seededParticles.maxLiveParticles'],
      [{ emitters: [good], maxLiveParticles: 1.5 }, 'presentation.seededParticles.maxLiveParticles'],
      [{ emitters: [good], levels: 33 }, 'presentation.seededParticles.levels'],
      [{ emitters: [good], orderedStrength: -0.1 }, 'presentation.seededParticles.orderedStrength'],
      [{}, 'presentation.seededParticles.emitters'],
      [{ emitters: [] }, 'presentation.seededParticles.emitters'],
      [{ emitters: Array.from({ length: MAX_SEEDED_PARTICLE_EMITTERS + 1 }, (_, i) => ({ id: `e${i}` })) }, 'presentation.seededParticles.emitters'],
      [{ emitters: [42] }, 'presentation.seededParticles.emitters[0]'],
      [{ emitters: [{ preset: 'dust' }] }, 'presentation.seededParticles.emitters[0].id'],
      [{ emitters: [good, { ...good }] }, 'presentation.seededParticles.emitters[1].id'],
      [{ emitters: [{ ...good, preset: 'smoke' }] }, 'presentation.seededParticles.emitters[0].preset'],
      [{ emitters: [{ ...good, enabled: 'yes' }] }, 'presentation.seededParticles.emitters[0].enabled'],
      [{ emitters: [{ ...good, parentId: '' }] }, 'presentation.seededParticles.emitters[0].parentId'],
      [{ emitters: [{ ...good, parentId: 7 }] }, 'presentation.seededParticles.emitters[0].parentId'],
      [{ emitters: [{ ...good, shape: 'cone' }] }, 'presentation.seededParticles.emitters[0].shape'],
      [{ emitters: [{ ...good, spawnRate: 257 }] }, 'presentation.seededParticles.emitters[0].spawnRate'],
      [{ emitters: [{ ...good, lifetimeSeconds: 31 }] }, 'presentation.seededParticles.emitters[0].lifetimeSeconds'],
      [{ emitters: [{ ...good, lifetimeJitter: 0.91 }] }, 'presentation.seededParticles.emitters[0].lifetimeJitter'],
      [{ emitters: [{ ...good, drag: 21 }] }, 'presentation.seededParticles.emitters[0].drag'],
      [{ emitters: [{ ...good, peakAlpha: 1.01 }] }, 'presentation.seededParticles.emitters[0].peakAlpha'],
      [{ emitters: [{ ...good, startSize: 0 }] }, 'presentation.seededParticles.emitters[0].startSize'],
      [{ emitters: [{ ...good, endSize: 101 }] }, 'presentation.seededParticles.emitters[0].endSize'],
      [{ emitters: [{ ...good, radius: 0 }] }, 'presentation.seededParticles.emitters[0].radius'],
      [{ emitters: [{ ...good, seed: -1 }] }, 'presentation.seededParticles.emitters[0].seed'],
      [{ emitters: [{ ...good, seed: 4294967296 }] }, 'presentation.seededParticles.emitters[0].seed'],
      [{ emitters: [{ ...good, tint: [256, 0, 0] }] }, 'presentation.seededParticles.emitters[0].tint[0]'],
      [{ emitters: [{ ...good, tint: [1, 2] }] }, 'presentation.seededParticles.emitters[0].tint'],
      [{ emitters: [{ ...good, position: { x: Number.POSITIVE_INFINITY, y: 0, z: 0 } }] }, 'presentation.seededParticles.emitters[0].position.x'],
      [{ emitters: [{ ...good, velocity: { x: 1001, y: 0, z: 0 } }] }, 'presentation.seededParticles.emitters[0].velocity.x'],
      [{ emitters: [{ ...good, halfExtents: { x: 0, y: 1, z: 1 } }] }, 'presentation.seededParticles.emitters[0].halfExtents.x'],
      [{ emitters: [{ ...good, rotation: { x: 0, y: 0, z: 0, w: 0 } }] }, 'presentation.seededParticles.emitters[0].rotation'],
      [{ emitters: [{ ...good, rotation: { x: 0, y: 0, z: 0 } }] }, 'presentation.seededParticles.emitters[0].rotation.w'],
      [{ emitters: [{ ...good, startTimeSeconds: 2e6 }] }, 'presentation.seededParticles.emitters[0].startTimeSeconds'],
      [{ emitters: [{ ...good, emissiveIntensity: 9 }] }, 'presentation.seededParticles.emitters[0].emissiveIntensity'],
      [{ emitters: [{ ...good, softDistance: 11 }] }, 'presentation.seededParticles.emitters[0].softDistance'],
    ]
    for (const [badConfig, path] of cases) {
      const document = createProject()
      document.presentation = { seededParticles: badConfig } as unknown as ProjectDocument['presentation']
      expect(validateProjectDocument(document).map((issue) => issue.path), path).toContain(path)
    }
  })

  it('rejects seeded lanes at the persisted boundary (no lane authoring path, 3.24 §4)', () => {
    // Decision (3.24): seeded lanes stay boundary-rejected, mirroring
    // the 3.14 cinematic-tone decision. No product surface can author
    // them (the DSL property selector rejects the `vfx` target kind and
    // the live project dispatch accepts only the fog subset — pinned in
    // liveEditorApi.test.ts), so the document registry deliberately does
    // NOT compose the merged seeded registry. A future lane-authoring
    // bead must thread `createSeededParticlePropertyRegistry` into both
    // boundary compositions and take its format gate then.
    const document = createProject({
      presentation: { seededParticles: cloneFull() },
      clips: [
        {
          id: 'clip-seeded',
          name: 'Seeded',
          endFrame: 24,
          loop: false,
          tracks: [],
          propertyTracks: [
            {
              targetKind: 'vfx',
              targetId: 'dust-1',
              property: 'seededParticleSpawnRate',
              keys: [{ frame: 0, value: 3 }],
            },
            {
              targetKind: 'project',
              targetId: 'project',
              property: 'seededParticlesEnabled',
              keys: [{ frame: 0, value: false }],
            },
          ],
        },
      ],
    })
    const issues = validateProjectDocument(document)
    expect(issues.length).toBeGreaterThan(0)
    expect(
      issues.some((issue) => issue.path.includes('.propertyTracks')),
    ).toBe(true)
    expect(
      issues.some((issue) => issue.message.includes('unregistered property')),
    ).toBe(true)
  })
})

describe('presentation.contactAO record (R09 wiring, format 42)', () => {
  const fullRecord = {
    enabled: true,
    screenEnabled: true,
    contactEnabled: false,
    bakeEnabled: true,
    radiusMeters: 0.8,
    contactRadiusMeters: 0.3,
    aoStrength: 0.9,
    ambientStrength: 0.7,
    creviceStrength: 0.6,
    contactStrength: 0.5,
    horizonBias: 0.1,
    contactSoftness: 0.4,
    edgeToleranceMeters: 0.06,
    edgeSlopeAllowance: 4,
    directionCount: 12,
    stepsPerDirection: 6,
    resolutionScale: 0.25,
  }
  const cloneFull = () => JSON.parse(JSON.stringify(fullRecord))

  it('leaves legacy documents without a contactAO field', () => {
    expect('contactAO' in cloneProjectPresentation({})).toBe(false)
    expect(validateProjectDocument(createProject())).toEqual([])
  })

  it('creates, clones and patches without aliasing; equal patch keeps reference', () => {
    const document = createProject({ presentation: { contactAO: cloneFull() } })
    expect(validateProjectDocument(document)).toEqual([])
    const clone = cloneProjectPresentation(document.presentation!)
    expect(clone.contactAO).toEqual(fullRecord)
    expect(clone.contactAO).not.toBe(document.presentation!.contactAO)
    expect(cloneContactAORecord(cloneFull())).toEqual(fullRecord)
    expect(cloneContactAORecord({})).toEqual({})
    expect(patchProjectPresentation(document, { contactAO: cloneFull() })).toBe(document)
    const changed = patchProjectPresentation(document, {
      contactAO: { ...cloneFull(), radiusMeters: 1.2 },
    })
    expect(changed.presentation?.contactAO?.radiusMeters).toBe(1.2)
    expect(document.presentation?.contactAO?.radiusMeters).toBe(0.8)
    expect(patchProjectPresentation(changed, { contactAO: null }).presentation).toBeUndefined()
    // Omitted = preserve.
    expect(patchProjectPresentation(document, {}).presentation?.contactAO).toEqual(fullRecord)
  })

  it('accepts boundary values (inclusive/exclusive exact)', () => {
    const document = createProject({
      presentation: {
        contactAO: {
          radiusMeters: 5,
          contactRadiusMeters: 2,
          contactSoftness: 1,
          aoStrength: 0,
          horizonBias: 0.9,
          edgeToleranceMeters: 0,
          edgeSlopeAllowance: 20,
          directionCount: 4,
          stepsPerDirection: 8,
          resolutionScale: 0.1,
        },
      },
    })
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('rejects out-of-range fields, non-booleans and unknown keys with exact paths', () => {
    const cases: Array<[unknown, string]> = [
      [42, 'presentation.contactAO'],
      [{ enabled: 'yes' }, 'presentation.contactAO.enabled'],
      [{ screenEnabled: 1 }, 'presentation.contactAO.screenEnabled'],
      [{ contactEnabled: 'no' }, 'presentation.contactAO.contactEnabled'],
      [{ bakeEnabled: 0 }, 'presentation.contactAO.bakeEnabled'],
      [{ radiusMeters: 0 }, 'presentation.contactAO.radiusMeters'],
      [{ radiusMeters: 5.01 }, 'presentation.contactAO.radiusMeters'],
      [{ radiusMeters: Number.NaN }, 'presentation.contactAO.radiusMeters'],
      [{ contactRadiusMeters: 0 }, 'presentation.contactAO.contactRadiusMeters'],
      [{ contactRadiusMeters: 2.01 }, 'presentation.contactAO.contactRadiusMeters'],
      [{ aoStrength: -0.01 }, 'presentation.contactAO.aoStrength'],
      [{ ambientStrength: 1.01 }, 'presentation.contactAO.ambientStrength'],
      [{ creviceStrength: 2 }, 'presentation.contactAO.creviceStrength'],
      [{ contactStrength: Number.POSITIVE_INFINITY }, 'presentation.contactAO.contactStrength'],
      [{ horizonBias: 0.91 }, 'presentation.contactAO.horizonBias'],
      [{ contactSoftness: 0 }, 'presentation.contactAO.contactSoftness'],
      [{ contactSoftness: 1.01 }, 'presentation.contactAO.contactSoftness'],
      [{ edgeToleranceMeters: -0.1 }, 'presentation.contactAO.edgeToleranceMeters'],
      [{ edgeSlopeAllowance: 20.01 }, 'presentation.contactAO.edgeSlopeAllowance'],
      [{ directionCount: 3 }, 'presentation.contactAO.directionCount'],
      [{ directionCount: 16.5 }, 'presentation.contactAO.directionCount'],
      [{ stepsPerDirection: 0 }, 'presentation.contactAO.stepsPerDirection'],
      [{ stepsPerDirection: 9 }, 'presentation.contactAO.stepsPerDirection'],
      [{ resolutionScale: 0.09 }, 'presentation.contactAO.resolutionScale'],
      [{ bogusField: 1 }, 'presentation.contactAO.bogusField'],
    ]
    for (const [bad, path] of cases) {
      const document = createProject()
      document.presentation = { contactAO: bad } as unknown as ProjectDocument['presentation']
      expect(validateProjectDocument(document).map((issue) => issue.path), path).toContain(path)
    }
  })
})
